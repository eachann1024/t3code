// A Bot worker with a `repo` gets its own detached git worktree of the repo's checked-out branch;
// no branch is created. When it finishes, T3 rebases that worktree's commits onto the branch's latest tip, runs the
// pre-commit hook over the combined change and fast-forwards the branch. Nothing is ever forced
// or discarded: a conflict, a failing hook or a failing Git step goes back to the worker.
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { removePathBypassAsar as removePathBypassAsarRaw } from "../vcs/removePathBypassAsar.ts";

type Git = GitVcsDriver.GitVcsDriver["Service"];

const HOOK_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_TAIL_CHARS = 1_500;

interface GitRun {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (
  git: Git,
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs?: number,
  raw = false,
  stdin?: string,
) =>
  git
    .execute({
      operation: "BotWorktreeMerge",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: timeoutMs ?? 120_000,
      maxOutputBytes: 1_000_000,
      appendTruncationMarker: true,
      ...(stdin !== undefined ? { stdin } : {}),
    })
    .pipe(
      Effect.map((result): GitRun => ({
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        stdout: raw ? result.stdout : result.stdout.trim(),
        stderr: result.stderr.trim(),
      })),
      Effect.catch((error) =>
        Effect.succeed<GitRun>({ ok: false, exitCode: -1, stdout: "", stderr: error.message }),
      ),
    );

const tail = (text: string) =>
  text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;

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

/** Branches of workers whose commits are kept, not merged. */
export const WORKER_BRANCH_PREFIX = "bot/";

/**
 * Creates (or reuses, after a restart) a worktree at the target branch's latest tip: detached
 * when its commits are merged for the worker, on its own `branch` when they are kept as they are.
 */
export const ensureTaskWorktree = Effect.fn("BotWorktreeMerge.ensureTaskWorktree")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
    readonly exists: boolean;
    readonly branch?: string | undefined;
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
    ...(input.branch === undefined ? ["--detach"] : ["-b", input.branch]),
    input.worktreePath,
    `refs/heads/${input.targetBranch}`,
  ]);
  if (created.ok) return { ok: true as const };
  return {
    ok: false as const,
    reason: `git worktree add failed: ${tail(created.stderr)}`,
  };
});

/** A rebase Git has not finished: its directory. `REBASE_HEAD` survives a finished rebase. */
const rebaseInProgress = Effect.fn("BotWorktreeMerge.rebaseInProgress")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  worktreePath: string,
) {
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const dir = yield* run(git, worktreePath, ["rev-parse", "--git-path", name]);
    if (!dir.ok || dir.stdout === "") return null;
    const present = yield* fs.exists(dir.stdout).pipe(Effect.orElseSucceed(() => false));
    if (present) return "A rebase is still in progress; finish it (`git rebase --continue`).";
  }
  return null;
});

// The pre-commit check moves HEAD to the target tip. This ref and file live in the worktree's
// own git dir: the ref keeps that commit from being collected after SIGKILL, and the file names
// the tip, so the next start can put HEAD back before anyone reads status.
const MERGE_HOLD_REF = "refs/worktree/t3-merge-hold";
const MERGE_HOLD_FILE = "t3-merge-hold";

const isCommitSha = (value: string) => /^[0-9a-f]{40,64}$/i.test(value);

const mergeHoldFile = Effect.fn("BotWorktreeMerge.mergeHoldFile")(function* (
  git: Git,
  worktreePath: string,
) {
  const path = yield* run(git, worktreePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    MERGE_HOLD_FILE,
  ]);
  return path.ok && path.stdout !== "" ? path.stdout : null;
});

const readMergeHoldFile = Effect.fn("BotWorktreeMerge.readMergeHoldFile")(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const [originalLine, tipLine] = text.split("\n");
  const original = originalLine?.replace(/\r$/, "");
  const tip = tipLine?.replace(/\r$/, "");
  if (original === undefined || tip === undefined) return null;
  if (!isCommitSha(original) || !isCommitSha(tip)) return null;
  return { original, tip };
});

const dropMergeHold = Effect.fn("BotWorktreeMerge.dropMergeHold")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  worktreePath: string,
  filePath: string | null,
) {
  if (filePath !== null) yield* fs.remove(filePath).pipe(Effect.orElseSucceed(() => undefined));
  yield* run(git, worktreePath, ["update-ref", "-d", MERGE_HOLD_REF]);
});

const writeMergeHoldFile = Effect.fn("BotWorktreeMerge.writeMergeHoldFile")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  original: string,
  tip: string,
) {
  const temp = `${filePath}.tmp`;
  const wrote = yield* fs.writeFileString(temp, `${original}\n${tip}\n`).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!wrote) return false;
  const renamed = yield* fs.rename(temp, filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (renamed) return true;
  yield* fs.remove(temp).pipe(Effect.orElseSucceed(() => undefined));
  return false;
});

/** Writes the hold before HEAD moves. A crash after that still has the original commit on the ref. */
const recordMergeHold = Effect.fn("BotWorktreeMerge.recordMergeHold")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  worktreePath: string,
  original: string,
  tip: string,
) {
  const filePath = yield* mergeHoldFile(git, worktreePath);
  if (filePath === null) {
    return {
      kind: "failed" as const,
      detail: `Could not find the git dir of ${worktreePath} to record HEAD before the pre-commit hook.`,
    };
  }
  const wroteRef = yield* run(git, worktreePath, ["update-ref", MERGE_HOLD_REF, original]);
  if (!wroteRef.ok) {
    return {
      kind: "failed" as const,
      detail: `Could not record the worktree HEAD before the pre-commit hook: ${tail(wroteRef.stderr)}`,
    };
  }
  if (!(yield* writeMergeHoldFile(fs, filePath, original, tip))) {
    yield* run(git, worktreePath, ["update-ref", "-d", MERGE_HOLD_REF]);
    return {
      kind: "failed" as const,
      detail: `Could not record the pre-commit check in ${filePath}.`,
    };
  }
  return { kind: "recorded" as const };
});

const commitIsAncestorOfHead = Effect.fn("BotWorktreeMerge.commitIsAncestorOfHead")(function* (
  git: Git,
  worktreePath: string,
  commit: string,
) {
  const result = yield* run(git, worktreePath, ["merge-base", "--is-ancestor", commit, "HEAD"]);
  return result.exitCode === 0;
});

const resetBackDetail = (worktreePath: string, original: string, stderr: string) =>
  `Could not put the worktree HEAD back after the pre-commit hook (${tail(stderr)}); the commits are safe at ${original}: run \`git reset --soft ${original}\` in ${worktreePath}.`;

const leftInPlaceDetail = (worktreePath: string, head: string, original: string) =>
  `${worktreePath} HEAD is ${head} and was left there. The commits from before the pre-commit check are still at ${original}. Make sure their work is in HEAD (cherry-pick what is missing), then run \`git update-ref -d ${MERGE_HOLD_REF}\` in ${worktreePath} and finish again.`;

type MergeHoldRestore =
  | { readonly kind: "absent" }
  | { readonly kind: "restored" }
  | { readonly kind: "kept"; readonly detail: string }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * Puts HEAD back when a pre-commit check stopped after `reset --soft`. Only when HEAD is still
 * the tip that check moved to; a commit the worker made afterwards stays. Doing it again is a no-op.
 */
const restoreMergeHold = Effect.fn("BotWorktreeMerge.restoreMergeHold")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  worktreePath: string,
) {
  const filePath = yield* mergeHoldFile(git, worktreePath);
  const refRead = yield* run(git, worktreePath, [
    "rev-parse",
    "--verify",
    "--quiet",
    MERGE_HOLD_REF,
  ]);
  const refSha = refRead.ok && isCommitSha(refRead.stdout) ? refRead.stdout : null;
  // The ref is written first and removed last, so a file without it is stale.
  if (refRead.exitCode === 1) {
    if (filePath !== null) yield* fs.remove(filePath).pipe(Effect.orElseSucceed(() => undefined));
    return { kind: "absent" } satisfies MergeHoldRestore;
  }
  const recorded = filePath === null ? null : yield* readMergeHoldFile(fs, filePath);
  if (refSha === null && recorded === null) return { kind: "absent" } satisfies MergeHoldRestore;

  const headRead = yield* run(git, worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const head = headRead.ok && isCommitSha(headRead.stdout) ? headRead.stdout : null;
  const original = recorded?.original ?? refSha;
  if (original === null) {
    yield* dropMergeHold(git, fs, worktreePath, filePath);
    return { kind: "absent" } satisfies MergeHoldRestore;
  }
  if (head === null) {
    return {
      kind: "failed",
      detail: `Could not read HEAD in ${worktreePath} after a pre-commit check was interrupted. The commits from before it are at ${original}.`,
    } satisfies MergeHoldRestore;
  }

  const tip = recorded?.tip ?? null;
  if (tip !== null && head === tip) {
    let reset = yield* run(git, worktreePath, ["reset", "--soft", original]);
    if (!reset.ok) reset = yield* run(git, worktreePath, ["reset", "--soft", original]);
    const headNow = yield* run(git, worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (!reset.ok || headNow.stdout !== original) {
      return {
        kind: "failed",
        detail: resetBackDetail(worktreePath, original, reset.stderr),
      } satisfies MergeHoldRestore;
    }
    yield* dropMergeHold(git, fs, worktreePath, filePath);
    return { kind: "restored" } satisfies MergeHoldRestore;
  }

  if (head === original || (yield* commitIsAncestorOfHead(git, worktreePath, original))) {
    yield* dropMergeHold(git, fs, worktreePath, filePath);
    return { kind: "absent" } satisfies MergeHoldRestore;
  }
  return {
    kind: "kept",
    detail: leftInPlaceDetail(worktreePath, head, original),
  } satisfies MergeHoldRestore;
});

/** Uncommitted edits or an unfinished rebase block a merge; returns why, or null. */
export const worktreeNotReady = Effect.fn("BotWorktreeMerge.worktreeNotReady")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  worktreePath: string,
) {
  // A pre-commit check that died mid-reset looks like uncommitted work. Put the commits back
  // before status, or the worker is told to discard them.
  const held = yield* restoreMergeHold(git, fs, worktreePath);
  if (held.kind === "failed" || held.kind === "kept") return held.detail;
  const status = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!status.ok) return `Could not read git status in ${worktreePath}: ${tail(status.stderr)}`;
  const rebasing = yield* rebaseInProgress(git, fs, worktreePath);
  if (rebasing !== null) return rebasing;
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

/** Exit 0: `commit` is in `ref`; 1: it is not; anything else: Git could not tell (null). */
export const isAncestor = Effect.fn("BotWorktreeMerge.isAncestor")(function* (
  git: Git,
  cwd: string,
  commit: string,
  ref: string,
) {
  const result = yield* run(git, cwd, ["merge-base", "--is-ancestor", commit, ref]);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  return null;
});

/** Files changed between two commits. */
export const changedFilesBetween = Effect.fn("BotWorktreeMerge.changedFilesBetween")(function* (
  git: Git,
  cwd: string,
  base: string,
  head: string,
) {
  const diff = yield* run(git, cwd, ["diff", "--name-only", `${base}..${head}`]);
  return diff.ok && diff.stdout !== "" ? diff.stdout.split("\n") : [];
});

export type PrepareOutcome =
  | {
      readonly kind: "ready";
      /** Target tip the change was rebased onto; landing only fast-forwards from it. */
      readonly tip: string;
      /** The commit the pre-commit hook passed on. */
      readonly head: string;
      readonly commits: number;
      readonly hookExitCode: number;
    }
  | { readonly kind: "nothing" }
  | {
      /** conflict and hooks are the worker's to fix; target means Git or the main checkout blocked it. */
      readonly kind: "conflict" | "hooks" | "target";
      readonly detail: string;
      readonly hookExitCode?: number | undefined;
    };

/**
 * Rebases the worktree onto the target's latest tip and runs pre-commit over the whole change.
 * Every Git step that fails stops here; nothing in the worktree is ever discarded.
 */
export const prepareTaskMerge = Effect.fn("BotWorktreeMerge.prepareTaskMerge")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
    readonly fs: FileSystem.FileSystem;
  },
) {
  const { repoPath, targetBranch, worktreePath } = input;
  const targetRef = `refs/heads/${targetBranch}`;
  // Before status: a check killed mid-hook leaves HEAD on the target tip and the commits
  // looking uncommitted. Startup recovery enters here.
  const held = yield* restoreMergeHold(git, input.fs, worktreePath);
  if (held.kind === "failed" || held.kind === "kept") {
    return { kind: "target", detail: held.detail } satisfies PrepareOutcome;
  }
  // A rebase left behind by a restart would block everything below. Its directory is the
  // signal: `REBASE_HEAD` stays after a rebase that already finished.
  const rebaseDir = yield* rebaseInProgress(git, input.fs, worktreePath);
  if (rebaseDir !== null) {
    const aborted = yield* run(git, worktreePath, ["rebase", "--abort"]);
    if (!aborted.ok) {
      return {
        kind: "target",
        detail: `A rebase left in ${worktreePath} could not be aborted: ${tail(aborted.stderr)}`,
      } satisfies PrepareOutcome;
    }
  }
  const dirty = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!dirty.ok) {
    return {
      kind: "target",
      detail: `Could not read git status in ${worktreePath}: ${tail(dirty.stderr)}`,
    } satisfies PrepareOutcome;
  }
  if (dirty.stdout !== "") {
    return {
      kind: "conflict",
      detail: `The worktree has uncommitted changes (${dirty.stdout.split("\n").slice(0, 10).join(", ")}); T3 merges commits only.`,
    } satisfies PrepareOutcome;
  }

  const tip = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
  if (!tip.ok) {
    return {
      kind: "target",
      detail: `Branch ${targetBranch} is missing.`,
    } satisfies PrepareOutcome;
  }
  const ahead = yield* run(git, worktreePath, ["rev-list", "--count", `${tip.stdout}..HEAD`]);
  const commits = Number(ahead.stdout);
  if (!ahead.ok || !Number.isFinite(commits)) {
    return {
      kind: "target",
      detail: `Could not count the worktree's commits: ${tail(ahead.stderr)}`,
    } satisfies PrepareOutcome;
  }
  if (commits === 0) return { kind: "nothing" } satisfies PrepareOutcome;

  const base = yield* run(git, worktreePath, ["merge-base", "HEAD", tip.stdout]);
  if (!base.ok || base.stdout !== tip.stdout) {
    const rebased = yield* run(git, worktreePath, ["rebase", tip.stdout], HOOK_TIMEOUT_MS);
    if (!rebased.ok) {
      const unmerged = yield* run(git, worktreePath, ["diff", "--name-only", "--diff-filter=U"]);
      const aborted = yield* run(git, worktreePath, ["rebase", "--abort"]);
      const files = unmerged.stdout.split("\n").filter(Boolean);
      const abortNote = aborted.ok
        ? ""
        : ` The rebase could not be aborted (${tail(aborted.stderr)}); finish or abort it in the worktree.`;
      return {
        kind: "conflict",
        detail:
          (files.length > 0
            ? `Rebasing onto the latest ${targetBranch} conflicts in: ${files.join(", ")}.`
            : `Rebasing onto the latest ${targetBranch} failed: ${tail(rebased.stderr || rebased.stdout)}`) +
          abortNote,
      } satisfies PrepareOutcome;
    }
  }

  const head = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
  if (!head.ok) {
    return { kind: "target", detail: "Could not read the worktree HEAD." } satisfies PrepareOutcome;
  }

  // The hook diffs the index against HEAD, so HEAD has to be the tip while it runs. The hold is
  // written first: an interrupt restores, and a SIGKILL is repaired the next time prepare runs.
  const recorded = yield* recordMergeHold(git, input.fs, worktreePath, head.stdout, tip.stdout);
  if (recorded.kind === "failed") {
    return { kind: "target", detail: recorded.detail } satisfies PrepareOutcome;
  }
  let restoreFailure: string | null = null;
  const ran = yield* Effect.gen(function* () {
    const staged = yield* run(git, worktreePath, ["reset", "--soft", tip.stdout]);
    if (!staged.ok) return { staged, hook: null as GitRun | null };
    const hookRun = yield* run(
      git,
      worktreePath,
      ["hook", "run", "--ignore-missing", "pre-commit"],
      HOOK_TIMEOUT_MS,
    );
    return { staged, hook: hookRun };
  }).pipe(
    Effect.ensuring(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const restored = yield* restoreMergeHold(git, input.fs, worktreePath);
          if (restored.kind === "failed") restoreFailure = restored.detail;
        }),
      ),
    ),
  );
  if (restoreFailure !== null) {
    return { kind: "target", detail: restoreFailure } satisfies PrepareOutcome;
  }
  if (!ran.staged.ok) {
    return {
      kind: "target",
      detail: `Could not stage the change for the pre-commit hook: ${tail(ran.staged.stderr)}`,
    } satisfies PrepareOutcome;
  }
  const hook = ran.hook;
  if (hook === null) {
    return {
      kind: "target",
      detail: "Could not run the pre-commit hook.",
    } satisfies PrepareOutcome;
  }
  const headNow = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
  if (!headNow.ok || headNow.stdout !== head.stdout) {
    return {
      kind: "target",
      detail:
        headNow.ok && headNow.stdout !== tip.stdout
          ? leftInPlaceDetail(worktreePath, headNow.stdout, head.stdout)
          : resetBackDetail(worktreePath, head.stdout, headNow.stderr),
    } satisfies PrepareOutcome;
  }
  const after = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!after.ok) {
    return {
      kind: "target",
      detail: `Could not read git status after the pre-commit hook: ${tail(after.stderr)}`,
    } satisfies PrepareOutcome;
  }
  if (!hook.ok) {
    return {
      kind: "hooks",
      detail: `The pre-commit hook failed on the rebased change:\n${tail(hook.stderr || hook.stdout)}${after.stdout !== "" ? `\nIt also left changes in the worktree (${after.stdout.split("\n").slice(0, 10).join(", ")}); they were kept.` : ""}`,
      hookExitCode: hook.exitCode === 0 ? 1 : hook.exitCode,
    } satisfies PrepareOutcome;
  }
  if (after.stdout !== "") {
    // Hook rewrites or edits made while it ran stay in the worktree for the worker to commit.
    return {
      kind: "hooks",
      detail: `The worktree changed while the pre-commit hook ran (${after.stdout.split("\n").slice(0, 10).join(", ")}); the changes were kept uncommitted. Review and commit them, then finish again.`,
      hookExitCode: 1,
    } satisfies PrepareOutcome;
  }
  return {
    kind: "ready",
    tip: tip.stdout,
    head: head.stdout,
    commits,
    hookExitCode: hook.exitCode,
  } satisfies PrepareOutcome;
});

export type LandOutcome =
  | { readonly kind: "landed" }
  /** The target moved since `tip`; prepare again. */
  | { readonly kind: "moved" }
  /** Ignored or uncommitted files in the main checkout would be overwritten; nothing was touched there. */
  | { readonly kind: "blocked"; readonly files: ReadonlyArray<string>; readonly detail: string }
  | { readonly kind: "target"; readonly detail: string };

/**
 * Paths from a refused fast-forward. Git prints them one per tab-prefixed line in every locale;
 * the words around them are translated, and the paths themselves are not quoted.
 */
function filesNamedInMergeRefusal(stderr: string): Array<string> {
  const files: Array<string> = [];
  for (const line of stderr.split("\n")) {
    if (!line.startsWith("\t")) continue;
    const path = line.endsWith("\r") ? line.slice(1, -1) : line.slice(1);
    if (path !== "") files.push(path);
  }
  return files;
}

const listForDetail = (files: ReadonlyArray<string>) =>
  `${files.slice(0, 10).join(", ")}${files.length > 10 ? `, +${files.length - 10} more` : ""}`;

function blockedCheckoutDetail(
  repoPath: string,
  files: ReadonlyArray<string>,
  ignored: ReadonlySet<string>,
): string {
  const ignoredFiles = files.filter((file) => ignored.has(file));
  const otherFiles = files.filter((file) => !ignored.has(file));
  if (otherFiles.length === 0) {
    return `${repoPath} has ignored files this change would overwrite (${listForDetail(files)}); they were left exactly as they are.`;
  }
  if (ignoredFiles.length === 0) {
    return `${repoPath} has uncommitted edits in files this change also touches (${listForDetail(files)}); they were left exactly as they are.`;
  }
  return `${repoPath} has ignored files this change would overwrite (${listForDetail(ignoredFiles)}) and uncommitted edits in other files it also touches (${listForDetail(otherFiles)}); they were left exactly as they are.`;
}

const ignoredPaths = Effect.fn("BotWorktreeMerge.ignoredPaths")(function* (
  git: Git,
  repoPath: string,
  files: ReadonlyArray<string>,
) {
  if (files.length === 0) return new Set<string>();
  const listed = yield* run(
    git,
    repoPath,
    ["check-ignore", "-z", "--stdin"],
    undefined,
    true,
    `${files.join("\0")}\0`,
  );
  return new Set(listed.stdout.split("\0").filter((file) => file !== ""));
});

/**
 * Files git refused to overwrite when fast-forwarding. Status misses ignored files, and a file
 * where a directory is (or the reverse); git's own list is the fallback. Read-only; empty when
 * the failure was about something else.
 */
const filesBlockingFastForward = Effect.fn("BotWorktreeMerge.filesBlockingFastForward")(function* (
  git: Git,
  repoPath: string,
  tip: string,
  head: string,
  stderr: string,
) {
  const incoming = yield* run(git, repoPath, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    `${tip}..${head}`,
  ]);
  const dirty = yield* run(
    git,
    repoPath,
    ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
    undefined,
    true,
  );
  const incomingFiles = new Set(incoming.stdout.split("\0").filter(Boolean));
  const dirtyFiles = dirty.stdout
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
  const files: Array<string> = [];
  const seen = new Set<string>();
  for (const file of [
    ...dirtyFiles.filter((file) => incomingFiles.has(file)),
    ...filesNamedInMergeRefusal(stderr),
  ]) {
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  return files;
});

/** Fast-forwards the target from exactly `tip` to `head`, or reports why it did not move. */
export const landTaskMerge = Effect.fn("BotWorktreeMerge.landTaskMerge")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly tip: string;
    readonly head: string;
  },
) {
  const { repoPath, targetBranch, tip, head } = input;
  const targetRef = `refs/heads/${targetBranch}`;
  const tipNow = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
  if (!tipNow.ok) {
    return { kind: "target", detail: `Branch ${targetBranch} is missing.` } satisfies LandOutcome;
  }
  if (tipNow.stdout !== tip) return { kind: "moved" } satisfies LandOutcome;

  const rootBranch = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (rootBranch.ok && rootBranch.stdout === targetBranch) {
    const merged = yield* run(git, repoPath, ["merge", "--ff-only", "--no-overwrite-ignore", head]);
    if (!merged.ok) {
      const files = yield* filesBlockingFastForward(git, repoPath, tip, head, merged.stderr);
      if (files.length > 0) {
        const ignored = yield* ignoredPaths(git, repoPath, files);
        return {
          kind: "blocked",
          files,
          detail: blockedCheckoutDetail(repoPath, files, ignored),
        } satisfies LandOutcome;
      }
      return {
        kind: "target",
        detail: `Fast-forwarding ${targetBranch} in ${repoPath} failed (usually uncommitted edits or ignored files there would be overwritten): ${tail(merged.stderr || merged.stdout)}`,
      } satisfies LandOutcome;
    }
  } else {
    const worktrees = yield* run(git, repoPath, ["worktree", "list", "--porcelain"]);
    if (!worktrees.ok) {
      return {
        kind: "target",
        detail: `Could not list the worktrees of ${repoPath}: ${tail(worktrees.stderr)}`,
      } satisfies LandOutcome;
    }
    if (worktrees.stdout.split("\n").includes(`branch ${targetRef}`)) {
      return {
        kind: "target",
        detail: `${targetBranch} is checked out in another worktree; T3 will not move it under that checkout.`,
      } satisfies LandOutcome;
    }
    const moved = yield* run(git, repoPath, ["update-ref", targetRef, head, tip]);
    if (!moved.ok) return { kind: "moved" } satisfies LandOutcome;
  }
  const landed = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
  if (landed.stdout !== head) {
    return {
      kind: "target",
      detail: `${targetBranch} is at ${landed.stdout.slice(0, 10) || "(unknown)"} instead of ${head.slice(0, 10)} after landing.`,
    } satisfies LandOutcome;
  }
  return { kind: "landed" } satisfies LandOutcome;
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

/** Removes a path without Electron's ASAR patch getting in the way; never fails. */
const removePathBypassAsar = Effect.fn("BotWorktreeMerge.removePathBypassAsar")(function* (
  targetPath: string,
) {
  return yield* removePathBypassAsarRaw(targetPath).pipe(
    Effect.map(() => ({ ok: true as const })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, reason: formatErrorCause(error) }),
    ),
  );
});

interface RegisteredWorktreeEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly prunable: boolean;
  readonly locked: boolean;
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
    let locked = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch refs/heads/")) {
        branch = line.slice("branch refs/heads/".length).trim();
      } else if (line.startsWith("prunable")) prunable = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
    }
    if (wtPath) entries.push({ path: wtPath, head, branch, prunable, locked });
  }
  return entries;
}

const realPathOrSelf = (fs: FileSystem.FileSystem, pathService: Path.Path, target: string) =>
  fs.realPath(target).pipe(Effect.orElseSucceed(() => pathService.resolve(target)));

/** The default branch checked out in `repoPath`, else `main`/`master`; null when none exists. */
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

/** Real path of the repository's common git dir, shared by all its checkouts; null outside Git. */
export const repositoryKey = Effect.fn("BotWorktreeMerge.repositoryKey")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  path: string,
) {
  const common = yield* run(git, path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok || common.stdout === "") return null;
  return yield* realPathOrSelf(fs, pathService, common.stdout);
});

/** The repository's main checkout, listed first by `git worktree list`; null when unreadable. */
export const mainCheckoutOf = Effect.fn("BotWorktreeMerge.mainCheckoutOf")(function* (
  git: Git,
  path: string,
) {
  const listed = yield* run(git, path, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return null;
  return parseWorktreeListPorcelain(listed.stdout)[0]?.path ?? null;
});

/** Repository identity of a task: its git common dir, or its repo path for older tasks. */
export const repoIdentity = (task: {
  readonly repoKey?: string | null | undefined;
  readonly repoPath: string | null;
}) => task.repoKey ?? task.repoPath;

/** Uncommitted, untracked or in-progress work in a checkout; returns why to keep it, or null. */
const localWorkKeepReason = Effect.fn("BotWorktreeMerge.localWorkKeepReason")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  checkoutPath: string,
) {
  const status = yield* run(git, checkoutPath, [
    "-c",
    "status.showUntrackedFiles=normal",
    "status",
    "--porcelain",
    "--ignore-submodules=none",
  ]);
  if (!status.ok) return `could not read git status (${tail(status.stderr || "unknown error")})`;
  if (status.stdout !== "") {
    return `has uncommitted or untracked changes (${status.stdout.split("\n").slice(0, 10).join(", ")})`;
  }
  // A merge is unfinished only while its file is there. A rebase is unfinished only while its
  // directory is: `REBASE_HEAD` is left behind after one that already finished.
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    const inProgress = yield* run(git, checkoutPath, ["rev-parse", "--verify", "--quiet", marker]);
    if (inProgress.ok) return `has an unfinished operation (${marker})`;
  }
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const markerPath = yield* run(git, checkoutPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker,
    ]);
    if (!markerPath.ok) return `could not inspect its git state (${tail(markerPath.stderr)})`;
    const present = yield* fs.exists(markerPath.stdout).pipe(Effect.orElseSucceed(() => true));
    if (present) return "has an unfinished rebase";
  }
  return null;
});

/**
 * Why a linked worktree must stay, or null when removing it loses nothing: it is registered and
 * unlocked, has no local work, and its HEAD is already in the target branch.
 */
export const worktreeKeepReason = Effect.fn("BotWorktreeMerge.worktreeKeepReason")(function* (
  git: Git,
  input: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly worktreePath: string;
    /** Branch the work must already be in; null checks the repository's default branch. */
    readonly targetBranch: string | null;
  },
) {
  const { fs, pathService } = input;
  const held = yield* restoreMergeHold(git, fs, input.worktreePath);
  if (held.kind === "failed" || held.kind === "kept") return held.detail;
  const realWorktree = yield* realPathOrSelf(fs, pathService, input.worktreePath);
  const listed = yield* run(git, realWorktree, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return `could not list its repository's worktrees (${tail(listed.stderr)})`;
  const entries = parseWorktreeListPorcelain(listed.stdout);
  let entryIndex = -1;
  for (const [index, entry] of entries.entries()) {
    if ((yield* realPathOrSelf(fs, pathService, entry.path)) === realWorktree) entryIndex = index;
  }
  if (entryIndex === -1) return "is not a registered worktree of its repository";
  if (entryIndex === 0) return "is a repository's main checkout, not a linked worktree";
  if (entries[entryIndex]!.locked) return "is locked (`git worktree unlock` first)";

  const localWork = yield* localWorkKeepReason(git, fs, realWorktree);
  if (localWork !== null) return localWork;

  const head = yield* run(git, realWorktree, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok || head.stdout === "") return "has no readable HEAD";
  // Commits on a branch of their own stay there when the folder goes.
  if (entries[entryIndex]!.branch?.startsWith(WORKER_BRANCH_PREFIX)) return null;
  const mainCheckout = entries[0]!.path;
  const targetBranch = input.targetBranch ?? (yield* resolveTargetBranch(git, mainCheckout));
  if (targetBranch === null) return "its repository has no branch to check its commits against";
  const targetRef = `refs/heads/${targetBranch}`;
  const targetExists = yield* run(git, realWorktree, [
    "rev-parse",
    "--verify",
    "--quiet",
    targetRef,
  ]);
  if (!targetExists.ok) return `branch ${targetBranch} to check its commits against is missing`;
  const merged = yield* isAncestor(git, realWorktree, head.stdout, targetRef);
  if (merged === null) return `could not tell whether HEAD is in ${targetBranch}`;
  if (!merged) {
    const count = yield* run(git, realWorktree, ["rev-list", "--count", `${targetRef}..HEAD`]);
    const label = entries[entryIndex]!.branch
      ? `branch ${entries[entryIndex]!.branch}`
      : `detached HEAD ${head.stdout.slice(0, 10)}`;
    return `${label} has ${count.ok ? count.stdout : "some"} commit(s) not in ${targetBranch}`;
  }
  return null;
});

/** Why a standalone repository must stay, or null when every commit also exists on a remote. */
const repositoryKeepReason = Effect.fn("BotWorktreeMerge.repositoryKeepReason")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  repoPath: string,
) {
  const worktrees = yield* run(git, repoPath, ["worktree", "list", "--porcelain"]);
  if (!worktrees.ok) return `could not list its worktrees (${tail(worktrees.stderr)})`;
  if (parseWorktreeListPorcelain(worktrees.stdout).length > 1) {
    return "is a repository other worktrees still depend on";
  }
  const localWork = yield* localWorkKeepReason(git, fs, repoPath);
  if (localWork !== null) return localWork;
  const stash = yield* run(git, repoPath, ["stash", "list"]);
  if (!stash.ok) return `could not read its stash (${tail(stash.stderr)})`;
  if (stash.stdout !== "") return "has stashed changes";
  const unpushed = yield* run(git, repoPath, [
    "rev-list",
    "--count",
    "HEAD",
    "--branches",
    "--tags",
    "--not",
    "--remotes",
  ]);
  if (!unpushed.ok) return `could not compare it with its remotes (${tail(unpushed.stderr)})`;
  if (unpushed.stdout !== "0") return `has ${unpushed.stdout} commit(s) on no remote`;
  return null;
});

type ScratchCheckout =
  | { readonly kind: "worktree"; readonly path: string }
  | { readonly kind: "repository"; readonly path: string };

/**
 * Walks a whole scratch folder without following links. Git checkouts are collected, not
 * entered; a folder that cannot be read or a patch file is kept, since its loss can't be judged.
 */
const scanScratchFolder = Effect.fn("BotWorktreeMerge.scanScratchFolder")(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  root: string,
) {
  const checkouts: Array<ScratchCheckout> = [];
  const kept: Array<{ readonly path: string; readonly reason: string }> = [];
  const gitMarkerKind = Effect.fn("BotWorktreeMerge.gitMarkerKind")(function* (dir: string) {
    const marker = pathService.join(dir, ".git");
    const present = yield* fs.exists(marker).pipe(Effect.option);
    if (Option.isNone(present)) return "unknown" as const;
    if (!present.value) return null;
    const info = yield* fs.stat(marker).pipe(Effect.option);
    if (Option.isNone(info)) return "unknown" as const;
    return info.value.type === "Directory" ? ("repository" as const) : ("worktree" as const);
  });

  const queue: Array<string> = [root];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    const kind = yield* gitMarkerKind(dir);
    if (kind === "unknown") {
      kept.push({ path: dir, reason: "could not check whether it is a git checkout" });
      continue;
    }
    if (kind !== null) {
      checkouts.push({ kind, path: dir });
      continue;
    }
    const entries = yield* fs.readDirectory(dir).pipe(Effect.option);
    if (Option.isNone(entries)) {
      kept.push({ path: dir, reason: "could not be read" });
      continue;
    }
    for (const name of entries.value) {
      const child = pathService.join(dir, name);
      // Removing a link removes only the link, never what it points to.
      const isLink = yield* fs.readLink(child).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (isLink) continue;
      const info = yield* fs.stat(child).pipe(Effect.option);
      if (Option.isNone(info)) {
        kept.push({ path: child, reason: "could not be inspected" });
        continue;
      }
      if (info.value.type === "Directory") {
        // Installed packages, never work; walking them would take minutes.
        if (name !== "node_modules") queue.push(child);
        continue;
      }
      if (/\.(patch|diff)$/i.test(name)) {
        kept.push({ path: child, reason: "is a patch file that may not be applied yet" });
      }
    }
  }
  return { checkouts, kept };
});

/**
 * Removes a scratch folder only when nothing in it would be lost: every git checkout inside is
 * clean and merged (worktrees) or fully on a remote (repositories), nothing is locked, unreadable
 * or a patch, and no worktree of a related repository sits under it without its `.git`.
 * Every folder is checked before anything is removed, and again right before each removal.
 */
export const reclaimScratchFolder = Effect.fn("BotWorktreeMerge.reclaimScratchFolder")(function* (
  git: Git,
  input: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly scratchPath: string;
    /** Repositories whose worktrees may sit under the folder even if their `.git` is gone. */
    readonly relatedRepoPaths: ReadonlyArray<string>;
    /** Paths finished without checks: a half-deleted folder looks like unsaved work. */
    readonly removalStarted?: ReadonlyArray<string>;
    /** Hears each path after its checks passed, right before its deletion starts. */
    readonly onRemoving?: (path: string) => Effect.Effect<void>;
  },
) {
  const { fs, pathService } = input;
  const root = yield* realPathOrSelf(fs, pathService, input.scratchPath);
  const started = new Set(input.removalStarted ?? []);
  const announce = (target: string) => input.onRemoving?.(target) ?? Effect.void;
  if (started.has(root)) {
    const resumed = yield* removePathBypassAsar(root);
    return resumed.ok
      ? { removed: [root], kept: [] as Array<{ readonly path: string; readonly reason: string }> }
      : {
          removed: [] as Array<string>,
          kept: [{ path: root, reason: `could not be removed: ${resumed.reason}` }],
        };
  }
  const relPath = (target: string) => pathService.relative(root, target) || ".";
  const within = (target: string) =>
    target === root || target.startsWith(`${root}${pathService.sep}`);

  const inspect = Effect.fn("BotWorktreeMerge.inspectScratch")(function* () {
    const scan = yield* scanScratchFolder(fs, pathService, root);
    const kept = scan.kept.map((item) => ({
      path: item.path,
      reason: `${relPath(item.path)} ${item.reason}`,
    }));
    const worktrees: Array<{
      readonly path: string;
      readonly mainCheckout: string;
      readonly branch: string | null;
    }> = [];
    const repos = new Set<string>();
    for (const candidate of input.relatedRepoPaths) repos.add(candidate);
    for (const checkout of scan.checkouts) {
      if (checkout.kind === "repository") {
        const reason = yield* repositoryKeepReason(git, fs, checkout.path);
        if (reason !== null) {
          kept.push({
            path: checkout.path,
            reason: `Repository ${relPath(checkout.path)} ${reason}`,
          });
        }
        continue;
      }
      const reason = started.has(checkout.path)
        ? null
        : yield* worktreeKeepReason(git, {
            fs,
            pathService,
            worktreePath: checkout.path,
            targetBranch: null,
          });
      if (reason !== null) {
        kept.push({ path: checkout.path, reason: `Worktree ${relPath(checkout.path)} ${reason}` });
        continue;
      }
      const listed = yield* run(git, checkout.path, ["worktree", "list", "--porcelain"]);
      const entries = parseWorktreeListPorcelain(listed.stdout);
      let branch: string | null = null;
      for (const entry of entries) {
        if ((yield* realPathOrSelf(fs, pathService, entry.path)) === checkout.path) {
          branch = entry.branch;
        }
      }
      worktrees.push({ path: checkout.path, mainCheckout: entries[0]!.path, branch });
      repos.add(entries[0]!.path);
    }
    // A registered worktree under the folder whose `.git` is gone looks like plain files.
    const found = new Set(scan.checkouts.map((checkout) => checkout.path));
    for (const repo of repos) {
      const listed = yield* run(git, repo, ["worktree", "list", "--porcelain"]);
      if (!listed.ok) continue;
      for (const entry of parseWorktreeListPorcelain(listed.stdout)) {
        const entryPath = yield* realPathOrSelf(fs, pathService, entry.path);
        if (!within(entryPath) || found.has(entryPath)) continue;
        const present = yield* fs.exists(entryPath).pipe(Effect.orElseSucceed(() => true));
        if (present) {
          kept.push({
            path: entryPath,
            reason: `Worktree ${relPath(entryPath)} of ${repo} has no readable .git; its changes can't be checked`,
          });
        }
      }
    }
    return { kept, worktrees, repos };
  });

  const first = yield* inspect();
  if (first.kept.length > 0) return { removed: [] as Array<string>, kept: first.kept };

  const removed: Array<string> = [];
  // Children first: a worktree nested in another must go before the one that holds it.
  const ordered = first.worktrees.toSorted(
    (left, right) =>
      right.path.split(pathService.sep).length - left.path.split(pathService.sep).length,
  );
  for (const worktree of ordered) {
    const resuming = started.has(worktree.path);
    const reason = resuming
      ? null
      : yield* worktreeKeepReason(git, {
          fs,
          pathService,
          worktreePath: worktree.path,
          targetBranch: null,
        });
    if (reason !== null) {
      return {
        removed,
        kept: [{ path: worktree.path, reason: `Worktree ${relPath(worktree.path)} ${reason}` }],
      };
    }
    if (!resuming) yield* announce(worktree.path);
    const removal = yield* git
      .removeWorktree({ cwd: worktree.mainCheckout, path: worktree.path, force: resuming })
      .pipe(Effect.result);
    if (Result.isFailure(removal)) {
      return {
        removed,
        kept: [
          {
            path: worktree.path,
            reason: `Worktree ${relPath(worktree.path)} could not be removed: ${formatErrorCause(removal.failure)}`,
          },
        ],
      };
    }
    removed.push(worktree.path);
    // `-d` keeps a branch whose commits are not merged anywhere.
    if (worktree.branch !== null) {
      yield* run(git, worktree.mainCheckout, ["branch", "-d", worktree.branch]);
    }
  }

  // The folder itself was the worktree.
  if (!(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => true)))) {
    return { removed, kept: [] as Array<{ readonly path: string; readonly reason: string }> };
  }
  const second = yield* inspect();
  if (second.kept.length > 0 || second.worktrees.length > 0) {
    const kept =
      second.kept.length > 0
        ? second.kept
        : second.worktrees.map((worktree) => ({
            path: worktree.path,
            reason: `Worktree ${relPath(worktree.path)} is still registered`,
          }));
    return { removed, kept };
  }
  yield* announce(root);
  const rootRemoval = yield* removePathBypassAsar(root);
  if (!rootRemoval.ok) {
    return {
      removed,
      kept: [{ path: root, reason: `could not be removed: ${rootRemoval.reason}` }],
    };
  }
  removed.push(root);
  return { removed, kept: [] as Array<{ readonly path: string; readonly reason: string }> };
});

/** Files outside every scope entry; empty when the scope is empty (no scope, no limit). */
export function filesOutsideScope(
  files: ReadonlyArray<string>,
  scope: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (scope.length === 0) return [];
  const prefixes = scope.map(scopePrefix);
  return files.filter((file) => {
    const segments = file.split("/").filter((segment) => segment !== "");
    return !prefixes.some((prefix) => isPrefixOf(prefix, segments));
  });
}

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
