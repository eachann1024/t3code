import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { GitCommandError, trimAsciiWhitespace, type VcsRef } from "@t3tools/contracts";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../../git/remoteRefs.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import {
  checkoutFailureDetail,
  classifyGitFailure,
  gitCommandContext,
  isMissingGitCwdError,
} from "./GitCommandDiagnostics.ts";
import {
  deriveLocalBranchNameFromRemoteRef,
  parseDefaultBranchFromRemoteHeadRef,
  parseTrackingBranchByUpstreamRef,
  refuseOptionLikeRefName,
} from "./GitRefParsing.ts";
import { REPOSITORY_PATHS_CACHE_CAPACITY, type GitRepositoryOps } from "./GitRepository.ts";
import type { GitRemotesOps } from "./GitRemotes.ts";

const REF_SNAPSHOT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const LIST_REFS_REFRESH_FAILURE_COOLDOWN = Duration.seconds(30);

const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;

class GitRefsSnapshotCacheKey extends Data.Class<{
  gitCommonDir: string;
  epoch: number;
}> {}

class GitRefsRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  generation: number;
}> {}

interface GitRefsSnapshot {
  readonly defaultBranch: string | null;
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
  readonly worktreeStamp: string | null;
}

function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  const normalizedQuery = query.toLowerCase();
  return refs.filter((refName) => refName.name.toLowerCase().includes(normalizedQuery));
}

function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

function parseWorktreeBranchPaths(stdout: string): ReadonlyMap<string, string> {
  const worktreePaths = new Map<string, string>();
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && currentBranch !== null && !currentPrunable) {
      worktreePaths.set(currentBranch, currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return worktreePaths;
}

export const makeGitRefsOps = Effect.fnUntraced(function* ({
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
}: Pick<
  GitRepositoryOps,
  | "branchExists"
  | "executeGit"
  | "executeGitWithStableDiagnostics"
  | "executeWorktreeList"
  | "normalizeRepositoryPathsCacheKey"
  | "readCurrentBranch"
  | "repositoryPathsCache"
  | "repositoryPathsRefreshCache"
  | "resolveGitCommonDir"
  | "resolveRepositoryPaths"
  | "retryWhileConfigLocked"
  | "runGitStdout"
  | "withSharedConfigLock"
> &
  Pick<GitRemotesOps, "resolveDefaultBranchName"> & {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
  const readWorktreeBranchPaths = Effect.fn("GitVcsDriver.readWorktreeBranchPaths")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const result = yield* executeWorktreeList(
      "GitVcsDriver.readWorktreeBranchPaths",
      cwd,
      ["--git-dir", gitCommonDir],
      { allowNonZeroExit: true, maxOutputBytes: 16 * 1024 * 1024 },
    );
    if (result.exitCode !== 0) return null;

    const entries = [...parseWorktreeBranchPaths(result.stdout)].map(
      ([branchName, worktreePath]) =>
        [branchName, path.normalize(path.resolve(worktreePath))] as const,
    );
    // Without core.worktree, Git reports a separate git dir as the main checkout.
    const normalizedGitCommonDir = path.normalize(path.resolve(gitCommonDir));
    const existing = yield* Effect.filter(
      entries,
      ([, worktreePath]) =>
        worktreePath === normalizedGitCommonDir
          ? Effect.succeed(false)
          : fileSystem.stat(worktreePath).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 16 },
    );
    return {
      paths: new Map(existing),
      stamp: existing
        .map((entry) => JSON.stringify(entry))
        .sort()
        .join("\n"),
    };
  });

  // Share overlapping reads without retaining occupancy across external Git commands.
  const worktreeBranchPathsCache = yield* Cache.makeWith(readWorktreeBranchPaths, {
    capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
    timeToLive: () => Duration.zero,
  });

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // Exceeding the limit fails the command, so the set is never built from a partial list.
    const { stdout } = yield* executeGit(
      "GitVcsDriver.resolveAvailableBranchName",
      cwd,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    // Reserve case variants too: loose refs can live on case-insensitive filesystems.
    const branches = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
    // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
    const blockedNames = new Set(branches);
    for (const branch of branches) {
      const segments = branch.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        blockedNames.add(segments.slice(0, index).join("/"));
      }
    }
    // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
    const segments = requestedBranch.split("/");
    const blockedByParent = segments.some(
      (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
    );
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      if (!blockedNames.has(candidate.toLowerCase())) return candidate;
    }

    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.renameBranch",
        cwd,
        args: ["branch", "-m", "--", desiredBranch],
      }),
      detail: `Could not find an available branch name for '${desiredBranch}'.`,
    });
  });

  const readBranchPickerRefs = Effect.fn("GitVcsDriver.readBranchPickerRefs")(
    function* (cwd: string) {
      const result = yield* executeGit(
        "GitVcsDriver.readBranchPickerRefs",
        cwd,
        ["show-ref", "--head"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REF_SNAPSHOT_MAX_OUTPUT_BYTES,
        },
      );
      if (result.exitCode !== 0 || result.stdoutTruncated) return null;
      const symbolicHead = yield* executeGit(
        "GitVcsDriver.readBranchPickerRefs",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      // Exit 1 means detached HEAD; other failures require a full status read.
      if (symbolicHead.exitCode !== 0 && symbolicHead.exitCode !== 1) return null;
      // Deepening a shallow clone changes ancestry without moving refs.
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const shallowPath = path.join(gitCommonDir, "shallow");
      const shallow = (yield* fileSystem.exists(shallowPath))
        ? yield* fileSystem.readFileString(shallowPath)
        : "";
      return `${result.stdout}\0${symbolicHead.stdout}\0${shallow}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"] = Effect.fn(
    "GitVcsDriver.readRefSnapshot",
  )(
    function* (cwd, refs) {
      const localRefs = refs ?? (yield* readBranchPickerRefs(cwd));
      if (localRefs === null) return null;
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
        Effect.timeoutOption(5_000),
        Effect.map(Option.getOrNull),
      );
      return worktrees === null ? null : `${localRefs}\0${worktrees.stamp}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    // Read occupancy first so a concurrent worktree addition changes the cached stamp.
    const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir);
    const [refsResult, defaultRefResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git ref snapshot enumeration failed.",
          },
        ),
        executeGit(
          "GitVcsDriver.listRefs.defaultRef",
          fetchCwd,
          [
            ...gitDirArgs,
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            "refs/remotes/origin/HEAD",
          ],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNamesInGitOrder =
      remoteNamesResult.exitCode === 0 ? parseRemoteNamesInGitOrder(remoteNamesResult.stdout) : [];
    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    const originDefaultBranch =
      defaultRefResult.exitCode === 0
        ? parseDefaultBranchFromRemoteHeadRef(defaultRefResult.stdout, "origin")
        : null;
    // Same fallback as resolvePrimaryDefaultBranchName: without an origin, the first remote is primary.
    const [firstRemoteName] = remoteNamesInGitOrder;
    const fallbackRemoteName =
      originDefaultBranch === null &&
      firstRemoteName !== undefined &&
      !remoteNamesInGitOrder.includes("origin")
        ? firstRemoteName
        : null;
    const defaultBranch =
      fallbackRemoteName === null
        ? originDefaultBranch
        : yield* resolveDefaultBranchName(fetchCwd, fallbackRemoteName, gitDirArgs);
    const defaultRemoteName = fallbackRemoteName ?? "origin";
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const line of refsResult.stdout.split("\n")) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktrees?.paths.get(name) ?? null,
            ...(upstreamRef ? { upstreamRef } : {}),
          },
          lastCommit,
        });
        continue;
      }
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault:
          defaultBranch !== null &&
          parsedRemoteRef?.remoteName === defaultRemoteName &&
          parsedRemoteRef.branchName === defaultBranch,
        worktreePath: null,
        ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      defaultBranch,
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: remoteNames.length > 0,
      worktreeStamp: worktrees?.stamp ?? null,
    } satisfies GitRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  const bumpListRefsEpoch = (gitCommonDir: string): number => {
    const nextEpoch = ++listRefsEpochSequence;
    listRefsEpochByCommonDir.delete(gitCommonDir);
    listRefsEpochByCommonDir.set(gitCommonDir, nextEpoch);
    if (listRefsEpochByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsEpochByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsEpochByCommonDir.delete(oldestKey);
      }
    }
    return nextEpoch;
  };
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsGenerationSequence = 0;
  const setListRefsGeneration = (gitCommonDir: string, generation: number): number => {
    listRefsGenerationByCommonDir.delete(gitCommonDir);
    listRefsGenerationByCommonDir.set(gitCommonDir, generation);
    if (listRefsGenerationByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsGenerationByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsGenerationByCommonDir.delete(oldestKey);
      }
    }
    return generation;
  };
  const currentListRefsGeneration = (gitCommonDir: string): number => {
    const current = listRefsGenerationByCommonDir.get(gitCommonDir);
    return current === undefined
      ? setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence)
      : setListRefsGeneration(gitCommonDir, current);
  };
  const bumpListRefsGeneration = (gitCommonDir: string): number =>
    setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence);
  const listRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  // Readers only ask for the current epoch and Cache expires entries lazily, so a superseded
  // snapshot (megabytes in a repository with many remote branches) would stay until evicted.
  const advanceListRefsEpoch = Effect.fn("GitVcsDriver.advanceListRefsEpoch")(function* (
    gitCommonDir: string,
  ) {
    const previous = listRefsEpochByCommonDir.get(gitCommonDir);
    const epoch = bumpListRefsEpoch(gitCommonDir);
    if (previous !== undefined) {
      yield* Cache.invalidate(
        listRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: previous }),
      );
    }
    return epoch;
  });
  const listRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      advanceListRefsEpoch(cacheKey.gitCommonDir).pipe(
        Effect.flatMap((epoch) =>
          Cache.get(
            listRefsSnapshotCache,
            new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
          ),
        ),
      ),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const invalidateListRefsSnapshots = Effect.fn("GitVcsDriver.invalidateListRefsSnapshots")(
    function* (gitCommonDir: string, generation: number) {
      bumpListRefsGeneration(gitCommonDir);
      yield* advanceListRefsEpoch(gitCommonDir);
      yield* Cache.invalidate(
        listRefsRefreshSnapshotCache,
        new GitRefsRefreshCacheKey({ gitCommonDir, generation }),
      );
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      if (refresh || currentEpoch === undefined) {
        const key = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
        const cached = yield* Cache.getOption(listRefsRefreshSnapshotCache, key);
        if (Option.isNone(cached)) {
          const snapshot = yield* Cache.get(listRefsRefreshSnapshotCache, key);
          if (currentListRefsGeneration(gitCommonDir) === generation) return snapshot;
          continue;
        }
        // A joined load may have read occupancy before this refresh was requested.
        const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (currentListRefsGeneration(gitCommonDir) !== generation) continue;
        if (worktrees === null || cached.value.worktreeStamp === worktrees.stamp)
          return cached.value;
        yield* invalidateListRefsSnapshots(gitCommonDir, generation);
        continue;
      }
      const snapshot = yield* Cache.get(
        listRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
      );
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const invalidateListRefsSnapshot = Effect.fn("invalidateListRefsSnapshot")(function* (
    cwd: string,
    gitCommonDir?: string | null,
  ) {
    const repositoryPathsCacheKey = normalizeRepositoryPathsCacheKey(cwd);
    const commonDir =
      gitCommonDir === undefined
        ? (yield* Cache.get(repositoryPathsCache, repositoryPathsCacheKey))?.gitCommonDir
        : gitCommonDir;
    if (commonDir == null) return;
    yield* invalidateListRefsSnapshots(commonDir, currentListRefsGeneration(commonDir));
    yield* Cache.invalidate(repositoryPathsRefreshCache, repositoryPathsCacheKey);
    yield* Cache.invalidate(repositoryPathsCache, repositoryPathsCacheKey);
  });

  // Single-flight only: concurrent ref lists share one read, and none outlives a checkout.
  const listRefsCurrentBranchCache = yield* Cache.makeWith(
    (cwd: string) => readCurrentBranch("GitVcsDriver.listRefs.currentBranch", cwd),
    { capacity: REPOSITORY_PATHS_CACHE_CAPACITY, timeToLive: () => Duration.zero },
  );

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryPaths = yield* resolveRepositoryPaths(input.cwd, input.refresh === true).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (repositoryPaths === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      // Both caches outlive a checkout made outside T3 Code, so this checkout's branch is read
      // on every call and replaces whatever the cached snapshot claims for it.
      const [snapshot, currentBranch] = yield* Effect.all(
        [
          resolveListRefsSnapshot(repositoryPaths.gitCommonDir, input.refresh === true),
          Cache.get(listRefsCurrentBranchCache, normalizeRepositoryPathsCacheKey(input.cwd)).pipe(
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: 2 },
      );
      const { worktreeRoot } = repositoryPaths;
      // The snapshot misses a branch created outside T3 Code until it refreshes. An unborn HEAD
      // names a branch with no ref yet, so the ref must exist before it is listed.
      const currentBranchUnlisted =
        currentBranch !== null && !snapshot.localBranches.some((ref) => ref.name === currentBranch);
      const unlistedCurrentBranch: ReadonlyArray<VcsRef> =
        currentBranchUnlisted &&
        (yield* branchExists(input.cwd, currentBranch).pipe(Effect.orElseSucceed(() => false)))
          ? [
              {
                name: currentBranch,
                current: true,
                isRemote: false,
                isDefault: currentBranch === snapshot.defaultBranch,
                worktreePath: worktreeRoot,
              },
            ]
          : [];
      const listedBranches = snapshot.localBranches.map((ref) => {
        const current = ref.name === currentBranch;
        return {
          ...ref,
          worktreePath:
            worktreeRoot === null
              ? ref.worktreePath
              : current
                ? worktreeRoot
                : ref.worktreePath === worktreeRoot
                  ? null
                  : ref.worktreePath,
          current,
        };
      });
      const localBranches = [...unlistedCurrentBranch, ...listedBranches];
      const combinedBranches = input.includeMatchingRemoteRefs
        ? [...localBranches, ...snapshot.remoteBranches]
        : dedupeRemoteBranchesWithLocalMatches([...localBranches, ...snapshot.remoteBranches]);
      const allBranches = combinedBranches.toSorted((left, right) => {
        const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
        const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
        return leftPriority - rightPriority;
      });
      const branchesForKind =
        input.refKind === "local"
          ? allBranches.filter((ref) => !ref.isRemote)
          : input.refKind === "remote"
            ? allBranches.filter((ref) => ref.isRemote)
            : allBranches;
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(branchesForKind, input.query),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        ...(repositoryPaths.isAtRepositoryRoot === undefined
          ? {}
          : { isAtRepositoryRoot: repositoryPaths.isAtRepositoryRoot }),
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
    yield* executeGit(
      "GitVcsDriver.deleteLocalBranch",
      input.cwd,
      ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch delete failed",
        // Under contention Git deletes the ref but keeps its config section.
        writesSharedConfig: true,
      },
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    // Parallel launches often generate the same name; picking it under the lock that serializes
    // the renames keeps a second launch from choosing a name the first is about to take.
    return yield* withSharedConfigLock(
      input.cwd,
      Effect.gen(function* () {
        const targetBranch = input.exactName
          ? input.newBranch
          : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

        yield* executeGit(
          "GitVcsDriver.renameBranch",
          input.cwd,
          ["branch", "-m", "--", input.oldBranch, targetBranch],
          {
            timeoutMs: 10_000,
            fallbackErrorDetail: "git branch rename failed",
          },
        ).pipe(
          // Git exits non-zero after moving the ref when it cannot rewrite the locked config.
          Effect.catch((error) =>
            Effect.all(
              [branchExists(input.cwd, input.oldBranch), branchExists(input.cwd, targetBranch)],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.orElseSucceed(() => [true, false] as const),
              Effect.flatMap(([oldExists, newExists]) =>
                !oldExists && newExists
                  ? Effect.logWarning(
                      "GitVcsDriver.renameBranch: renamed the branch but could not move its config entries",
                    )
                  : Effect.fail(error),
              ),
            ),
          ),
        );

        return { branch: targetBranch };
      }),
    );
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch =
        remoteExists && !localInputExists
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackingBranch",
              input.cwd,
              // `:short` prefixes a name a tag shares with `heads/`, so names are unambiguous here.
              ["for-each-ref", "--format=%(refname:lstrip=2)\t%(upstream)", "refs/heads"],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(
              Effect.map((result) =>
                result.exitCode === 0
                  ? parseTrackingBranchByUpstreamRef(result.stdout, `refs/remotes/${input.refName}`)
                  : null,
              ),
            )
          : null;

      const localTrackedBranchCandidate =
        remoteExists && !localInputExists && !localTrackingBranch
          ? yield* executeGit("GitVcsDriver.switchRef.remoteNames", input.cwd, ["remote"], {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((result) => {
                const remoteNames = result.exitCode === 0 ? parseRemoteNames(result.stdout) : [];
                return (
                  parseRemoteRefWithRemoteNames(input.refName, remoteNames)?.branchName ??
                  deriveLocalBranchNameFromRemoteRef(input.refName)
                );
              }),
            )
          : null;
      const localTrackedBranchTargetExists =
        localTrackedBranchCandidate !== null
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const newTrackingBranch =
        localTrackedBranchCandidate !== null && !localTrackedBranchTargetExists
          ? localTrackedBranchCandidate
          : null;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : newTrackingBranch
          ? ["checkout", newTrackingBranch]
          : remoteExists && !localTrackingBranch
            ? localTrackedBranchCandidate
              ? [
                  "checkout",
                  "--track",
                  "-b",
                  localTrackedBranchCandidate,
                  `refs/remotes/${input.refName}`,
                ]
              : ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      yield* refuseOptionLikeRefName("GitVcsDriver.switchRef", input.cwd, checkoutArgs.at(-1));

      // Created before the checkout so the shared-config lock is not held while files are written.
      // Not rolled back on failure: Git may already have switched HEAD to it (post-checkout hooks).
      if (newTrackingBranch) {
        const startRef = `refs/remotes/${input.refName}`;
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.createTrackingBranch",
          input.cwd,
          ["branch", "--no-track", "--", newTrackingBranch, startRef],
          { fallbackErrorDetail: "git branch create failed" },
        );
        // An untracked branch of this name would make every later switch to the remote detach.
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.trackRemote",
          input.cwd,
          ["branch", `--set-upstream-to=${startRef}`, "--", newTrackingBranch],
          { writesSharedConfig: true },
        ).pipe(
          retryWhileConfigLocked,
          Effect.tapError(() =>
            executeGit(
              "GitVcsDriver.switchRef.removeUntrackedBranch",
              input.cwd,
              ["update-ref", "-d", `refs/heads/${newTrackingBranch}`, startRef],
              { allowNonZeroExit: true },
            ),
          ),
        );
      }

      // A stale ref must not turn into a path checkout that discards local edits.
      const checkoutResult = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.switchRef.checkout",
        input.cwd,
        [...checkoutArgs, "--"],
        {
          // Killing a checkout midway (large or LFS repos) leaves a half-updated working tree.
          timeoutMs: null,
          allowNonZeroExit: true,
          // Creating a branch writes its upstream; Git also guesses a remote branch for a missing name.
          writesSharedConfig: checkoutArgs[1] === "--track" || (!localInputExists && !remoteExists),
        },
      );
      if (checkoutResult.exitCode !== 0) {
        const reason = classifyGitFailure(checkoutResult.stderr);
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.switchRef.checkout",
            cwd: input.cwd,
            args: [...checkoutArgs, "--"],
          }),
          ...(reason === null ? {} : { reason }),
          detail: checkoutFailureDetail(checkoutResult.stderr),
          ...(checkoutResult.exitCode === null ? {} : { exitCode: checkoutResult.exitCode }),
          stdoutLength: checkoutResult.stdout.length,
          stderrLength: checkoutResult.stderr.length,
        });
      }

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout) || null));

      return { refName };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
    function* (input) {
      yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", "--", input.refName], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch create failed",
        // `branch.autoSetupMerge=always` records HEAD's branch as the upstream.
        writesSharedConfig: true,
      });
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:lstrip=2)",
    ]).pipe(
      Effect.map((stdout) => {
        const branchNames: Array<string> = [];
        for (const line of stdout.split("\n")) {
          const branchName = trimAsciiWhitespace(line);
          if (branchName.length > 0) {
            branchNames.push(branchName);
          }
        }
        return branchNames;
      }),
    );

  return {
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
  };
});

export type GitRefsOps = Effect.Success<ReturnType<typeof makeGitRefsOps>>;
