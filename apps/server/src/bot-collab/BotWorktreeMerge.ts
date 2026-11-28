// A Bot worker with a `repo` gets its own git worktree cut from the repo's checked-out branch.
// When it finishes, T3 rebases that worktree's commits onto the branch's latest tip, runs the
// pre-commit hook over the combined change and fast-forwards the branch. Nothing is ever forced:
// a conflict or a failing hook goes back to the worker.
import * as Effect from "effect/Effect";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

type Git = GitVcsDriver.GitVcsDriver["Service"];

const HOOK_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_TAIL_CHARS = 1_500;

interface GitRun {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (git: Git, cwd: string, args: ReadonlyArray<string>, timeoutMs?: number) =>
  git
    .execute({
      operation: "BotWorktreeMerge",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: timeoutMs ?? 120_000,
      maxOutputBytes: 1_000_000,
      appendTruncationMarker: true,
    })
    .pipe(
      Effect.map((result): GitRun => ({
        ok: result.exitCode === 0,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      })),
      Effect.catch((error) =>
        Effect.succeed<GitRun>({ ok: false, stdout: "", stderr: error.message }),
      ),
    );

const tail = (text: string) =>
  text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;

export const taskBranchName = (taskId: string) => `bot/${taskId}`;

/** Resolves a path inside a repository to its top level and the branch checked out there. */
export const resolveRepository = Effect.fn("BotWorktreeMerge.resolveRepository")(function* (
  git: Git,
  path: string,
) {
  const top = yield* run(git, path, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || top.stdout === "") {
    return { ok: false as const, reason: `${path} is not inside a git repository.` };
  }
  const branch = yield* run(git, top.stdout, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.stdout === "") {
    return {
      ok: false as const,
      reason: `${top.stdout} has no branch checked out (detached HEAD); check out the branch workers should merge into.`,
    };
  }
  return { ok: true as const, repoPath: top.stdout, targetBranch: branch.stdout };
});

/** Creates (or reuses, after a restart) the task's worktree at the target branch's latest tip. */
export const ensureTaskWorktree = Effect.fn("BotWorktreeMerge.ensureTaskWorktree")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly exists: boolean;
  },
) {
  if (input.exists) {
    const inside = yield* run(git, input.worktreePath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.ok) return { ok: true as const };
    return {
      ok: false as const,
      reason: `${input.worktreePath} exists but is not a git worktree; remove it and retry.`,
    };
  }
  const created = yield* run(git, input.repoPath, [
    "worktree",
    "add",
    "-b",
    input.branch,
    input.worktreePath,
    `refs/heads/${input.targetBranch}`,
  ]);
  if (created.ok) return { ok: true as const };
  // The branch survives a removed folder; check it out again instead of starting over.
  const reused = yield* run(git, input.repoPath, [
    "worktree",
    "add",
    input.worktreePath,
    input.branch,
  ]);
  if (reused.ok) return { ok: true as const };
  return {
    ok: false as const,
    reason: `git worktree add failed: ${tail(created.stderr || reused.stderr)}`,
  };
});

/** Uncommitted edits or an unfinished rebase block a merge; returns why, or null. */
export const worktreeNotReady = Effect.fn("BotWorktreeMerge.worktreeNotReady")(function* (
  git: Git,
  worktreePath: string,
) {
  const status = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!status.ok) return `Could not read git status in ${worktreePath}: ${tail(status.stderr)}`;
  const rebasing = yield* run(git, worktreePath, [
    "rev-parse",
    "--verify",
    "--quiet",
    "REBASE_HEAD",
  ]);
  if (rebasing.ok) return "A rebase is still in progress; finish it (`git rebase --continue`).";
  if (status.stdout !== "") {
    const files = status.stdout.split("\n").slice(0, 10).join(", ");
    return `The worktree has uncommitted changes (${files}). Commit them (hooks must pass) or discard them first; T3 merges commits only.`;
  }
  return null;
});

/** Files the task branch changes relative to the target branch. */
export const changedFilesVsTarget = Effect.fn("BotWorktreeMerge.changedFilesVsTarget")(function* (
  git: Git,
  worktreePath: string,
  targetBranch: string,
) {
  const diff = yield* run(git, worktreePath, [
    "diff",
    "--name-only",
    `refs/heads/${targetBranch}...HEAD`,
  ]);
  return diff.ok && diff.stdout !== "" ? diff.stdout.split("\n") : [];
});

export type MergeOutcome =
  | { readonly kind: "merged"; readonly commit: string; readonly commits: number }
  | { readonly kind: "nothing" }
  | {
      /** conflict and hooks are the worker's to fix; target means the main checkout blocked it. */
      readonly kind: "conflict" | "hooks" | "target";
      readonly detail: string;
    };

/** Rebases the worktree onto the target's latest tip, runs pre-commit, fast-forwards the target. */
export const mergeTaskBranch = Effect.fn("BotWorktreeMerge.mergeTaskBranch")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
  },
) {
  const { repoPath, targetBranch, worktreePath } = input;
  const targetRef = `refs/heads/${targetBranch}`;
  // A rebase left behind by a restart would block everything below.
  const rebasing = yield* run(git, worktreePath, [
    "rev-parse",
    "--verify",
    "--quiet",
    "REBASE_HEAD",
  ]);
  if (rebasing.ok) yield* run(git, worktreePath, ["rebase", "--abort"]);

  // The target can move while the hook runs (another merge, someone committing); retry then.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tip = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
    if (!tip.ok) return { kind: "target", detail: `Branch ${targetBranch} is missing.` } as const;
    const ahead = yield* run(git, worktreePath, ["rev-list", "--count", `${tip.stdout}..HEAD`]);
    const commits = Number(ahead.stdout);
    if (ahead.ok && commits === 0) return { kind: "nothing" } as const;

    const base = yield* run(git, worktreePath, ["merge-base", "HEAD", tip.stdout]);
    if (!base.ok || base.stdout !== tip.stdout) {
      const rebased = yield* run(git, worktreePath, ["rebase", tip.stdout], HOOK_TIMEOUT_MS);
      if (!rebased.ok) {
        const unmerged = yield* run(git, worktreePath, ["diff", "--name-only", "--diff-filter=U"]);
        yield* run(git, worktreePath, ["rebase", "--abort"]);
        const files = unmerged.stdout.split("\n").filter(Boolean);
        return {
          kind: "conflict",
          detail:
            files.length > 0
              ? `Rebasing onto the latest ${targetBranch} conflicts in: ${files.join(", ")}.`
              : `Rebasing onto the latest ${targetBranch} failed: ${tail(rebased.stderr || rebased.stdout)}`,
        } as const;
      }
    }

    const head = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
    if (!head.ok) return { kind: "target", detail: "Could not read the worktree HEAD." } as const;

    // Stage the whole change against the tip so pre-commit checks what lands, then put HEAD back.
    yield* run(git, worktreePath, ["reset", "--soft", tip.stdout]);
    const hook = yield* run(
      git,
      worktreePath,
      ["hook", "run", "--ignore-missing", "pre-commit"],
      HOOK_TIMEOUT_MS,
    );
    yield* run(git, worktreePath, ["reset", "--soft", head.stdout]);
    const after = yield* run(git, worktreePath, ["status", "--porcelain"]);
    if (after.stdout !== "") yield* run(git, worktreePath, ["reset", "--hard", head.stdout]);
    if (!hook.ok) {
      return {
        kind: "hooks",
        detail: `The pre-commit hook failed on the rebased change:\n${tail(hook.stderr || hook.stdout)}`,
      } as const;
    }
    if (after.stdout !== "") {
      return {
        kind: "hooks",
        detail: `The pre-commit hook rewrote files on the rebased change (${after.stdout.split("\n").slice(0, 10).join(", ")}); run it, commit the result and finish again.`,
      } as const;
    }

    const tipNow = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
    if (tipNow.stdout !== tip.stdout) continue;

    const rootBranch = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (rootBranch.ok && rootBranch.stdout === targetBranch) {
      const merged = yield* run(git, repoPath, ["merge", "--ff-only", head.stdout]);
      if (!merged.ok) {
        return {
          kind: "target",
          detail: `Fast-forwarding ${targetBranch} in ${repoPath} failed (usually uncommitted edits there touch the same files): ${tail(merged.stderr || merged.stdout)}`,
        } as const;
      }
    } else {
      const worktrees = yield* run(git, repoPath, ["worktree", "list", "--porcelain"]);
      if (worktrees.stdout.split("\n").includes(`branch ${targetRef}`)) {
        return {
          kind: "target",
          detail: `${targetBranch} is checked out in another worktree; T3 will not move it under that checkout.`,
        } as const;
      }
      const moved = yield* run(git, repoPath, ["update-ref", targetRef, head.stdout, tip.stdout]);
      if (!moved.ok) continue;
    }
    return {
      kind: "merged",
      commit: head.stdout,
      commits: Number.isFinite(commits) ? commits : 0,
    } as const;
  }
  return {
    kind: "target",
    detail: `${targetBranch} kept moving during the merge; finish again to retry.`,
  } as const;
});

/** Removes a merged task worktree and its branch; returns the removed path or why it stayed. */
export const removeTaskWorktree = Effect.fn("BotWorktreeMerge.removeTaskWorktree")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly worktreePath: string;
    readonly branch: string | null;
  },
) {
  const removed = yield* run(git, input.repoPath, ["worktree", "remove", input.worktreePath]);
  if (!removed.ok) return { removed: false as const, reason: tail(removed.stderr) };
  // `-d` keeps a branch whose commits are not merged anywhere.
  if (input.branch) yield* run(git, input.repoPath, ["branch", "-d", input.branch]);
  return { removed: true as const };
});

/** Splits a scope entry into path segments up to its first glob character. */
function scopePrefix(entry: string): ReadonlyArray<string> {
  const segments = entry
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const prefix: Array<string> = [];
  for (const segment of segments) {
    if (/[*?[\]{}!]/.test(segment)) break;
    prefix.push(segment);
  }
  return prefix;
}

const isPrefixOf = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length <= b.length && a.every((segment, index) => segment === b[index]);

/**
 * Two scopes overlap when one entry's literal part (before any glob) is a path prefix of the
 * other's: `apps/web/**` and `apps/web/src/a.ts` overlap, `apps/web/**` and `apps/server/**` do
 * not. Coarse on purpose: it may queue two tasks that would not collide, never the reverse.
 */
export function scopesOverlap(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const prefixesA = a.map(scopePrefix);
  const prefixesB = b.map(scopePrefix);
  return prefixesA.some((pa) => prefixesB.some((pb) => isPrefixOf(pa, pb) || isPrefixOf(pb, pa)));
}

/** Trims scope entries and makes paths inside `repoPath` relative to it. */
export function normalizeScope(
  entries: ReadonlyArray<string> | undefined,
  repoPath: string | null,
): ReadonlyArray<string> {
  const out: Array<string> = [];
  for (const raw of entries ?? []) {
    let entry = raw.trim().replace(/\\/g, "/");
    if (repoPath !== null && entry.startsWith(`${repoPath}/`)) {
      entry = entry.slice(repoPath.length + 1);
    }
    entry = entry.replace(/^\.\//, "");
    if (entry !== "" && !out.includes(entry)) out.push(entry);
  }
  return out;
}
