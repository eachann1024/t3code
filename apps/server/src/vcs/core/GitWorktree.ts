// @effect-diagnostics nodeBuiltinImport:off - the index swap holds Git's lock, so it runs synchronously
import * as NodeFS from "node:fs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { GitCommandError, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "../removeEmptyDirectory.ts";
import { removeLinkedWorktree, WORKTREE_REMOVE_TIMEOUT_MS } from "../worktreeRemoval.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ServerConfig from "../../config.ts";
import { gitCommandContext, isMissingWorktreeStderr } from "./GitCommandDiagnostics.ts";
import { parseGitCheckoutProgressLine } from "./GitOutput.ts";
import { refuseOptionLikeRefName, splitNullSeparatedPaths } from "./GitRefParsing.ts";
import { branchBaseConfigKey } from "./GitBranchBase.ts";
import type { ExecuteGitOptions, GitRepositoryOps } from "./GitRepository.ts";
import type { GitRemotesOps } from "./GitRemotes.ts";
import type { GitRefsOps } from "./GitRefs.ts";

const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));

export const makeGitWorktreeOps = ({
  checkoutCache,
  createBranchAt,
  deleteLocalBranch,
  digest,
  execute,
  executeGit,
  executeGitWithStableDiagnostics,
  executeWorktreeList,
  fileSystem,
  indexRefreshes,
  path,
  random,
  readConfigValue,
  readGitCommonDir,
  readWorktreeRoot,
  resolveBranchBase,
  runGit,
  runGitStdout,
  worktreesDir,
  writeConfigValue,
}: Pick<
  GitRepositoryOps,
  | "checkoutCache"
  | "execute"
  | "executeGit"
  | "executeGitWithStableDiagnostics"
  | "executeWorktreeList"
  | "readConfigValue"
  | "readGitCommonDir"
  | "readWorktreeRoot"
  | "runGit"
  | "runGitStdout"
  | "writeConfigValue"
> &
  Pick<GitRemotesOps, "createBranchAt" | "resolveBranchBase"> &
  Pick<GitRefsOps, "deleteLocalBranch"> & {
    readonly digest: Digest.Digest["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly indexRefreshes: FiberMap.FiberMap<string>;
    readonly path: Path.Path;
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly worktreesDir: ServerConfig.ServerConfig["Service"]["worktreesDir"];
  }) => {
  // A new worktree has no files yet, so t3.json and its pattern file come from the ref itself.
  const readWorktreeSparsePatterns = Effect.fn("readWorktreeSparsePatterns")(function* (
    cwd: string,
    refName: string,
  ) {
    // `git show` does not read a lone - as the previous checkout either.
    const ref = refName === "-" ? "@{-1}" : refName;
    const projectFile = yield* executeGit(
      "GitVcsDriver.createWorktree.readProjectFile",
      cwd,
      ["show", `${ref}:${T3_PROJECT_FILE_NAME}`],
      { allowNonZeroExit: true },
    );
    if (projectFile.exitCode !== 0) return null;
    const file = parseT3ProjectFile(projectFile.stdout);
    if (file === null) {
      yield* Effect.logWarning("t3.json is invalid; checking out the full worktree", { cwd, ref });
      return null;
    }
    if (file.worktreeSparsePatternsPath === undefined) return null;
    // Git reads <ref>:./path from the working directory, so keep the path repository-relative.
    const patternsPath = file.worktreeSparsePatternsPath.replace(/^(?:\.\/)+/, "");
    const patterns = patternsPath.split("/").includes("..")
      ? null
      : yield* executeGit(
          "GitVcsDriver.createWorktree.readSparsePatterns",
          cwd,
          ["cat-file", "blob", `${ref}:${patternsPath}`],
          { allowNonZeroExit: true },
        );
    if (patterns === null || patterns.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd,
        detail: `t3.json names the sparse-checkout pattern file "${file.worktreeSparsePatternsPath}", which is not a file in ${refName}.`,
      });
    }
    return patterns.stdout;
  });

  // A checkout stamps most files in the second it writes the index, and Git re-reads every file
  // stamped in the index's own second or later ("racily clean") on each status, diff and add.
  // T3's own git calls never rewrite a worktree's index, so refresh it once.
  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
    beforeReturning: boolean,
  ) {
    const indexPath = path.resolve(
      worktreePath,
      (yield* runGitStdout("GitVcsDriver.createWorktree.indexPath", worktreePath, [
        "rev-parse",
        "--git-path",
        "index",
      ])).trim(),
    );
    const indexSecond = fileSystem.stat(indexPath).pipe(
      Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    // Older Git (such as 2.30) skips the write when racy entries merely check out clean.
    // A refresh re-reads every checked-out file, so allow five minutes outside shared permits.
    const refresh = (env?: NodeJS.ProcessEnv) =>
      runGit(
        "GitVcsDriver.createWorktree.refreshIndex",
        worktreePath,
        ["update-index", "-q", "--refresh", "--force-write-index"],
        { timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS, env },
      );
    const checkoutSecond = yield* indexSecond;
    yield* refresh();
    const refreshedSecond = yield* indexSecond;
    if (
      Option.isNone(checkoutSecond) ||
      Option.isNone(refreshedSecond) ||
      refreshedSecond.value > checkoutSecond.value
    ) {
      return;
    }
    // The refresh finished within the checkout's second, so its index is just as racy. Wait that
    // second out (file timestamps can trail the clock by a kernel tick) and refresh again. Two
    // seconds or more means this clock does not match the file timestamps, as on a share stamped
    // by another machine, so it cannot say when that second ends.
    const checkoutTime = checkoutSecond.value;
    const delay = (checkoutTime + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
    if (delay >= 2_000) return;
    if (delay <= 0) return yield* refresh();
    if (beforeReturning) {
      yield* Effect.sleep(Duration.millis(delay));
      return yield* refresh();
    }
    // Waiting here would hold up the thread's agent, and refreshing in place later would hold the
    // index lock while its setup script and agent run Git. So refresh a copy in the background and
    // take the lock only to swap it in, unless Git holds it or the index changed since the copy.
    const copyPath = `${indexPath}.t3-refresh`;
    const lockPath = `${indexPath}.lock`;
    const stamp = () => {
      const info = NodeFS.statSync(indexPath);
      return `${info.size}:${info.ino}:${info.mtimeMs}`;
    };
    const swapFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.swapRefreshedIndex",
        command: "swap refreshed index",
        cwd: worktreePath,
        detail: "Failed to swap the refreshed worktree index.",
        cause,
      });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(delay));
      const copied = yield* Effect.try({ try: stamp, catch: swapFailed });
      yield* fileSystem.copyFile(indexPath, copyPath);
      // Keep the checkout's timestamp so this refresh still re-reads the files stamped in it.
      yield* fileSystem.utimes(copyPath, checkoutTime, checkoutTime);
      yield* refresh({ GIT_INDEX_FILE: copyPath });
      // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
      // link fails when the lock exists; once it is ours, release it on any failure.
      yield* Effect.try({
        try: () => {
          NodeFS.linkSync(copyPath, lockPath);
          try {
            if (stamp() === copied) NodeFS.renameSync(lockPath, indexPath);
            else NodeFS.rmSync(lockPath);
          } catch (cause) {
            NodeFS.rmSync(lockPath, { force: true });
            throw cause;
          }
        },
        catch: swapFailed,
      });
    }).pipe(
      Effect.ensuring(fileSystem.remove(copyPath).pipe(Effect.ignore)),
      Effect.ignore({ log: "Debug" }),
      FiberMap.run(indexRefreshes, path.resolve(worktreePath)),
    );
  });

  // Git writes the lock reason during registration, before checkout or user hooks can run.
  const releaseWorktreeRegistration = Effect.fn("releaseWorktreeRegistration")(function* (
    cwd: string,
    reason: string,
    remove: boolean,
  ) {
    const commonDir = yield* readGitCommonDir(cwd);
    if (commonDir === null) return;
    const registrations = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem.readDirectory(registrations).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    for (const entry of entries) {
      const adminDir = path.join(registrations, entry);
      const locked = yield* fileSystem
        .readFileString(path.join(adminDir, "locked"))
        .pipe(Effect.orElseSucceed(() => ""));
      if (locked.replace(/\r?\n$/, "") !== reason) continue;
      // gitdir can be relative to the registration with worktree.useRelativePaths enabled.
      const gitdir = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
      const registered = path.dirname(path.resolve(adminDir, gitdir.replace(/\r?\n$/, "")));
      yield* runGit("GitVcsDriver.createWorktree.unlock", cwd, [
        "worktree",
        "unlock",
        "--",
        registered,
      ]);
      if (remove) yield* removeWorktree({ cwd, path: registered, force: true });
    }
  });

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input, options) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
    // Git reports the prefix from its physical cwd, so aliases and 8.3 names need no comparison.
    const prefix = yield* executeGit(
      "GitVcsDriver.createWorktree.checkRoot",
      input.cwd,
      ["rev-parse", "--show-prefix"],
      { timeoutMs: 5_000 },
    );
    // A tracked subfolder is a monorepo package; an untracked one only sits inside the repository.
    if (
      prefix.stdout.trim() !== "" &&
      (yield* executeGit(
        "GitVcsDriver.createWorktree.checkTracked",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD:./"],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      )).exitCode !== 0
    ) {
      const repositoryRoot = yield* readWorktreeRoot(input.cwd);
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: `Cannot create a worktree from "${input.cwd}" because it is not tracked by the Git repository at "${repositoryRoot ?? "an ancestor folder"}" that contains it. Add the repository root as a project to create a worktree of that repository, or run git init in the project folder to give it its own repository.`,
      });
    }
    const targetBranch = input.newRefName ?? input.refName;
    // Resolve sub/.. before taking the basename.
    const repoName = path.basename(path.resolve(input.cwd));
    let worktreePath = input.path;
    if (worktreePath == null) {
      const parentDir = resolveWorktreesDirectory(
        options?.worktreesDirectory ?? "",
        worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parentDir === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.`,
        });
      }
      const identity = `${yield* readGitCommonDir(input.cwd)}\0${targetBranch}`;
      const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
      // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
      let prefix = "";
      for (const character of targetBranch.replace(/\//g, "-")) {
        if (Buffer.byteLength(prefix + character) > 23) break;
        prefix += character;
      }
      const basePath = path.join(parentDir, repoName, `${prefix}-${Hex.encode(hash).slice(0, 16)}`);
      // The name is stable per branch, so a folder left by an earlier worktree must not block it.
      worktreePath = basePath;
      for (
        let suffix = 2;
        yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
        suffix++
      ) {
        worktreePath = `${basePath}-${suffix}`;
      }
    }
    // Later steps run git inside the worktree, so resolve a relative path the way worktree add does.
    worktreePath = path.resolve(input.cwd, worktreePath);
    // Read before the branch exists, so a missing pattern file leaves nothing behind.
    const sparsePatterns = yield* readWorktreeSparsePatterns(input.cwd, input.refName);
    const newRefName = input.newRefName;
    // Older Git still creates worktrees normally, but cannot prove ownership for cancellation.
    const addHelp = newRefName
      ? yield* executeGit(
          "GitVcsDriver.createWorktree.capabilities",
          input.cwd,
          ["worktree", "add", "-h"],
          { allowNonZeroExit: true },
        )
      : null;
    const lockReason =
      addHelp && `${addHelp.stdout}\n${addHelp.stderr}`.includes("--reason")
        ? `t3-create-${yield* random.uuidV4()}`
        : undefined;

    if (newRefName) {
      // Kept apart from the checkout so the shared-config lock only covers the tracking write.
      yield* createBranchAt(
        "GitVcsDriver.createWorktree.createBranch",
        { cwd: input.cwd, branch: newRefName, startPoint: input.refName },
        "git branch failed",
      );
    }
    const checkoutRef = newRefName ?? input.refName;
    const progress = options?.progress;
    const onCheckoutProgress = progress?.onCheckoutProgress;
    const checkoutProgressOptions: ExecuteGitOptions = onCheckoutProgress
      ? {
          // Git only prints checkout progress when stderr is a tty or the
          // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
          env: { GIT_PROGRESS_DELAY: "0" },
          progress: {
            onStderrLine: (line) => {
              const parsed = parseGitCheckoutProgressLine(line);
              return parsed ? onCheckoutProgress(parsed) : Effect.void;
            },
          },
        }
      : {};

    // Both reads leave the repository alone, so they share one round trip before the checkout.
    const [configuredCheckoutWorkers, base] = yield* Effect.all(
      [
        readConfigValue(input.cwd, "checkout.workers"),
        input.newRefName && input.baseRefName
          ? resolveBranchBase(input.cwd, input.baseRefName)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const checkoutWorkers = configuredCheckoutWorkers ?? "0";
    // The cache clones a full checkout, so a sparse worktree uses Git's own checkout.
    const fastCheckout =
      checkoutCache !== undefined && options?.fastCheckout === true && sparsePatterns === null;
    const cacheGeneration = fastCheckout ? yield* checkoutCache.currentGeneration : 0;
    const stockCheckout = executeGitWithStableDiagnostics(
      "GitVcsDriver.createWorktree",
      input.cwd,
      [
        "-c",
        `checkout.workers=${checkoutWorkers}`,
        "worktree",
        "add",
        ...(sparsePatterns === null ? [] : ["--no-checkout"]),
        ...(lockReason ? ["--lock", "--reason", lockReason] : []),
        "--",
        worktreePath,
        checkoutRef,
      ],
      {
        fallbackErrorDetail: "git worktree add failed",
        // Large checkouts and post-checkout hooks can legitimately run for many
        // minutes; a fixed deadline kills them and leaves an orphaned worktree.
        timeoutMs: null,
        // Hooks and filter drivers may print without bound; only progress lines are read.
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        ...(sparsePatterns === null ? checkoutProgressOptions : {}),
      },
    );
    const sparseCheckout =
      sparsePatterns === null
        ? Effect.void
        : Effect.gen(function* () {
            // The first sparse-checkout in a repository enables extensions.worktreeConfig.
            yield* runGit(
              "GitVcsDriver.createWorktree.sparseCheckout",
              worktreePath,
              ["sparse-checkout", "set", "--no-cone", "--stdin"],
              { stdin: sparsePatterns, writesSharedConfig: true },
            );
            yield* executeGitWithStableDiagnostics(
              "GitVcsDriver.createWorktree.checkout",
              worktreePath,
              ["-c", `checkout.workers=${checkoutWorkers}`, "checkout"],
              {
                fallbackErrorDetail: "git checkout failed",
                timeoutMs: null,
                appendTruncationMarker: true,
                keepLineCallbacksAfterTruncation: true,
                ...checkoutProgressOptions,
              },
            );
          }).pipe(
            // A worktree without its files is no use. removeWorktree refuses a locked worktree,
            // so one that carries the lock reason is unlocked first.
            Effect.onError(() =>
              (lockReason
                ? releaseWorktreeRegistration(input.cwd, lockReason, true)
                : removeWorktree({ cwd: input.cwd, path: worktreePath, force: true })
              ).pipe(Effect.ignore),
            ),
          );
    // Set inside the claim's uninterruptible region: a pending cancel still surfaces as it ends.
    let claimed = false;
    const onWorktreeClaimed = progress?.onWorktreeClaimed;
    yield* (
      fastCheckout
        ? checkoutCache
            .create({
              cwd: input.cwd,
              worktreePath,
              refName: checkoutRef,
              checkoutWorkers,
              lockReason,
            })
            .pipe(Effect.flatMap((cloned) => (cloned ? Effect.void : stockCheckout)))
        : stockCheckout
    ).pipe(
      Effect.andThen(sparseCheckout),
      Effect.andThen(
        fastCheckout ? checkoutCache.schedule(worktreePath, cacheGeneration) : Effect.void,
      ),
      Effect.andThen(
        onWorktreeClaimed
          ? Effect.uninterruptible(
              onWorktreeClaimed(worktreePath).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    claimed = true;
                  }),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.onError((cause) =>
        newRefName && !claimed
          ? // A failed hook keeps its worktree, as Git does; only a cancel abandons it.
            (Cause.hasInterrupts(cause)
              ? lockReason
                ? releaseWorktreeRegistration(input.cwd, lockReason, true)
                : Effect.void
              : Effect.void
            ).pipe(
              Effect.andThen(
                deleteLocalBranch({ cwd: input.cwd, refName: newRefName, force: true }),
              ),
              Effect.catch((cause) =>
                Effect.logWarning("could not clean up a failed worktree or its branch", { cause }),
              ),
            )
          : Effect.void,
      ),
      Effect.onExit(() =>
        lockReason
          ? releaseWorktreeRegistration(input.cwd, lockReason, false).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("could not unlock a created worktree", { cause }),
              ),
            )
          : Effect.void,
      ),
    );

    // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
    // Ask HEAD, because sparse patterns can leave .gitmodules out of the working tree.
    const hasSubmodules = yield* runGit(
      "GitVcsDriver.createWorktree.findSubmodules",
      worktreePath,
      ["cat-file", "-e", "HEAD:.gitmodules"],
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const submoduleMode = !hasSubmodules
      ? { value: "none" as const, source: "environment" as const }
      : resolveProjectFileBackedSetting(
          "worktreeSubmodules",
          options?.submodules ?? null,
          options?.submodules != null
            ? null
            : // Read HEAD for the same reason: sparse patterns can leave t3.json out too.
              yield* executeGit(
                "GitVcsDriver.createWorktree.readProjectFile",
                worktreePath,
                ["show", `HEAD:${T3_PROJECT_FILE_NAME}`],
                { allowNonZeroExit: true },
              ).pipe(
                Effect.flatMap((result) => {
                  if (result.exitCode !== 0) return Effect.succeed(null);
                  const file = parseT3ProjectFile(result.stdout);
                  return file === null
                    ? Effect.logWarning("t3.json is invalid; initializing submodules recursively", {
                        worktreePath,
                      }).pipe(Effect.as(null))
                    : Effect.succeed(file);
                }),
                Effect.orElseSucceed(() => null),
              ),
        );
    if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
      yield* progress.onSubmodulesDisabled({
        source: submoduleMode.source === "t3.json" ? "t3.json" : "settings",
      });
    }
    if (submoduleMode.value !== "none") {
      if (progress?.onSubmodulesStarted) {
        yield* progress.onSubmodulesStarted();
      }
      const onSubmoduleLine = progress?.onSubmoduleLine;
      const updateSubmodules = (paths: readonly string[]) =>
        runGit(
          "GitVcsDriver.createWorktree.updateSubmodules",
          worktreePath,
          [
            "submodule",
            "update",
            "--init",
            ...(submoduleMode.value === "recursive" ? ["--recursive"] : []),
            // Git reports transfer progress to a pipe only when forced.
            ...(onSubmoduleLine ? ["--progress"] : []),
            // A clone left by a failed update already has HEAD at the gitlink, so Git would skip it.
            ...(paths.length > 0 ? ["--force", "--", ...paths] : []),
          ],
          {
            // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
            timeoutMs: null,
            ...(onSubmoduleLine
              ? {
                  env: { LANGUAGE: "C" },
                  progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                  // Progress for many submodules can pass the output cap; truncate instead of failing.
                  appendTruncationMarker: true,
                  keepLineCallbacksAfterTruncation: true,
                }
              : {}),
          },
        );
      // One failed clone stops Git before it checks out any submodule, leaving the cloned ones
      // as empty working trees that read as modified; check those out on their own.
      const checkOutClonedSubmodules = Effect.gen(function* () {
        // Records are "submodule.<name>.path\n<path>".
        const submodulePaths = splitNullSeparatedPaths(
          yield* runGitStdout("GitVcsDriver.createWorktree.listSubmodules", worktreePath, [
            "config",
            "-z",
            // HEAD, not the working tree: sparse patterns can leave .gitmodules out.
            "--blob",
            "HEAD:.gitmodules",
            "--get-regexp",
            "^submodule\\..*\\.path$",
          ]),
          false,
        ).flatMap((record) => {
          const newline = record.indexOf("\n");
          return newline === -1 ? [] : [record.slice(newline + 1)];
        });
        const clonedPaths = yield* Effect.filter(submodulePaths, (submodulePath) =>
          fileSystem
            .exists(path.join(worktreePath, submodulePath, ".git"))
            .pipe(Effect.orElseSucceed(() => false)),
        );
        if (clonedPaths.length > 0) {
          yield* updateSubmodules(clonedPaths);
        }
      });
      // Registering submodule URLs writes the shared config; the clones that follow do not.
      yield* runGit(
        "GitVcsDriver.createWorktree.initSubmodules",
        worktreePath,
        ["submodule", "init"],
        { writesSharedConfig: true },
      ).pipe(
        Effect.andThen(updateSubmodules([])),
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.logWarning("worktree submodule checkout failed; submodules may be incomplete", {
              worktreePath,
              cause,
            }).pipe(
              Effect.andThen(
                checkOutClonedSubmodules.pipe(
                  Effect.catch((retryCause) =>
                    Effect.logWarning("could not check out the submodules that did clone", {
                      worktreePath,
                      cause: retryCause,
                    }),
                  ),
                ),
              ),
              Effect.andThen(
                progress?.onSubmodulesFinished
                  ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                  : Effect.void,
              ),
            ),
          onSuccess: () =>
            progress?.onSubmodulesFinished
              ? progress.onSubmodulesFinished({ ok: true, detail: null })
              : Effect.void,
        }),
      );
    }

    // Before the worktree is returned: a refresh holds index.lock, so running it in the
    // background would race the setup script's and the agent's own git commands.
    yield* refreshNewWorktreeIndex(
      worktreePath,
      options?.refreshIndexBeforeReturning === true,
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "worktree index refresh failed; Git keeps re-reading its files until the index is rewritten",
          { worktreePath, cause },
        ),
      ),
    );

    if (newRefName && base) {
      yield* Effect.gen(function* () {
        yield* writeConfigValue({
          cwd: input.cwd,
          key: branchBaseConfigKey(newRefName),
          value: base.branchName,
        });
        if (base.baseRef.startsWith("refs/remotes/")) {
          // The base key names a branch on the host; this one keeps the remote it came from.
          yield* writeConfigValue({
            cwd: input.cwd,
            key: `branch.${newRefName}.t3-merge-base-ref`,
            value: base.baseRef,
          });
        }
      }).pipe(
        Effect.catchTags({
          GitCommandError: () =>
            Effect.logWarning("worktree base-ref configuration failed; using base-branch fallback"),
        }),
      );
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  });

  /**
   * Unlinks links under `target` without following them and removes the
   * directories that leaves empty. Returns false when anything else remains.
   */
  // Recursive filesystem traversal can visit many entries; removeWorktree owns the operation span.
  const removeLeftoverLinks = Effect.fnUntraced(function* (
    target: string,
  ): Effect.fn.Return<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> {
    if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
      yield* fileSystem.remove(target);
      return true;
    }
    if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
    let empty = true;
    for (const name of yield* fileSystem.readDirectory(target)) {
      if (!(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
    }
    // Only an empty directory goes, so files written since the listing stay.
    return empty && (yield* removeEmptyDirectory(target));
  });

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git also matches a worktree by its short name, which can name a different
    // folder than this path. Resolving it once keeps Git, the folder deletion
    // in removeLinkedWorktree, and the leftover cleanup below on one directory.
    const target = path.resolve(input.cwd, input.path);
    yield* FiberMap.remove(indexRefreshes, target);
    const result = yield* removeLinkedWorktree({
      operation: "GitVcsDriver.removeWorktree",
      cwd: input.cwd,
      worktreePath: target,
      force: input.force === true,
      execute,
      run: (args, cwd) =>
        executeGitWithStableDiagnostics("GitVcsDriver.removeWorktree", cwd, args, {
          timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
          allowNonZeroExit: true,
        }).pipe(Effect.map((result) => ({ ...result, args }))),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (result.exitCode === 0) {
      // Git for Windows reports success without removing NTFS junctions or their parent directories.
      // Log leftover cleanup failures: Git already unregistered the worktree, so removal cannot be retried.
      if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
        const removed = yield* removeLeftoverLinks(target).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitVcsDriver.removeWorktree: failed to delete leftover links", {
              path: target,
              error,
            }).pipe(Effect.as(true)),
          ),
        );
        if (!removed) {
          yield* Effect.logWarning(
            "GitVcsDriver.removeWorktree: kept files written after git removed the worktree",
            { path: target },
          );
        }
      }
      return;
    }
    // Threads share paths and outside Git can remove worktrees; already-gone removals are no-ops.
    const alreadyGone =
      isMissingWorktreeStderr(result.stderr) &&
      !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)));
    if (alreadyGone) {
      yield* pruneWorktrees({ cwd: input.cwd });
      return;
    }
    yield* Effect.logWarning(
      `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
    );
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.removeWorktree",
        cwd: input.cwd,
        args: result.args,
      }),
      detail: "git worktree remove failed",
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    yield* executeGit("GitVcsDriver.pruneWorktrees", input.cwd, ["worktree", "prune"], {
      timeoutMs: 15_000,
      fallbackErrorDetail: "git worktree prune failed",
    });
  });

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = (cwd) =>
    executeWorktreeList("GitVcsDriver.listWorktreePaths", cwd, []).pipe(
      // A `prunable` record's directory is gone; another checkout may now sit there.
      Effect.map(({ stdout }) =>
        stdout.split("\0\0").flatMap((record) => {
          const fields = record.split("\0");
          const worktree = fields.find((field) => field.startsWith("worktree "));
          return worktree === undefined || fields.some((field) => field.startsWith("prunable"))
            ? []
            : [path.resolve(cwd, worktree.slice("worktree ".length))];
        }),
      ),
    );

  return { createWorktree, removeWorktree, pruneWorktrees, listWorktreePaths };
};
