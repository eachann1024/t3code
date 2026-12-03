import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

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
  if (yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => false))) {
    const inside = yield* run(git, worktreePath, ["rev-parse", "--is-inside-work-tree"]);
    return inside.ok
      ? { ok: true as const }
      : {
          ok: false as const,
          reason: `${worktreePath} exists but is not a git worktree; remove it and retry.`,
        };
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

export type LandOutcome =
  | { readonly kind: "nothing"; readonly changedFiles: ReadonlyArray<string> }
  | {
      readonly kind: "committed";
      readonly commitSha: string;
      readonly baseHead: string | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly autoCommitted: boolean;
    }
  /** The change does not apply on the latest target, or would overwrite the owner's uncommitted files. */
  | { readonly kind: "conflict"; readonly files: ReadonlyArray<string>; readonly reason: string }
  | { readonly kind: "hook_failed"; readonly reason: string }
  | { readonly kind: "not_ready"; readonly reason: string };

/**
 * One merge-queue turn; the caller holds the repository's merge lock. Commits leftovers, rebases
 * onto the latest target, re-runs the pre-commit hook when the base moved, then fast-forwards.
 */
export const landTaskWorktree = Effect.fn("BotTaskWorktree.landTaskWorktree")(function* (
  git: Git,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly worktreePath: string;
    readonly commitTitle: string;
  },
) {
  const { repoPath, targetBranch, worktreePath } = input;
  const targetRef = `refs/heads/${targetBranch}`;
  const title = input.commitTitle.replace(/[\r\n]+/g, " ").trim() || "bot: apply task changes";

  const status = yield* run(git, worktreePath, ["status", "--porcelain"]);
  if (!status.ok) {
    return {
      kind: "not_ready",
      reason: `git status failed: ${tail(status.stderr)}`,
    } satisfies LandOutcome;
  }
  let autoCommitted = false;
  if (status.stdout !== "") {
    yield* run(git, worktreePath, ["add", "-A"]);
    const commit = yield* run(git, worktreePath, ["commit", "-m", title], HOOK_TIMEOUT_MS);
    if (!commit.ok) {
      yield* run(git, worktreePath, ["reset", "-q"]);
      return {
        kind: "hook_failed",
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
    if (ahead.ok && ahead.stdout === "0") {
      return { kind: "nothing", changedFiles: [] } satisfies LandOutcome;
    }
    const base = yield* run(git, worktreePath, ["merge-base", "HEAD", tip.stdout]);
    if (!base.ok || base.stdout !== tip.stdout) {
      const original = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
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
      // The hook passed on the old base; check the whole change again on the new one.
      const rebasedHead = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
      yield* run(git, worktreePath, ["reset", "--soft", tip.stdout]);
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
          reason: `The pre-commit hook failed on your change rebased onto the latest ${targetBranch} (your commits before the rebase: ${original.stdout.slice(0, 12)}): ${tail(squash.stderr || squash.stdout)}`,
        } satisfies LandOutcome;
      }
    }
    const head = yield* run(git, worktreePath, ["rev-parse", "HEAD"]);
    const checkedOut = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const landed =
      checkedOut.ok && checkedOut.stdout === targetBranch
        ? yield* run(git, repoPath, ["merge", "--ff-only", "--no-overwrite-ignore", head.stdout])
        : yield* run(git, repoPath, ["update-ref", targetRef, head.stdout, tip.stdout]);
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
    return {
      kind: "conflict",
      files,
      reason: `${targetBranch} in ${repoPath} could not be fast-forwarded${files.length > 0 ? `: the owner has uncommitted edits in files your change also touches (${files.join(", ")})` : ""}. ${tail(landed.stderr)}`,
    } satisfies LandOutcome;
  }
  return {
    kind: "not_ready",
    reason: `${targetBranch} kept moving while landing; call bot_worker_done again.`,
  } satisfies LandOutcome;
});
