// A Bot worker with a `repo` gets its own git worktree cut from the repo's checked-out branch.
// When it finishes, T3 rebases that worktree's commits onto the branch's latest tip, runs the
// pre-commit hook over the combined change and fast-forwards the branch. Nothing is ever forced:
// a conflict or a failing hook goes back to the worker.
import * as NodeModule from "node:module";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

type Git = GitVcsDriver.GitVcsDriver["Service"];

const HOOK_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_TAIL_CHARS = 1_500;

interface GitRun {
  readonly ok: boolean;
  readonly exitCode: number;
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
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      })),
      Effect.catch((error) =>
        Effect.succeed<GitRun>({ ok: false, exitCode: -1, stdout: "", stderr: error.message }),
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
  | {
      readonly kind: "merged";
      readonly commit: string;
      readonly commits: number;
      readonly hookExitCode: number;
    }
  | { readonly kind: "nothing" }
  | {
      /** conflict and hooks are the worker's to fix; target means the main checkout blocked it. */
      readonly kind: "conflict" | "hooks" | "target";
      readonly detail: string;
      readonly hookExitCode?: number | undefined;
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
        hookExitCode: hook.exitCode === 0 ? 1 : hook.exitCode,
      } as const;
    }
    if (after.stdout !== "") {
      return {
        kind: "hooks",
        detail: `The pre-commit hook rewrote files on the rebased change (${after.stdout.split("\n").slice(0, 10).join(", ")}); run it, commit the result and finish again.`,
        hookExitCode: 1,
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
      hookExitCode: hook.exitCode,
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

export function formatErrorCause(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as {
      readonly code?: unknown;
      readonly syscall?: unknown;
      readonly path?: unknown;
      readonly description?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    const parts: Array<string> = [];
    const code = typeof record.code === "string" && record.code.length > 0 ? record.code : null;
    const syscall =
      typeof record.syscall === "string" && record.syscall.length > 0 ? record.syscall : null;
    const desc =
      typeof record.description === "string" && record.description.length > 0
        ? record.description
        : null;
    const msg =
      typeof record.message === "string" && record.message.length > 0 ? record.message : null;
    if (code) parts.push(code);
    if (syscall && !msg?.includes(syscall)) parts.push(syscall);
    if (desc) parts.push(desc);
    else if (msg) parts.push(msg);
    if (
      typeof record.path === "string" &&
      record.path.length > 0 &&
      !parts.some((p) => p.includes(record.path as string))
    ) {
      parts.push(`(${record.path})`);
    }
    if (record.cause && record.cause !== error) {
      const causeDetail = formatErrorCause(record.cause);
      if (causeDetail && !parts.some((p) => p.includes(causeDetail))) {
        parts.push(`cause: ${causeDetail}`);
      }
    }
    if (parts.length > 0) return parts.join(" ");
  }
  return String(error);
}

type FsRmFn = (
  path: string,
  options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number },
) => Promise<void>;

let cachedBypassRm: FsRmFn | undefined;
let cachedUsesOriginalFs = false;

function getBypassAsarRm(): { readonly rm: FsRmFn; readonly usesOriginalFs: boolean } {
  if (cachedBypassRm === undefined) {
    const req = NodeModule.createRequire(import.meta.url);
    if (typeof process.versions.electron === "string") {
      try {
        const orig = req("original-fs") as { promises?: { rm?: FsRmFn } };
        if (typeof orig?.promises?.rm === "function") {
          cachedBypassRm = orig.promises.rm.bind(orig.promises);
          cachedUsesOriginalFs = true;
        }
      } catch {
        // Fall back to node:fs/promises with process.noAsar toggle below.
      }
    }
    if (cachedBypassRm === undefined) {
      const fsp = req("node:fs/promises") as { rm: FsRmFn };
      cachedBypassRm = fsp.rm.bind(fsp);
    }
  }
  return { rm: cachedBypassRm, usesOriginalFs: cachedUsesOriginalFs };
}

/**
 * Removes a file or directory without Electron's ASAR fs patch treating `.asar` files inside
 * `node_modules` as virtual directories, and surfaces the underlying OS error instead of `Unknown`.
 */
export const removePathBypassAsar = Effect.fn("BotWorktreeMerge.removePathBypassAsar")(function* (
  targetPath: string,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const { rm, usesOriginalFs } = getBypassAsarRm();
      const proc = process as NodeJS.Process & { noAsar?: boolean };
      const shouldToggleNoAsar = !usesOriginalFs && typeof process.versions.electron === "string";
      const prevNoAsar = proc.noAsar;
      if (shouldToggleNoAsar) proc.noAsar = true;
      try {
        await rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } finally {
        if (shouldToggleNoAsar) proc.noAsar = prevNoAsar;
      }
    },
    catch: (error) => formatErrorCause(error),
  }).pipe(
    Effect.map(() => ({ ok: true as const })),
    Effect.catch((reason) => Effect.succeed({ ok: false as const, reason })),
  );
});

interface RegisteredWorktreeEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly prunable: boolean;
}

function parseWorktreeListPorcelain(output: string): Array<RegisteredWorktreeEntry> {
  const entries: Array<RegisteredWorktreeEntry> = [];
  const blocks = output
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean);
  for (const block of blocks) {
    let wtPath: string | null = null;
    let head: string | null = null;
    let branch: string | null = null;
    let prunable = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch refs/heads/")) {
        branch = line.slice("branch refs/heads/".length).trim();
      } else if (line.startsWith("prunable")) prunable = true;
    }
    if (wtPath) entries.push({ path: wtPath, head, branch, prunable });
  }
  return entries;
}

const findNestedGitWorktreeDirs = Effect.fn("BotWorktreeMerge.findNestedGitWorktreeDirs")(
  function* (fs: FileSystem.FileSystem, pathService: Path.Path, rootDir: string, maxDepth = 3) {
    const found: Array<string> = [];
    const queue: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: rootDir, depth: 1 },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth > maxDepth) continue;
      const entries = yield* fs
        .readDirectory(current.dir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const name of entries) {
        if (name === "node_modules" || name === ".git") continue;
        const childPath = pathService.join(current.dir, name);
        const childStat = yield* fs.stat(childPath).pipe(Effect.orElseSucceed(() => null));
        if (!childStat || childStat.type !== "Directory") continue;
        const gitStat = yield* fs
          .stat(pathService.join(childPath, ".git"))
          .pipe(Effect.orElseSucceed(() => null));
        if (gitStat && gitStat.type === "File") {
          found.push(childPath);
          continue;
        }
        queue.push({ dir: childPath, depth: current.depth + 1 });
      }
    }
    return found;
  },
);

const resolveTargetBranch = Effect.fn("BotWorktreeMerge.resolveTargetBranch")(function* (
  git: Git,
  repoPath: string,
) {
  const checkedOut = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (checkedOut.ok && checkedOut.stdout !== "") return checkedOut.stdout;
  for (const candidate of ["main", "master"]) {
    const exists = yield* run(git, repoPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${candidate}`,
    ]);
    if (exists.ok) return candidate;
  }
  return null;
});

const isCommitMergedInto = Effect.fn("BotWorktreeMerge.isCommitMergedInto")(function* (
  git: Git,
  repoPath: string,
  commit: string,
  targetBranch: string,
) {
  const ancestor = yield* run(git, repoPath, [
    "merge-base",
    "--is-ancestor",
    commit,
    `refs/heads/${targetBranch}`,
  ]);
  if (ancestor.ok) return { merged: true as const, ahead: 0 };
  const count = yield* run(git, repoPath, [
    "rev-list",
    "--count",
    `refs/heads/${targetBranch}..${commit}`,
  ]);
  const ahead = count.ok ? Number(count.stdout) : Number.NaN;
  return { merged: false as const, ahead: Number.isFinite(ahead) ? ahead : null };
});

/**
 * Finds and safely removes any registered git worktrees nested inside a scratch directory.
 * A nested worktree is removed (via `git worktree remove` + `branch -d`, pruning if needed)
 * only when its working tree is clean and its HEAD is already merged into the repo's target
 * branch; otherwise it is kept with an explicit reason.
 */
export const cleanupNestedWorktrees = Effect.fn("BotWorktreeMerge.cleanupNestedWorktrees")(
  function* (
    git: Git,
    input: {
      readonly fs: FileSystem.FileSystem;
      readonly pathService: Path.Path;
      readonly scratchPath: string;
      readonly fallbackRepoPaths?: ReadonlyArray<string> | undefined;
    },
  ) {
    const { fs, pathService } = input;
    const resolvedScratch = pathService.resolve(input.scratchPath);
    const scratchPrefix = `${resolvedScratch}${pathService.sep}`;
    const kept: Array<{ readonly path: string; readonly reason: string }> = [];
    const removed: Array<string> = [];
    const handledPaths = new Set<string>();
    const reposToCheck = new Set<string>();

    for (const candidate of input.fallbackRepoPaths ?? []) {
      if (candidate) reposToCheck.add(pathService.resolve(candidate));
    }

    const nestedDirs = yield* findNestedGitWorktreeDirs(fs, pathService, resolvedScratch);

    for (const wtDir of nestedDirs) {
      const resolvedWt = pathService.resolve(wtDir);
      handledPaths.add(resolvedWt);
      const rel = pathService.relative(resolvedScratch, resolvedWt) || resolvedWt;

      const commonDir = yield* run(git, resolvedWt, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      if (!commonDir.ok || commonDir.stdout === "") {
        kept.push({
          path: resolvedWt,
          reason: `Nested worktree ${rel} has an unreadable gitdir: ${tail(commonDir.stderr || "unknown git error")}`,
        });
        continue;
      }
      const repoRoot =
        pathService.basename(commonDir.stdout) === ".git"
          ? pathService.dirname(commonDir.stdout)
          : commonDir.stdout;
      reposToCheck.add(repoRoot);

      const notReady = yield* worktreeNotReady(git, resolvedWt);
      if (notReady !== null) {
        kept.push({ path: resolvedWt, reason: `Nested worktree ${rel}: ${notReady}` });
        continue;
      }

      const headRes = yield* run(git, resolvedWt, ["rev-parse", "HEAD"]);
      if (!headRes.ok || headRes.stdout === "") {
        kept.push({
          path: resolvedWt,
          reason: `Nested worktree ${rel}: could not resolve HEAD (${tail(headRes.stderr)}).`,
        });
        continue;
      }
      const branchRes = yield* run(git, resolvedWt, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      const branch = branchRes.ok && branchRes.stdout !== "" ? branchRes.stdout : null;

      const targetBranch = yield* resolveTargetBranch(git, repoRoot);
      if (targetBranch === null) {
        kept.push({
          path: resolvedWt,
          reason: `Nested worktree ${rel}: could not determine target branch of ${repoRoot}.`,
        });
        continue;
      }

      const mergeCheck = yield* isCommitMergedInto(git, repoRoot, headRes.stdout, targetBranch);
      if (!mergeCheck.merged) {
        const refLabel = branch ? `branch ${branch}` : `HEAD ${headRes.stdout.slice(0, 10)}`;
        const countText =
          mergeCheck.ahead !== null ? `${mergeCheck.ahead} unmerged commit(s)` : "unmerged commits";
        kept.push({
          path: resolvedWt,
          reason: `Nested worktree ${rel} (${refLabel}) has ${countText} not in ${targetBranch}.`,
        });
        continue;
      }

      let removedWt = yield* run(git, repoRoot, ["worktree", "remove", resolvedWt]);
      if (!removedWt.ok) {
        // Working tree is already verified clean and merged; ignored files (e.g. node_modules)
        // can block a plain remove, so retry with --force, then bypass-asar rm + prune.
        removedWt = yield* run(git, repoRoot, ["worktree", "remove", "--force", resolvedWt]);
      }
      if (!removedWt.ok) {
        const dirRm = yield* removePathBypassAsar(resolvedWt);
        if (!dirRm.ok) {
          kept.push({
            path: resolvedWt,
            reason: `Failed to remove nested worktree ${rel}: ${dirRm.reason}`,
          });
          continue;
        }
        yield* run(git, repoRoot, ["worktree", "prune"]);
      }
      if (branch && branch !== targetBranch) {
        yield* run(git, repoRoot, ["branch", "-d", branch]);
      }
      removed.push(resolvedWt);
    }

    // Also catch registered-but-prunable worktrees under the scratch folder (e.g. `.git` was
    // already deleted by an earlier failed cleanup while `node_modules` remained).
    for (const repoRoot of reposToCheck) {
      const listRes = yield* run(git, repoRoot, ["worktree", "list", "--porcelain"]);
      if (!listRes.ok || listRes.stdout === "") continue;
      const targetBranch = yield* resolveTargetBranch(git, repoRoot);
      for (const entry of parseWorktreeListPorcelain(listRes.stdout)) {
        const resolvedEntry = pathService.resolve(entry.path);
        if (resolvedEntry !== resolvedScratch && !resolvedEntry.startsWith(scratchPrefix)) {
          continue;
        }
        if (handledPaths.has(resolvedEntry)) continue;
        handledPaths.add(resolvedEntry);

        const rel = pathService.relative(resolvedScratch, resolvedEntry) || resolvedEntry;
        if (entry.head && targetBranch) {
          const mergeCheck = yield* isCommitMergedInto(git, repoRoot, entry.head, targetBranch);
          if (!mergeCheck.merged) {
            const refLabel = entry.branch
              ? `branch ${entry.branch}`
              : `HEAD ${entry.head.slice(0, 10)}`;
            kept.push({
              path: resolvedEntry,
              reason: `Registered worktree ${rel} (${refLabel}) has unmerged commits not in ${targetBranch}.`,
            });
            continue;
          }
        }
        if (entry.prunable) {
          const dirRm = yield* removePathBypassAsar(resolvedEntry);
          if (!dirRm.ok) {
            kept.push({
              path: resolvedEntry,
              reason: `Failed to remove prunable worktree directory ${rel}: ${dirRm.reason}`,
            });
            continue;
          }
          yield* run(git, repoRoot, ["worktree", "prune"]);
        } else {
          const notReady = yield* worktreeNotReady(git, resolvedEntry);
          if (notReady !== null) {
            kept.push({ path: resolvedEntry, reason: `Registered worktree ${rel}: ${notReady}` });
            continue;
          }
          let rmRes = yield* run(git, repoRoot, ["worktree", "remove", resolvedEntry]);
          if (!rmRes.ok) {
            rmRes = yield* run(git, repoRoot, ["worktree", "remove", "--force", resolvedEntry]);
          }
          if (!rmRes.ok) {
            const dirRm = yield* removePathBypassAsar(resolvedEntry);
            if (!dirRm.ok) {
              kept.push({
                path: resolvedEntry,
                reason: `Failed to remove registered worktree ${rel}: ${dirRm.reason}`,
              });
              continue;
            }
            yield* run(git, repoRoot, ["worktree", "prune"]);
          }
        }
        if (entry.branch && entry.branch !== targetBranch) {
          yield* run(git, repoRoot, ["branch", "-d", entry.branch]);
        }
        removed.push(resolvedEntry);
      }
    }

    return { removed, kept };
  },
);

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
