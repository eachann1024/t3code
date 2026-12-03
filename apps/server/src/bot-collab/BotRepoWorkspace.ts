// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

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
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const WORKER_BRANCH_PREFIX = "bot/";

interface GitRun {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface StatusEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath: string | null;
}

export interface RepoDirtyBaseline {
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly baseHead: string | null;
  readonly dirtyFiles: ReadonlyMap<string, string>;
}

export type CaptureRepoBaselineOutcome =
  | { readonly ok: true; readonly baseline: RepoDirtyBaseline }
  | { readonly ok: false; readonly reason: string };

export function serializeRepoBaseline(baseline: RepoDirtyBaseline): string {
  return JSON.stringify({
    repoPath: baseline.repoPath,
    targetBranch: baseline.targetBranch,
    baseHead: baseline.baseHead,
    dirtyFiles: [...baseline.dirtyFiles.entries()],
  });
}

export function deserializeRepoBaseline(raw: string | null): RepoDirtyBaseline | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.repoPath !== "string" || typeof record.targetBranch !== "string") return null;
    if (record.baseHead !== null && typeof record.baseHead !== "string") return null;
    if (!Array.isArray(record.dirtyFiles)) return null;
    const dirtyFiles = new Map<string, string>();
    for (const entry of record.dirtyFiles) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        typeof entry[1] !== "string"
      ) {
        return null;
      }
      dirtyFiles.set(entry[0], entry[1]);
    }
    return {
      repoPath: record.repoPath,
      targetBranch: record.targetBranch,
      baseHead: record.baseHead,
      dirtyFiles,
    };
  } catch {
    return null;
  }
}

export type FinalizeMainRepoOutcome =
  | { readonly kind: "not_ready"; readonly reason: string }
  | {
      readonly kind: "owner_conflict";
      readonly files: ReadonlyArray<string>;
      readonly reason: string;
    }
  | { readonly kind: "nothing"; readonly changedFiles: ReadonlyArray<string> }
  | {
      readonly kind: "hook_failed";
      readonly exitCode: number;
      readonly output: string;
      readonly reason: string;
    }
  | {
      readonly kind: "committed";
      readonly commitSha: string;
      readonly baseHead: string | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly autoCommitted: boolean;
    };

const run = (git: Git, cwd: string, args: ReadonlyArray<string>, timeoutMs?: number, raw = false) =>
  git
    .execute({
      operation: "BotRepoWorkspace",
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
        stdout: raw ? result.stdout : result.stdout.trim(),
        stderr: result.stderr.trim(),
      })),
      Effect.catch((error) =>
        Effect.succeed<GitRun>({ ok: false, exitCode: -1, stdout: "", stderr: error.message }),
      ),
    );

const tail = (text: string) =>
  text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;

const realPathOrSelf = (fs: FileSystem.FileSystem, pathService: Path.Path, target: string) =>
  fs.realPath(target).pipe(Effect.orElseSucceed(() => pathService.resolve(target)));

/** Parses `git status --porcelain=v1 -z` output, including 2-path rename/copy records. */
function parsePorcelainZ(output: string): Array<StatusEntry> {
  if (output.length === 0) return [];
  const tokens = output.split("\0");
  const entries: Array<StatusEntry> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3);
    const isRenameOrCopy = xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
    let origPath: string | null = null;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      i += 1;
      origPath = tokens[i] || null;
    }
    entries.push({ xy, path, origPath });
  }
  return entries;
}

const readIndexBlobSha = Effect.fn("BotRepoWorkspace.readIndexBlobSha")(function* (
  git: Git,
  repoPath: string,
  relPath: string,
) {
  const result = yield* run(git, repoPath, ["rev-parse", "--verify", "--quiet", `:0:${relPath}`]);
  return result.ok && result.stdout !== "" ? result.stdout : "none";
});

const fingerprintPath = Effect.fn("BotRepoWorkspace.fingerprintPath")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  repoPath: string,
  relPath: string,
  xy: string,
) {
  const indexPart =
    xy[0] !== undefined && xy[0] !== " " && xy[0] !== "?"
      ? `|idx:${yield* readIndexBlobSha(git, repoPath, relPath)}`
      : "";
  const absPath = pathService.join(repoPath, relPath);
  const linkTarget = yield* fs.readLink(absPath).pipe(Effect.option);
  if (Option.isSome(linkTarget)) {
    return `${xy}${indexPart}|link:${linkTarget.value}`;
  }
  const info = yield* fs.stat(absPath).pipe(Effect.option);
  if (Option.isNone(info)) {
    return `${xy}${indexPart}|missing`;
  }
  if (info.value.type !== "File") {
    return `${xy}${indexPart}|type:${info.value.type}`;
  }
  const size = Number(info.value.size);
  if (size > MAX_HASH_BYTES) {
    const mtime = Option.match(info.value.mtime, {
      onNone: () => 0,
      onSome: (date) => date.getTime(),
    });
    return `${xy}${indexPart}|large:${size}:${mtime}`;
  }
  const bytes = yield* fs.readFile(absPath).pipe(Effect.option);
  if (Option.isNone(bytes)) {
    return `${xy}${indexPart}|unreadable`;
  }
  const digest = NodeCrypto.createHash("sha256").update(bytes.value).digest("hex");
  return `${xy}${indexPart}|sha256:${digest}`;
});

const readHeadSha = Effect.fn("BotRepoWorkspace.readHeadSha")(function* (
  git: Git,
  repoPath: string,
) {
  const head = yield* run(git, repoPath, ["rev-parse", "--verify", "HEAD"]);
  return head.ok && head.stdout !== "" ? head.stdout : null;
});

const readPorcelainStatus = Effect.fn("BotRepoWorkspace.readPorcelainStatus")(function* (
  git: Git,
  repoPath: string,
) {
  const result = yield* run(
    git,
    repoPath,
    ["status", "--porcelain=v1", "-z", "-uall"],
    undefined,
    true,
  );
  if (!result.ok) {
    return { ok: false as const, error: tail(result.stderr || "unknown error") };
  }
  return { ok: true as const, entries: parsePorcelainZ(result.stdout) };
});

const inProgressOperation = Effect.fn("BotRepoWorkspace.inProgressOperation")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  repoPath: string,
) {
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    const inProgress = yield* run(git, repoPath, ["rev-parse", "--verify", "--quiet", marker]);
    if (inProgress.ok) return `has an unfinished operation (${marker})`;
  }
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const markerPath = yield* run(git, repoPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker,
    ]);
    if (!markerPath.ok) return `could not inspect git state (${tail(markerPath.stderr)})`;
    const present = yield* fs.exists(markerPath.stdout).pipe(Effect.orElseSucceed(() => true));
    if (present) return "has an unfinished rebase";
  }
  return null;
});

const changedFilesFromBase = Effect.fn("BotRepoWorkspace.changedFilesFromBase")(function* (
  git: Git,
  repoPath: string,
  baseHead: string | null,
  head: string,
) {
  if (baseHead !== null) {
    return yield* changedFilesBetween(git, repoPath, baseHead, head);
  }
  const diff = yield* run(git, repoPath, [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--root",
    head,
  ]);
  return diff.ok && diff.stdout !== "" ? diff.stdout.split("\n") : [];
});

function sanitizeCommitTitle(title: string): string {
  const singleLine = title.replace(/[\r\n]+/g, " ").trim();
  return singleLine.length > 0 ? singleLine : "bot: apply task changes";
}

export function isReadOnlyTaskKind(kind: string | null | undefined): boolean {
  return kind === "investigate" || kind === "review";
}

export const resolveRepository = Effect.fn("BotRepoWorkspace.resolveRepository")(function* (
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
      reason: `${top.stdout} has no branch checked out (detached HEAD); check out the branch workers should work on.`,
    };
  }
  return { ok: true as const, repoPath: top.stdout, targetBranch: branch.stdout };
});

export const repositoryKey = Effect.fn("BotRepoWorkspace.repositoryKey")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  repoPath: string,
) {
  const common = yield* run(git, repoPath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common.ok || common.stdout === "") return null;
  return yield* realPathOrSelf(fs, pathService, common.stdout);
});

export const repoIdentity = (task: {
  readonly repoKey?: string | null | undefined;
  readonly repoPath?: string | null | undefined;
}): string | null => task.repoKey ?? task.repoPath ?? null;

export const isAncestor = Effect.fn("BotRepoWorkspace.isAncestor")(function* (
  git: Git,
  cwd: string,
  ancestor: string,
  descendant: string,
) {
  const result = yield* run(git, cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  return null;
});

export const changedFilesBetween = Effect.fn("BotRepoWorkspace.changedFilesBetween")(function* (
  git: Git,
  cwd: string,
  fromRef: string,
  toRef: string,
) {
  const diff = yield* run(git, cwd, ["diff", "--name-only", `${fromRef}..${toRef}`]);
  return diff.ok && diff.stdout !== "" ? diff.stdout.split("\n") : [];
});

export const captureRepoBaseline = Effect.fn("BotRepoWorkspace.captureRepoBaseline")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  input: { readonly repoPath: string; readonly targetBranch: string },
): Effect.fn.Return<CaptureRepoBaselineOutcome> {
  const status = yield* readPorcelainStatus(git, input.repoPath);
  if (!status.ok) {
    return {
      ok: false,
      reason: `Could not capture dirty-file baseline in ${input.repoPath}: ${status.error}`,
    };
  }
  const baseHead = yield* readHeadSha(git, input.repoPath);
  const dirtyFiles = new Map<string, string>();
  for (const entry of status.entries) {
    const fp = yield* fingerprintPath(git, fs, pathService, input.repoPath, entry.path, entry.xy);
    dirtyFiles.set(entry.path, fp);
    if (entry.origPath !== null && !dirtyFiles.has(entry.origPath)) {
      const origFp = yield* fingerprintPath(
        git,
        fs,
        pathService,
        input.repoPath,
        entry.origPath,
        entry.xy,
      );
      dirtyFiles.set(entry.origPath, origFp);
    }
  }
  return {
    ok: true,
    baseline: {
      repoPath: input.repoPath,
      targetBranch: input.targetBranch,
      baseHead,
      dirtyFiles,
    },
  };
});

export const finalizeMainRepoTask = Effect.fn("BotRepoWorkspace.finalizeMainRepoTask")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  input: {
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly baseline: RepoDirtyBaseline | null;
    readonly verifiedCommitSha?: string | null | undefined;
    readonly commitTitle: string;
  },
): Effect.fn.Return<FinalizeMainRepoOutcome> {
  const { repoPath, targetBranch, baseline, commitTitle } = input;
  const branch = yield* run(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.stdout === "") {
    return {
      kind: "not_ready",
      reason: `${repoPath} is in detached HEAD state; expected branch ${targetBranch}.`,
    };
  }
  if (branch.stdout !== targetBranch) {
    return {
      kind: "not_ready",
      reason: `${repoPath} is on branch ${branch.stdout} instead of ${targetBranch}.`,
    };
  }
  const inProgress = yield* inProgressOperation(git, fs, repoPath);
  if (inProgress !== null) {
    return { kind: "not_ready", reason: `${repoPath} ${inProgress}.` };
  }

  const currentHead = yield* readHeadSha(git, repoPath);
  const status = yield* readPorcelainStatus(git, repoPath);
  if (!status.ok) {
    return {
      kind: "not_ready",
      reason: `Could not read git status in ${repoPath}: ${status.error}`,
    };
  }

  if (baseline === null) {
    if (status.entries.length > 0) {
      const files = [
        ...new Set(
          status.entries.flatMap((entry) =>
            entry.origPath !== null ? [entry.path, entry.origPath] : [entry.path],
          ),
        ),
      ];
      return {
        kind: "owner_conflict",
        files,
        reason: `Workspace dirty-file baseline is missing; refusing to auto-commit uncommitted file(s) without knowing which belong to the owner: ${files.slice(0, 10).join(", ")}.`,
      };
    }
    return { kind: "nothing", changedFiles: [] };
  }

  const currentByPath = new Map<string, string>();
  for (const entry of status.entries) {
    currentByPath.set(entry.path, entry.xy);
    if (entry.origPath !== null && !currentByPath.has(entry.origPath)) {
      currentByPath.set(entry.origPath, entry.xy);
    }
  }

  // A shared branch may move independently of this task. Attribute only an exact recorded SHA.
  const verifiedSha = input.verifiedCommitSha ?? null;
  const verified =
    verifiedSha !== null &&
    verifiedSha !== baseline.baseHead &&
    (yield* isAncestor(git, repoPath, verifiedSha, `refs/heads/${targetBranch}`)) === true;
  const verifiedBase = verified
    ? yield* run(git, repoPath, ["rev-parse", "--verify", `${verifiedSha}^`])
    : null;
  const committedFiles = verified
    ? yield* changedFilesFromBase(
        git,
        repoPath,
        verifiedBase?.ok ? verifiedBase.stdout : null,
        verifiedSha,
      )
    : [];

  // A clean path may be the owner's own commit. Compare its working contents to the baseline.
  const branchChanges =
    currentHead !== null && currentHead !== baseline.baseHead
      ? new Set(yield* changedFilesFromBase(git, repoPath, baseline.baseHead, currentHead))
      : new Set<string>();
  const conflictFiles = new Set(committedFiles.filter((file) => baseline.dirtyFiles.has(file)));
  for (const [relPath, expectedFp] of baseline.dirtyFiles) {
    const currentXy = currentByPath.get(relPath);
    if (currentXy === undefined && branchChanges.has(relPath)) continue;
    const currentFp = yield* fingerprintPath(
      git,
      fs,
      pathService,
      repoPath,
      relPath,
      currentXy ?? "  ",
    );
    const contents = (fp: string) => fp.slice(2).replace(/^\|idx:[^|]+/, "");
    if (
      currentXy === undefined
        ? contents(currentFp) !== contents(expectedFp)
        : currentFp !== expectedFp
    ) {
      conflictFiles.add(relPath);
    }
  }
  if (conflictFiles.size > 0) {
    const files = [...conflictFiles];
    return {
      kind: "owner_conflict",
      files,
      reason: `Protected owner dirty file(s) were modified or committed: ${files.slice(0, 10).join(", ")}.`,
    };
  }

  const workerPathsSet = new Set<string>();
  for (const entry of status.entries) {
    if (!baseline.dirtyFiles.has(entry.path)) {
      workerPathsSet.add(entry.path);
    }
    if (entry.origPath !== null && !baseline.dirtyFiles.has(entry.origPath)) {
      workerPathsSet.add(entry.origPath);
    }
  }
  const workerPaths = [...workerPathsSet];

  if (workerPaths.length === 0) {
    return verified
      ? {
          kind: "committed",
          commitSha: verifiedSha,
          baseHead: verifiedBase?.ok ? verifiedBase.stdout : null,
          changedFiles: committedFiles,
          autoCommitted: false,
        }
      : { kind: "nothing", changedFiles: [] };
  }

  // 2A/3A: path-scoped add + commit ensures pre-staged owner files are never swept into the commit.
  const added = yield* run(git, repoPath, ["add", "-A", "--", ...workerPaths]);
  if (!added.ok) {
    return {
      kind: "not_ready",
      reason: `Could not stage worker changes: ${tail(added.stderr || added.stdout)}`,
    };
  }
  const safeTitle = sanitizeCommitTitle(commitTitle);
  const commit = yield* run(
    git,
    repoPath,
    ["commit", "-m", safeTitle, "--", ...workerPaths],
    HOOK_TIMEOUT_MS,
  );
  if (!commit.ok) {
    yield* run(git, repoPath, ["reset", "--", ...workerPaths]);
    const combined = [commit.stderr, commit.stdout].filter(Boolean).join("\n");
    const output = tail(combined || "git commit failed");
    return {
      kind: "hook_failed",
      exitCode: commit.exitCode,
      output,
      reason: `git commit failed (exit ${commit.exitCode}): ${output}`,
    };
  }

  const made = /^\[[^\n]*\s([0-9a-f]{7,64})\]/m.exec(commit.stdout)?.[1];
  const resolved = made ? yield* run(git, repoPath, ["rev-parse", "--verify", made]) : null;
  const newHead = resolved?.ok ? resolved.stdout : null;
  if (newHead === null) {
    return { kind: "not_ready", reason: `Could not verify the worker commit in ${repoPath}.` };
  }
  const parent = yield* run(git, repoPath, ["rev-parse", "--verify", `${newHead}^`]);
  const baseHead = parent.ok ? parent.stdout : currentHead;
  const allChangedFiles = yield* changedFilesFromBase(git, repoPath, baseHead, newHead);
  return {
    kind: "committed",
    commitSha: newHead,
    baseHead,
    changedFiles: allChangedFiles,
    autoCommitted: true,
  };
});

export const rollbackWorkerChanges = Effect.fn("BotRepoWorkspace.rollbackWorkerChanges")(function* (
  git: Git,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  input: { readonly repoPath: string; readonly baseline: RepoDirtyBaseline },
) {
  const { repoPath, baseline } = input;
  const status = yield* readPorcelainStatus(git, repoPath);
  if (!status.ok) {
    return {
      ok: false,
      reverted: [] as Array<string>,
      skippedOwnerFiles: [] as Array<string>,
      failed: [`git status failed: ${status.error}`],
    };
  }

  const currentHead = yield* readHeadSha(git, repoPath);
  const headMoved =
    baseline.baseHead !== null && currentHead !== null && currentHead !== baseline.baseHead;

  const reverted: Array<string> = [];
  const skippedOwnerFiles: Array<string> = [];
  const failed: Array<string> = [];
  const untrackedPaths: Array<string> = [];
  const trackedPaths: Array<string> = [];
  const addedIndexPaths: Array<string> = [];

  for (const entry of status.entries) {
    const ownerTouched =
      baseline.dirtyFiles.has(entry.path) ||
      (entry.origPath !== null && baseline.dirtyFiles.has(entry.origPath));
    if (ownerTouched) {
      skippedOwnerFiles.push(entry.path);
      continue;
    }
    if (entry.xy === "??") {
      untrackedPaths.push(entry.path);
      continue;
    }
    trackedPaths.push(entry.path);
    if (entry.xy[0] === "A") {
      addedIndexPaths.push(entry.path);
    }
    if (entry.origPath !== null) {
      trackedPaths.push(entry.origPath);
    }
  }

  for (const relPath of untrackedPaths) {
    const removed = yield* removePathBypassAsar(pathService.join(repoPath, relPath));
    if (removed.ok) {
      reverted.push(relPath);
    } else {
      failed.push(relPath);
    }
  }

  if (trackedPaths.length > 0) {
    const restored = yield* run(git, repoPath, [
      "restore",
      "--staged",
      "--worktree",
      "--",
      ...trackedPaths,
    ]);
    let trackedOk = restored.ok;
    if (!trackedOk) {
      const reset = yield* run(git, repoPath, ["reset", "--", ...trackedPaths]);
      const checkout = yield* run(git, repoPath, ["checkout", "--", ...trackedPaths]);
      trackedOk = reset.ok && checkout.ok;
    }
    const failedAdded = new Set<string>();
    for (const relPath of addedIndexPaths) {
      const absPath = pathService.join(repoPath, relPath);
      const exists = yield* fs.exists(absPath).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const removed = yield* removePathBypassAsar(absPath);
        if (!removed.ok) {
          failedAdded.add(relPath);
          failed.push(relPath);
        }
      }
    }
    for (const relPath of trackedPaths) {
      if (trackedOk && !failedAdded.has(relPath)) {
        if (!reverted.includes(relPath)) reverted.push(relPath);
      } else if (!failed.includes(relPath)) {
        failed.push(relPath);
      }
    }
  }

  if (headMoved) {
    failed.push(`HEAD moved from ${baseline.baseHead} to ${currentHead}`);
  }

  return { ok: failed.length === 0, reverted, skippedOwnerFiles, failed };
});

function formatErrorCause(error: unknown): string {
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

const removePathBypassAsar = Effect.fn("BotRepoWorkspace.removePathBypassAsar")(function* (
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

const resolveTargetBranch = Effect.fn("BotRepoWorkspace.resolveTargetBranch")(function* (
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

const localWorkKeepReason = Effect.fn("BotRepoWorkspace.localWorkKeepReason")(function* (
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
  return yield* inProgressOperation(git, fs, checkoutPath);
});

const worktreeKeepReason = Effect.fn("BotRepoWorkspace.worktreeKeepReason")(function* (
  git: Git,
  input: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly worktreePath: string;
    readonly targetBranch: string | null;
  },
) {
  const { fs, pathService } = input;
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

const repositoryKeepReason = Effect.fn("BotRepoWorkspace.repositoryKeepReason")(function* (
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

const scanScratchFolder = Effect.fn("BotRepoWorkspace.scanScratchFolder")(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  root: string,
) {
  const checkouts: Array<ScratchCheckout> = [];
  const kept: Array<{ readonly path: string; readonly reason: string }> = [];
  const gitMarkerKind = Effect.fn("BotRepoWorkspace.gitMarkerKind")(function* (dir: string) {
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

export const reclaimScratchFolder = Effect.fn("BotRepoWorkspace.reclaimScratchFolder")(function* (
  git: Git,
  input: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly scratchPath: string;
    readonly relatedRepoPaths: ReadonlyArray<string>;
    readonly removalStarted?: ReadonlyArray<string>;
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

  const inspect = Effect.fn("BotRepoWorkspace.inspectScratch")(function* () {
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
    if (worktree.branch !== null) {
      yield* run(git, worktree.mainCheckout, ["branch", "-d", worktree.branch]);
    }
  }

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
