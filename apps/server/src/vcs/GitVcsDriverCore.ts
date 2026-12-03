import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { makeGitRepositoryOps } from "./core/GitRepository.ts";
import { makeGitRemotesOps } from "./core/GitRemotes.ts";
import { makeGitRefsOps } from "./core/GitRefs.ts";
import { makeGitUpstreamOps } from "./core/GitUpstream.ts";
import { makeGitBranchBaseOps } from "./core/GitBranchBase.ts";
import { makeGitReviewOps } from "./core/GitReview.ts";
import { makeGitStatusOps } from "./core/GitStatus.ts";
import { makeGitCommitOps } from "./core/GitCommit.ts";
import { makeGitPushOps } from "./core/GitPush.ts";
import { makeGitWorktreeOps } from "./core/GitWorktree.ts";

export { isNonRepositoryGitStderr } from "./core/GitCommandDiagnostics.ts";
export { parseGitCheckoutProgressLine } from "./core/GitOutput.ts";
export { splitNullSeparatedGitStdoutPaths } from "./core/GitRefParsing.ts";
export { windowsLongPathConfigEnv } from "./core/GitRepository.ts";
export { PATCH_RENDER_PREFIX_ARGS } from "./core/GitReview.ts";

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stateDir, worktreesDir, worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  // Keyed by worktree path: a refresh writes beside the index, so removal stops it first.
  const indexRefreshes = yield* FiberMap.make<string>();
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;

  const statusFetchProcesses = yield* Semaphore.make(4);

  const {
    pushHooks,
    withSharedConfigLock,
    execute,
    checkoutCache,
    executeGit,
    executeGitWithStableDiagnostics,
    runGit,
    runGitStdout,
    executeWorktreeList,
    runGitStdoutWithOptions,
    branchExists,
    privateObjectDirectoryEnv,
    readGitCommonDir,
    readWorktreeRoot,
    readCurrentBranch,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    normalizeRepositoryPathsCacheKey,
    resolveRepositoryPaths,
    resolveGitCommonDir,
    sha256Hex,
    readEmptyTreeHash,
    readConfigValue,
    retryWhileConfigLocked,
    writeConfigValue,
    initRepo,
  } = yield* makeGitRepositoryOps({
    commandSpawner,
    digest,
    fileSystem,
    hostPlatform,
    path,
    stateDir,
    worktreeCheckoutCacheDir,
    backgroundGitWork: GitVcsDriver.BackgroundGitWork,
    pushHooksUnapprovedError: GitVcsDriver.PushHooksUnapprovedError,
    repositoryHooks: GitVcsDriver.RepositoryHooks,
  });

  const {
    readCurrentUpstreamRef,
    resolveCurrentUpstream,
    defaultBranchCache,
    primaryRemoteExistsCache,
    invalidateStatusStaticCaches,
    resolveDefaultBranchName,
    remoteBranchExists,
    remoteExists,
    listRemoteNames,
    resolvePublishBranchName,
    hasAnyRemote,
    findPrimaryRemoteName,
    resolvePrimaryDefaultBranchName,
    resolvePrimaryRemoteName,
    resolveConfiguredPushRemoteName,
    resolvePushRemoteName,
    remoteRefContainsHead,
    pushesOnlyToFetchUrl,
    ensureRemote,
    createBranchAt,
    createBranch,
    resolveBranchBase,
    resolveBranchName,
    fetchRefIntoBranch,
    resolveCommit,
    fetchRefCommit,
    refreshCheckedOutBranch,
    fetchRemote,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit,
    fetchRemoteBranch,
    fetchRemoteTrackingBranch,
    setBranchUpstream,
  } = yield* makeGitRemotesOps({
    branchExists,
    executeGit,
    executeGitWithStableDiagnostics,
    normalizeRepositoryPathsCacheKey,
    readGitCommonDir,
    resolveRepositoryPaths,
    retryWhileConfigLocked,
    runGit,
    runGitStdout,
    withSharedConfigLock,
  });

  const {
    readBranchPickerRefs,
    readRefSnapshot,
    currentListRefsGeneration,
    bumpListRefsGeneration,
    invalidateListRefsSnapshot,
    listRefs,
    deleteLocalBranch,
    renameBranch,
    switchRef,
    createRef,
    listLocalBranchNames,
  } = yield* makeGitRefsOps({
    branchExists,
    executeGit,
    executeGitWithStableDiagnostics,
    executeWorktreeList,
    fileSystem,
    normalizeRepositoryPathsCacheKey,
    path,
    readCurrentBranch,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    resolveDefaultBranchName,
    resolveGitCommonDir,
    resolveRepositoryPaths,
    retryWhileConfigLocked,
    runGitStdout,
    withSharedConfigLock,
  });

  const { refreshStatusUpstreamIfStale, refreshStatusUpstream, pullCurrentBranch } =
    yield* makeGitUpstreamOps({
      automaticFetchInterval,
      bumpListRefsGeneration,
      executeGit,
      executeGitWithStableDiagnostics,
      fileSystem,
      path,
      privateObjectDirectoryEnv,
      readConfigValue,
      readCurrentBranch,
      readCurrentUpstreamRef,
      resolveGitCommonDir,
      runGitStdout,
      serviceScope,
      statusFetchProcesses,
      awaitStatusFetch: GitVcsDriver.AwaitStatusFetch,
    });

  const {
    resolveComparisonBaseRef,
    findBaseBranchForNoUpstream,
    resolveBaseBranchForNoUpstream,
    computeAheadCountAgainstBase,
    readBranchBase,
  } = yield* makeGitBranchBaseOps({
    branchExists,
    executeGit,
    fileSystem,
    findPrimaryRemoteName,
    normalizeRepositoryPathsCacheKey,
    path,
    readConfigValue,
    remoteBranchExists,
    resolveDefaultBranchName,
    resolveRepositoryPaths,
    sha256Hex,
  });

  const {
    readBranchChangeTotals,
    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,
  } = makeGitReviewOps({
    branchExists,
    digest,
    executeGit,
    fileSystem,
    isServerInternalPath,
    path,
    random,
    readCurrentBranch,
    readEmptyTreeHash,
    resolveBaseBranchForNoUpstream,
    resolveComparisonBaseRef,
    resolveRepositoryPaths,
    runGitStdout,
    runGitStdoutWithOptions,
  });

  const {
    readStatusDetailsRemote,
    readStatusPoll,
    statusDetailsLocal,
    statusDetails,
    statusDetailsRemote,
    status,
  } = makeGitStatusOps({
    computeAheadCountAgainstBase,
    currentListRefsGeneration,
    defaultBranchCache,
    executeGit,
    executeGitWithStableDiagnostics,
    fileSystem,
    findBaseBranchForNoUpstream,
    hasAnyRemote,
    listRemoteNames,
    normalizeRepositoryPathsCacheKey,
    path,
    primaryRemoteExistsCache,
    readBranchChangeTotals,
    readConfigValue,
    readCurrentUpstreamRef,
    readEmptyTreeHash,
    refreshStatusUpstream,
    refreshStatusUpstreamIfStale,
    repositoryPathsCache,
    resolveCurrentUpstream,
    resolveDefaultBranchName,
    resolvePrimaryDefaultBranchName,
    resolveRepositoryPaths,
    runGitStdout,
    sha256Hex,
  });

  const { prepareCommitContext, commit, readRangeContext } = makeGitCommitOps({
    executeGit,
    fileSystem,
    path,
    privateObjectDirectoryEnv,
    readEmptyTreeHash,
    runGit,
    runGitStdout,
    runGitStdoutWithOptions,
    gitNothingToCommitError: GitVcsDriver.GitNothingToCommitError,
  });

  const { resolvePushTarget, pushCurrentBranch } = makeGitPushOps({
    executeGitWithStableDiagnostics,
    fetchRemoteTrackingBranch,
    pushesOnlyToFetchUrl,
    readBranchBase,
    readConfigValue,
    readCurrentUpstreamRef,
    readStatusDetailsRemote,
    refreshStatusUpstream,
    remoteRefContainsHead,
    resolveBaseBranchForNoUpstream,
    resolveConfiguredPushRemoteName,
    resolveCurrentUpstream,
    resolvePublishBranchName,
    resolvePushRemoteName,
    writeConfigValue,
  });

  const { createWorktree, removeWorktree, pruneWorktrees, listWorktreePaths } = makeGitWorktreeOps({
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
  });

  const withListRefsInvalidation = <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.ensuring(
        Effect.all([
          invalidateListRefsSnapshot(cwd).pipe(Effect.ignore),
          invalidateStatusStaticCaches(cwd).pipe(Effect.ignore),
        ]),
      ),
    );
  const invalidateWorktreeCreationCaches = Effect.fn(
    "GitVcsDriverCore.invalidateWorktreeCreationCaches",
  )(function* (cwd: string) {
    let gitCommonDir = yield* readGitCommonDir(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    if (gitCommonDir === null) {
      gitCommonDir = yield* Cache.getOption(
        repositoryPathsCache,
        normalizeRepositoryPathsCacheKey(cwd),
      ).pipe(
        Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
        Effect.orElseSucceed(() => null),
      );
    }
    yield* Effect.all([
      invalidateListRefsSnapshot(cwd, gitCommonDir).pipe(Effect.ignore),
      invalidateStatusStaticCaches(cwd, gitCommonDir).pipe(Effect.ignore),
    ]);
  });
  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    initRepo(input).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const cacheKey = normalizeRepositoryPathsCacheKey(input.cwd);
          yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
          yield* Cache.invalidate(repositoryPathsCache, cacheKey);
          yield* invalidateListRefsSnapshot(input.cwd).pipe(Effect.ignore);
        }),
      ),
    );

  // Forwarders retain the underlying Git operation spans.
  return GitVcsDriver.GitVcsDriver.of({
    execute,
    status,
    readCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* readCurrentBranch("GitVcsDriver.readCurrentBranch", cwd);
    }),
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll,
    readStatusRefreshRefs: readBranchPickerRefs,
    readRefSnapshot,
    prepareCommitContext,
    commit: Effect.fnUntraced(function* (cwd, subject, body, options) {
      return yield* withListRefsInvalidation(cwd, commit(cwd, subject, body, options));
    }),
    pushHooks,
    resolvePushTarget,
    pushCurrentBranch: Effect.fnUntraced(function* (cwd, fallbackBranch, options) {
      return yield* withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options));
    }),
    pullCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* withListRefsInvalidation(cwd, pullCurrentBranch(cwd));
    }),
    readRangeContext,
    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      return yield* createWorktree(input, options).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)),
      );
    }),
    clearWorktreeCheckoutCache: checkoutCache?.clear ?? Effect.void,
    fetchRefIntoBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRefIntoBranch(input));
    }),
    fetchRefCommit,
    resolveCommit,
    refreshCheckedOutBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, refreshCheckedOutBranch(input));
    }),
    ensureRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, ensureRemote(input));
    }),
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    fetchRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        fetchRemote(input).pipe(
          Effect.flatMap((fetched) =>
            fetched
              ? Effect.void
              : fetchRemote({ cwd: input.cwd, remoteName: input.remoteName }).pipe(Effect.asVoid),
          ),
        ),
      );
    }),
    remoteExists,
    remoteBranchExists,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchWorktreeBaseCommit(input));
    }),
    fetchRemoteBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteBranch(input));
    }),
    fetchRemoteTrackingBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input));
    }),
    setBranchUpstream: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, setBranchUpstream(input));
    }),
    createBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createBranch(input));
    }),
    writeConfigValue,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, pruneWorktrees(input));
    }),
    deleteLocalBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, deleteLocalBranch(input));
    }),
    renameBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, renameBranch(input));
    }),
    createRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createRef(input));
    }),
    switchRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, switchRef(input));
    }),
    initRepo: initRepoWithListRefsInvalidation,
    invalidateRefs: Effect.fn("GitVcsDriver.invalidateRefs")(function* (cwd) {
      // First, so a cached "not a repository" cannot end the ref invalidation early.
      const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
      yield* Cache.invalidate(repositoryPathsCache, cacheKey);
      return yield* withListRefsInvalidation(cwd, Effect.void);
    }),
    listLocalBranchNames,
    listWorktreePaths,
  });
});
