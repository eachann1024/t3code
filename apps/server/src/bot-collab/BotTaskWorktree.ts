import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";

type Git = GitVcsDriver.GitVcsDriver["Service"];

const HOOK_TIMEOUT_MS = 15 * 60_000;
const TAIL_CHARS = 1_500;
/** Depth of `node_modules` folders linked into a new worktree (root, apps/x, packages/x). */
const NODE_MODULES_DEPTH = 3;

const tail = (text: string) => (text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text);

const run = (git: Git, cwd: string, args: ReadonlyArray<string>, timeoutMs = 120_000) =>
  git
    .execute({
      operation: "BotTaskWorktree",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs,
      maxOutputBytes: 1_000_000,
      appendTruncationMarker: true,
    })
    .pipe(
      Effect.map((result) => ({
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      })),
      Effect.catch((error) =>
        Effect.succeed({ ok: false, exitCode: -1, stdout: "", stderr: error.message }),
      ),
    );

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

/** A write task has its own worktree when its folder is not the repository checkout itself. */
export const hasOwnWorktree = (task: {
  readonly repoPath: string | null;
  readonly worktreePath: string | null;
}) => task.repoPath !== null && task.worktreePath !== null && task.worktreePath !== task.repoPath;

const scopePrefix = (entry: string) => {
  const prefix: Array<string> = [];
  for (const segment of entry.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (/[*?[\]{}!]/.test(segment)) break;
    prefix.push(segment);
  }
  return prefix;
};

/** Declared scopes collide when one entry is a folder of, or the same path as, the other. Empty never collides. */
export function scopesOverlap(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const rights = right.map(scopePrefix);
  return left.map(scopePrefix).some((a) =>
    rights.some((b) => {
      const n = Math.min(a.length, b.length);
      return a.slice(0, n).every((segment, index) => segment === b[index]);
    }),
  );
}

export const taskWorktreePath = (pathService: Path.Path, worktreesDir: string, taskId: string) =>
  pathService.join(worktreesDir, "bot", taskId);

/**
 * Gives the worktree the main checkout's installed dependencies without an install: a real
 * `node_modules` folder whose entries link to the main checkout's, except links to the repo's own
 * workspace packages, which keep their relative target so they resolve inside the worktree.
 * Skipped where the repository does not ignore `node_modules`.
 */
export const linkNodeModules = Effect.fn("BotTaskWorktree.linkNodeModules")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  repoPath: string,
  worktreePath: string,
) {
  const isDirectory = (abs: string) =>
    fs.stat(abs).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const found: Array<string> = [];
  const pending: Array<{ readonly rel: string; readonly depth: number }> = [{ rel: "", depth: 1 }];
  while (pending.length > 0) {
    const { rel, depth } = pending.shift()!;
    const names = yield* fs
      .readDirectory(pathService.join(repoPath, rel))
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const childRel = rel === "" ? name : `${rel}/${name}`;
      if (!(yield* isDirectory(pathService.join(repoPath, childRel)))) continue;
      if (name === "node_modules") found.push(childRel);
      else if (depth < NODE_MODULES_DEPTH) pending.push({ rel: childRel, depth: depth + 1 });
    }
  }
  const mirrorEntry = Effect.fn("BotTaskWorktree.mirrorEntry")(function* (
    sourceDir: string,
    targetDir: string,
    name: string,
  ) {
    const source = pathService.join(sourceDir, name);
    const target = pathService.join(targetDir, name);
    const link = yield* fs.readLink(source).pipe(Effect.option);
    const resolved = Option.isSome(link) ? pathService.resolve(sourceDir, link.value) : null;
    const workspaceLink =
      Option.isSome(link) &&
      !pathService.isAbsolute(link.value) &&
      resolved !== null &&
      resolved.startsWith(`${repoPath}${pathService.sep}`) &&
      !resolved.split(pathService.sep).includes("node_modules");
    yield* fs.symlink(workspaceLink ? link.value : source, target).pipe(Effect.ignore);
  });
  for (const rel of found) {
    const sourceDir = pathService.join(repoPath, rel);
    const targetDir = pathService.join(worktreePath, rel);
    if (!(yield* isDirectory(pathService.dirname(targetDir)))) continue;
    if (yield* fs.exists(targetDir).pipe(Effect.orElseSucceed(() => true))) continue;
    const ignored = yield* run(git, worktreePath, ["check-ignore", "-q", `${rel}/`]);
    if (!ignored.ok) continue;
    yield* fs.makeDirectory(targetDir, { recursive: true }).pipe(Effect.ignore);
    const names = yield* fs
      .readDirectory(sourceDir)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    for (const name of names) {
      const scoped =
        name.startsWith("@") && (yield* isDirectory(pathService.join(sourceDir, name)));
      const isLink = Option.isSome(
        yield* fs.readLink(pathService.join(sourceDir, name)).pipe(Effect.option),
      );
      if (!scoped || isLink) {
        yield* mirrorEntry(sourceDir, targetDir, name);
        continue;
      }
      const scopeSource = pathService.join(sourceDir, name);
      const scopeTarget = pathService.join(targetDir, name);
      yield* fs.makeDirectory(scopeTarget, { recursive: true }).pipe(Effect.ignore);
      const members = yield* fs
        .readDirectory(scopeSource)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const member of members) yield* mirrorEntry(scopeSource, scopeTarget, member);
    }
  }
});

const validateTaskWorktree = Effect.fn("BotTaskWorktree.validateTaskWorktree")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  repoPath: string,
  worktreePath: string,
) {
  const [repoKey, worktreeKey, root, actualPath, branch] = yield* Effect.all(
    [
      BotRepoWorkspace.repositoryKey(git, fs, pathService, repoPath),
      BotRepoWorkspace.repositoryKey(git, fs, pathService, worktreePath),
      run(git, worktreePath, ["rev-parse", "--show-toplevel"]),
      fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null)),
      run(git, worktreePath, ["symbolic-ref", "--quiet", "HEAD"]),
    ],
    { concurrency: "unbounded" },
  );
  if (
    repoKey === null ||
    repoKey !== worktreeKey ||
    !root.ok ||
    actualPath !== root.stdout ||
    branch.exitCode !== 1
  ) {
    return `${worktreePath} is not a detached worktree of ${repoPath}.`;
  }
  return null;
});

/** Creates, or reuses after a restart, a detached worktree at the target branch's latest tip. */
export const ensureTaskWorktree = Effect.fn("BotTaskWorktree.ensureTaskWorktree")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
  },
) {
  const { repoPath, targetBranch, worktreePath } = input;
  const present = yield* fs.exists(worktreePath).pipe(Effect.option);
  if (Option.isNone(present)) {
    return { ok: false as const, reason: `Could not inspect ${worktreePath}.` };
  }
  if (present.value) {
    const reason = yield* validateTaskWorktree(git, fs, pathService, repoPath, worktreePath);
    return reason === null ? { ok: true as const } : { ok: false as const, reason };
  }
  yield* fs
    .makeDirectory(pathService.dirname(worktreePath), { recursive: true })
    .pipe(Effect.ignore);
  const created = yield* run(git, repoPath, [
    "worktree",
    "add",
    "--detach",
    worktreePath,
    `refs/heads/${targetBranch}`,
  ]);
  if (!created.ok) {
    return { ok: false as const, reason: `git worktree add failed: ${tail(created.stderr)}` };
  }
  yield* linkNodeModules(git, fs, pathService, repoPath, worktreePath);
  return { ok: true as const };
});

/** Uncommitted files in the main checkout: landing must not overwrite them. */
export const ownerDirtyFiles = Effect.fn("BotTaskWorktree.ownerDirtyFiles")(function* (
  git: Git,
  repoPath: string,
) {
  const status = yield* run(git, repoPath, ["status", "--porcelain=v1", "-uall"]);
  return status.ok ? lines(status.stdout).map((line) => line.slice(3)) : [];
});

// HEAD's reflog is local to the task worktree. The target branch's reflog also contains
// the owner's and other workers' commits, even when the task started from the same base.
const landedWorktreeCommit = Effect.fn("BotTaskWorktree.landedWorktreeCommit")(function* (
  git: Git,
  worktreePath: string,
  targetRef: string,
) {
  const head = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
  if (!head.ok) return null;
  const reflog = yield* run(git, worktreePath, ["reflog", "show", "--format=%H%x09%gs", "HEAD"]);
  if (!reflog.ok) return null;
  const authored = new Set(
    lines(reflog.stdout).flatMap((entry) => {
      const [sha, action] = entry.split("\t", 2);
      return sha &&
        /^(commit(?: \([^)]*\))?|cherry-pick|rebase \((pick|continue|squash|fixup)\)):/.test(
          action ?? "",
        )
        ? [sha]
        : [];
    }),
  );
  if (!authored.has(head.stdout)) return null;
  const landed = yield* run(git, worktreePath, [
    "merge-base",
    "--is-ancestor",
    head.stdout,
    targetRef,
  ]);
  if (!landed.ok) return null;
  const history = yield* run(git, worktreePath, [
    "rev-list",
    "--first-parent",
    `--max-count=${authored.size + 1}`,
    head.stdout,
  ]);
  if (!history.ok) return null;
  const baseHead = lines(history.stdout).find((sha) => !authored.has(sha)) ?? null;
  const diff = yield* run(
    git,
    worktreePath,
    baseHead === null
      ? ["diff-tree", "--root", "--no-commit-id", "--no-renames", "--name-only", "-r", head.stdout]
      : ["diff", "--no-renames", "--name-only", baseHead, head.stdout],
  );
  if (!diff.ok) return null;
  return {
    kind: "committed" as const,
    commitSha: head.stdout,
    baseHead,
    changedFiles: lines(diff.stdout),
    autoCommitted: false,
  };
});

type LandedCommit = {
  readonly kind: "committed";
  readonly commitSha: string;
  readonly baseHead: string | null;
  readonly changedFiles: ReadonlyArray<string>;
  readonly autoCommitted: boolean;
  readonly hookVerified?: boolean;
};

export type LandOutcome =
  | { readonly kind: "nothing"; readonly changedFiles: ReadonlyArray<string> }
  | { readonly kind: "superseded" }
  | LandedCommit
  /** The change does not apply on the latest target, or would overwrite the owner's uncommitted files. */
  | { readonly kind: "conflict"; readonly files: ReadonlyArray<string>; readonly reason: string }
  | { readonly kind: "blocked"; readonly reason: string }
  /** The hook ran in the task worktree. */
  | { readonly kind: "hook_failed"; readonly reason: string; readonly exitCode: number }
  | {
      readonly kind: "check_failed";
      readonly reason: string;
      readonly commit: LandedCommit | null;
    }
  | { readonly kind: "not_ready"; readonly reason: string };

/**
 * One merge-queue turn; the caller holds the repository's merge lock. Commits leftovers, rebases
 * onto the latest target, verifies the commit and runs the configured check, then fast-forwards.
 */
export const landTaskWorktree = Effect.fn("BotTaskWorktree.landTaskWorktree")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
    readonly commitTitle: string;
    readonly verifiedSha?: string | null | undefined;
    readonly verifyLanding: (commitSha: string, baseSha: string) => Effect.Effect<boolean>;
    readonly check?:
      | ((
          cwd: string,
          base: string | null,
        ) => Effect.Effect<{
          readonly ok: boolean;
          readonly exitCode: number | null;
          readonly output: string;
        }>)
      | undefined;
  },
) {
  const { repoPath, targetBranch, worktreePath, check } = input;
  const targetRef = `refs/heads/${targetBranch}`;
  const title = input.commitTitle.replace(/[\r\n]+/g, " ").trim() || "bot: apply task changes";
  const checkFailure = Effect.fn("BotTaskWorktree.checkFailure")(function* (base: string | null) {
    if (check === undefined) return null;
    const result = yield* check(worktreePath, base);
    return result.ok
      ? null
      : `Repository check failed (exit ${result.exitCode}): ${tail(result.output)}`;
  });

  const invalid = yield* validateTaskWorktree(git, fs, pathService, repoPath, worktreePath);
  if (invalid !== null) return { kind: "not_ready", reason: invalid } satisfies LandOutcome;
  const pendingOperation = yield* BotRepoWorkspace.inProgressOperation(git, fs, worktreePath);
  if (pendingOperation !== null) {
    return {
      kind: "not_ready",
      reason: `${worktreePath} ${pendingOperation}.`,
    } satisfies LandOutcome;
  }
  const status = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!status.ok) {
    return {
      kind: "not_ready",
      reason: `git status failed: ${tail(status.stderr)}`,
    } satisfies LandOutcome;
  }
  let autoCommitted = false;
  if (status.stdout !== "") {
    const added = yield* run(git, worktreePath, ["add", "-A"]);
    if (!added.ok)
      return {
        kind: "not_ready",
        reason: `git add failed: ${tail(added.stderr)}`,
      } satisfies LandOutcome;
    const commit = yield* run(git, worktreePath, ["commit", "-m", title], HOOK_TIMEOUT_MS);
    if (!commit.ok) {
      yield* run(git, worktreePath, ["reset", "-q"]);
      return {
        kind: "hook_failed",
        exitCode: commit.exitCode,
        reason: `git commit failed in ${worktreePath} (exit ${commit.exitCode}): ${tail(commit.stderr || commit.stdout)}`,
      } satisfies LandOutcome;
    }
    autoCommitted = true;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const tip = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
    if (!tip.ok) {
      return {
        kind: "not_ready",
        reason: `Branch ${targetBranch} is missing.`,
      } satisfies LandOutcome;
    }
    const ahead = yield* run(git, worktreePath, ["rev-list", "--count", `${tip.stdout}..HEAD`]);
    if (!ahead.ok) {
      return {
        kind: "not_ready",
        reason: `Could not read the task commits in ${worktreePath}.`,
      } satisfies LandOutcome;
    }
    if (ahead.stdout === "0") {
      const landed = yield* landedWorktreeCommit(git, worktreePath, targetRef);
      if (landed === null) return { kind: "nothing", changedFiles: [] } satisfies LandOutcome;
      if (landed.commitSha === input.verifiedSha) {
        return { ...landed, hookVerified: true } satisfies LandOutcome;
      }
      const reason = yield* checkFailure(landed.baseHead);
      return reason === null
        ? landed
        : ({ kind: "check_failed", reason, commit: landed } satisfies LandOutcome);
    }
    const base = yield* run(git, worktreePath, ["merge-base", "HEAD", tip.stdout]);
    if (!base.ok) {
      return {
        kind: "not_ready",
        reason: `Could not verify a common base with ${targetBranch}.`,
      } satisfies LandOutcome;
    }
    if (base.stdout !== tip.stdout) {
      const rebased = yield* run(git, worktreePath, ["rebase", tip.stdout], HOOK_TIMEOUT_MS);
      if (!rebased.ok) {
        const unmerged = yield* run(git, worktreePath, ["diff", "--name-only", "--diff-filter=U"]);
        yield* run(git, worktreePath, ["rebase", "--abort"]);
        const files = lines(unmerged.stdout);
        return {
          kind: "conflict",
          files,
          reason:
            files.length > 0
              ? `Your change conflicts with the latest ${targetBranch} in: ${files.join(", ")}.`
              : `Rebasing onto the latest ${targetBranch} failed: ${tail(rebased.stderr || rebased.stdout)}`,
        } satisfies LandOutcome;
      }
    }
    if (!autoCommitted || ahead.stdout !== "1" || attempt > 0 || base.stdout !== tip.stdout) {
      // Verify the complete staged patch on the exact base being landed.
      const rebasedHead = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
      if (!rebasedHead.ok) {
        return {
          kind: "not_ready",
          reason: `Could not read HEAD in ${worktreePath}.`,
        } satisfies LandOutcome;
      }
      if (rebasedHead.stdout === tip.stdout)
        return { kind: "nothing", changedFiles: [] } satisfies LandOutcome;
      const reset = yield* run(git, worktreePath, ["reset", "--soft", tip.stdout]);
      if (!reset.ok)
        return {
          kind: "not_ready",
          reason: `git reset failed: ${tail(reset.stderr)}`,
        } satisfies LandOutcome;
      const single = ahead.stdout === "1";
      const squash = yield* run(
        git,
        worktreePath,
        single ? ["commit", "-C", rebasedHead.stdout] : ["commit", "-m", title],
        HOOK_TIMEOUT_MS,
      );
      if (!squash.ok) {
        yield* run(git, worktreePath, ["reset", "--soft", rebasedHead.stdout]);
        return {
          kind: "hook_failed",
          exitCode: squash.exitCode,
          reason: `The pre-commit hook failed on the staged change for ${targetBranch}: ${tail(squash.stderr || squash.stdout)}`,
        } satisfies LandOutcome;
      }
    }
    const head = yield* run(git, worktreePath, ["rev-parse", "--verify", "HEAD"]);
    if (!head.ok) {
      return {
        kind: "not_ready",
        reason: `Could not read HEAD in ${worktreePath}.`,
      } satisfies LandOutcome;
    }
    const reason = yield* checkFailure(tip.stdout);
    if (reason !== null)
      return { kind: "check_failed", reason, commit: null } satisfies LandOutcome;
    if (!(yield* input.verifyLanding(head.stdout, tip.stdout)))
      return { kind: "superseded" } satisfies LandOutcome;
    const checkedOut = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "HEAD"]);
    if (!checkedOut.ok || checkedOut.stdout !== targetRef) {
      return {
        kind: "not_ready",
        reason: `${repoPath} must have ${targetBranch} checked out to land this task.`,
      } satisfies LandOutcome;
    }
    const currentTip = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
    if (!currentTip.ok || currentTip.stdout !== tip.stdout) continue;
    const ownerOperation = yield* BotRepoWorkspace.inProgressOperation(git, fs, repoPath);
    if (ownerOperation !== null) {
      return { kind: "not_ready", reason: `${repoPath} ${ownerOperation}.` } satisfies LandOutcome;
    }
    const landed = yield* run(git, repoPath, [
      "merge",
      "--ff-only",
      "--no-overwrite-ignore",
      head.stdout,
    ]);
    if (landed.ok) {
      const changed = yield* run(git, repoPath, [
        "diff",
        "--name-only",
        `${tip.stdout}..${head.stdout}`,
      ]);
      return {
        kind: "committed",
        commitSha: head.stdout,
        baseHead: tip.stdout,
        changedFiles: lines(changed.stdout),
        autoCommitted,
        hookVerified: true,
      } satisfies LandOutcome;
    }
    const tipNow = yield* run(git, repoPath, ["rev-parse", "--verify", targetRef]);
    // The owner committed meanwhile: take the new tip and try again.
    if (tipNow.stdout !== tip.stdout) continue;
    const incoming = yield* run(git, repoPath, [
      "diff",
      "--name-only",
      `${tip.stdout}..${head.stdout}`,
    ]);
    const dirty = new Set(yield* ownerDirtyFiles(git, repoPath));
    const files = lines(incoming.stdout).filter((file) => dirty.has(file));
    const detail = `${targetBranch} in ${repoPath} could not be fast-forwarded: ${tail(landed.stderr)}`;
    const ownerWouldLoseFiles =
      files.length > 0 || /would be overwritten by merge/i.test(landed.stderr);
    if (ownerWouldLoseFiles) {
      return { kind: "blocked", reason: detail } satisfies LandOutcome;
    }
    return { kind: "not_ready", reason: detail } satisfies LandOutcome;
  }
  return {
    kind: "not_ready",
    reason: `${targetBranch} kept moving while landing. The task's commits are still in ${worktreePath}.`,
  } satisfies LandOutcome;
});
