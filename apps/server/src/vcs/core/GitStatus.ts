import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { GitCommandError, trimAsciiWhitespace } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import {
  gitCommandContext,
  isMissingGitCwdError,
  isNonRepositoryGitStderr,
  isUnbornHeadStderr,
} from "./GitCommandDiagnostics.ts";
import { REVIEW_METADATA_MAX_OUTPUT_BYTES } from "./GitOutput.ts";
import { branchNameFromHeadRef, parseDefaultBranchFromRemoteHeadRef } from "./GitRefParsing.ts";
import {
  branchBaseConfigKey,
  DEFAULT_BASE_BRANCH_CANDIDATES,
  legacyBranchBaseConfigKey,
  type GitBranchBaseOps,
} from "./GitBranchBase.ts";
import { parseReviewNumstat, type GitReviewOps } from "./GitReview.ts";
import type { GitRepositoryOps } from "./GitRepository.ts";
import type { GitRemotesOps } from "./GitRemotes.ts";
import type { GitRefsOps } from "./GitRefs.ts";
import type { GitUpstreamOps } from "./GitUpstream.ts";

const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  hasPrimaryRemote: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

// Space-separated fields precede the path in each porcelain v2 record type. The path itself
// may contain spaces, so it is everything after them.
const PORCELAIN_V2_FIELDS_BEFORE_PATH: Record<string, number> = {
  "1": 8,
  "2": 9,
  u: 10,
  "?": 1,
  "!": 1,
};

function parsePorcelainPath(record: string): string | null {
  const fieldsBeforePath = PORCELAIN_V2_FIELDS_BEFORE_PATH[record[0] ?? ""];
  if (fieldsBeforePath === undefined) return null;
  const filePath = record.split(" ").slice(fieldsBeforePath).join(" ");
  return filePath.length > 0 ? filePath : null;
}

const UNTRACKED_FILES_SHOWN_CONFIG_VALUES = new Set(["normal", "all", "true", "yes", "on", "1"]);
function untrackedFilesHiddenByConfig(value: string | null): boolean {
  return value !== null && !UNTRACKED_FILES_SHOWN_CONFIG_VALUES.has(value.toLowerCase());
}

export const makeGitStatusOps = ({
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
}: Pick<
  GitRepositoryOps,
  | "executeGit"
  | "executeGitWithStableDiagnostics"
  | "normalizeRepositoryPathsCacheKey"
  | "readConfigValue"
  | "readEmptyTreeHash"
  | "repositoryPathsCache"
  | "resolveRepositoryPaths"
  | "runGitStdout"
  | "sha256Hex"
> &
  Pick<
    GitRemotesOps,
    | "defaultBranchCache"
    | "hasAnyRemote"
    | "listRemoteNames"
    | "primaryRemoteExistsCache"
    | "readCurrentUpstreamRef"
    | "resolveCurrentUpstream"
    | "resolveDefaultBranchName"
    | "resolvePrimaryDefaultBranchName"
  > &
  Pick<GitRefsOps, "currentListRefsGeneration"> &
  Pick<GitUpstreamOps, "refreshStatusUpstream" | "refreshStatusUpstreamIfStale"> &
  Pick<GitBranchBaseOps, "computeAheadCountAgainstBase" | "findBaseBranchForNoUpstream"> &
  Pick<GitReviewOps, "readBranchChangeTotals"> & {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) => {
  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (
    cwd: string,
    refreshUpstream: boolean,
    includeAheadOfDefault = true,
  ) {
    const branchResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    let branch: string | null;
    let headRef: string;
    if (branchResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args: ["rev-parse", "--symbolic-full-name", "HEAD"],
          }),
          detail: "Git branch lookup failed.",
          exitCode: branchResult.exitCode,
          stdoutLength: branchResult.stdout.length,
          stderrLength: branchResult.stderr.length,
        });
      }

      const branchValue = yield* runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
      );
      branch = branchNameFromHeadRef(branchValue);
      // An unborn branch has no ref, so for-each-ref below cannot report its upstream.
      headRef = "";
    } else {
      branch = branchNameFromHeadRef(branchResult.stdout);
      headRef = trimAsciiWhitespace(branchResult.stdout);
    }
    let upstreamRemoteName: string | undefined;
    if (refreshUpstream) {
      // A detached HEAD prints `HEAD`, which has no upstream to refresh.
      yield* refreshStatusUpstreamIfStale(cwd, headRef.startsWith("refs/") ? headRef : "").pipe(
        Effect.map((remoteName) => {
          upstreamRemoteName = remoteName;
        }),
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
        }),
        Effect.ignoreCause({ log: true }),
      );
    }
    // `%(upstream:remotename)` is empty exactly when `@{upstream}` does not resolve.
    const currentUpstreamRef =
      upstreamRemoteName === "" ? null : yield* readCurrentUpstreamRef(cwd);
    let upstreamRef = currentUpstreamRef;
    // Trimming a remote that starts with Unicode whitespace can leave a leading slash.
    if (currentUpstreamRef?.startsWith("/")) {
      upstreamRef = (yield* resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ?? null;
    }
    let aheadCount = 0;
    let behindCount = 0;

    if (upstreamRef) {
      const divergence = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
        { allowNonZeroExit: true },
      );
      if (divergence.exitCode === 0) {
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        aheadCount = Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0;
        behindCount = Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0;
      }
    } else if (branch) {
      aheadCount = yield* computeAheadCountAgainstBase(cwd, branch).pipe(
        Effect.orElseSucceed(() => 0),
      );
    }

    const hasPrimaryRemote = yield* hasAnyRemote(cwd);
    const defaultBranch = hasPrimaryRemote ? yield* resolvePrimaryDefaultBranchName(cwd) : null;
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch && includeAheadOfDefault
        ? upstreamRef === null
          ? aheadCount
          : yield* computeAheadCountAgainstBase(cwd, branch).pipe(Effect.orElseSucceed(() => 0))
        : 0;

    return {
      isRepo: true,
      hasPrimaryRemote,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const encodeStatusInputs = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const readStatusInputs = Effect.fn("GitVcsDriver.readStatusInputs")(
    function* (cwd: string, branch: string | null) {
      const operation = "GitVcsDriver.readStatusInputs";
      const env = yield* HostProcess.Environment;
      if (env.GIT_REPLACE_REF_BASE || env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) return null;
      const [layout, config, remoteNames] = yield* Effect.all(
        [
          executeGit(operation, cwd, [
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
            "--show-toplevel",
            "--git-path",
            "shallow",
            "--git-path",
            "info/grafts",
            ...(branch === null ? ["HEAD"] : []),
          ]),
          executeGit(operation, cwd, ["config", "--list", "-z"]),
          listRemoteNames(cwd),
        ],
        { concurrency: "unbounded" },
      );
      const oid = /^(?:[\da-f]{40}|[\da-f]{64})$/;
      const fields = layout.stdout.replace(/\n$/, "").split("\n");
      const [gitDir, commonDir, root, shallowPath, graftsPath, detachedOid] = fields;
      if (
        gitDir === undefined ||
        commonDir === undefined ||
        root === undefined ||
        shallowPath === undefined ||
        graftsPath === undefined ||
        layout.stdoutTruncated ||
        fields.length !== (branch === null ? 6 : 5) ||
        !fields.slice(0, 5).every(path.isAbsolute) ||
        (branch === null && !oid.test(detachedOid ?? "")) ||
        config.stdoutTruncated ||
        config.stdout.includes("\ufffd")
      )
        return null;
      const gitCommonDir = yield* fileSystem
        .realPath(commonDir)
        .pipe(Effect.orElseSucceed(() => path.normalize(commonDir)));
      const refsGeneration = currentListRefsGeneration(gitCommonDir);

      const branchPrefix = `branch.${branch}.`;
      const isCurrentBranchKey = (key: string) =>
        branch !== null && key.slice(0, key.lastIndexOf(".") + 1) === branchPrefix;
      const configRows = config.stdout.split("\0").map((row) => {
        const separator = row.indexOf("\n");
        return separator < 0
          ? ([row, ""] as const)
          : ([row.slice(0, separator), row.slice(separator + 1)] as const);
      });
      const branchConfig = new Map(configRows.filter(([key]) => isCurrentBranchKey(key)));
      const configValue = (key: string) => trimAsciiWhitespace(branchConfig.get(key) ?? "");
      const configuredBaseRef = configValue(`${branchPrefix}t3-merge-base-ref`);
      const configuredBase =
        configValue(branchBaseConfigKey(branch ?? "")) ||
        configValue(legacyBranchBaseConfigKey(branch ?? ""));
      const explicitBase = configuredBaseRef || configuredBase || null;
      const isBranchRef = (ref: string) =>
        /^refs\/(?:heads|remotes)\/[^\s*?[\\\ufffd]+$/u.test(ref);
      // A same-named local branch changes the label for an explicitly recorded remote base.
      const explicitBaseAlias = configuredBaseRef?.startsWith("refs/remotes/")
        ? configuredBaseRef.replace(/^refs\/remotes\//, "refs/heads/")
        : null;
      const headRef = branch === null ? null : `refs/heads/${branch}`;
      const primaryRemote = remoteNames.includes("origin") ? "origin" : (remoteNames[0] ?? null);
      const primaryHead = primaryRemote === null ? null : `refs/remotes/${primaryRemote}/HEAD`;
      const upstreamRemote = branchConfig.get(`${branchPrefix}remote`);
      const mergeRef = branchConfig.get(`${branchPrefix}merge`);
      const expectedUpstream =
        upstreamRemote === "."
          ? mergeRef
          : upstreamRemote && mergeRef?.startsWith("refs/heads/")
            ? `refs/remotes/${upstreamRemote}/${mergeRef.slice("refs/heads/".length)}`
            : undefined;
      const candidates = DEFAULT_BASE_BRANCH_CANDIDATES.flatMap((name) => [
        `refs/heads/${name}`,
        ...(primaryRemote === null ? [] : [`refs/remotes/${primaryRemote}/${name}`]),
      ]);
      const refsRequested = new Set(
        [
          headRef,
          primaryHead,
          "refs/remotes/origin/HEAD",
          expectedUpstream,
          explicitBase,
          explicitBaseAlias,
          ...candidates,
        ].filter((ref): ref is string => ref != null && isBranchRef(ref)),
      );
      if (headRef !== null && !refsRequested.has(headRef)) return null;
      if (primaryHead !== null && !refsRequested.has(primaryHead)) return null;

      const readGraphFile = (file: string) =>
        fileSystem
          .readFileString(file)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      const [refs, shallow, grafts] = yield* Effect.all(
        [
          executeGit(
            operation,
            cwd,
            [
              "for-each-ref",
              "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(upstream:track,nobracket)",
              "--",
              ...refsRequested,
              "refs/replace",
            ],
            { env: { LC_ALL: "C" }, maxOutputBytes: 64 * 1024 },
          ),
          readGraphFile(shallowPath),
          readGraphFile(graftsPath),
        ],
        { concurrency: "unbounded" },
      );
      if (refs.stdoutTruncated || refs.stderr.length > 0 || refs.stdout.includes("\ufffd"))
        return null;
      const byName = new Map(
        refs.stdout.split("\n").flatMap((row) => {
          const [name, commit, symref, upstream, tracking] = row.split("\0");
          return name &&
            commit &&
            symref !== undefined &&
            upstream !== undefined &&
            tracking !== undefined
            ? [[name, { commit, symref, upstream, tracking }] as const]
            : [];
        }),
      );
      if ([...byName.keys()].some((name) => name.startsWith("refs/replace/"))) return null;
      const exactOids = new Map<string, string | null>();
      const readRefOid = Effect.fnUntraced(function* (ref: string) {
        const listed = byName.get(ref);
        if (listed) return listed.commit;
        const previous = exactOids.get(ref);
        if (previous !== undefined) return previous;
        // Ref filters compare names literally. A loose ref can resolve under another
        // spelling on a case-insensitive filesystem.
        const result = yield* executeGit(operation, cwd, ["show-ref", "--verify", "--hash", ref], {
          allowNonZeroExit: true,
        });
        const output = trimAsciiWhitespace(result.stdout);
        const commit = result.exitCode === 0 && oid.test(output) ? output : null;
        exactOids.set(ref, commit);
        return commit;
      });

      const head = headRef === null ? undefined : byName.get(headRef);
      const headOid = detachedOid ?? head?.commit ?? null;
      if (head?.symref || (headRef && !head && (yield* readRefOid(headRef)))) return null;

      const readDefault = Effect.fnUntraced(function* (remote: string) {
        const row = byName.get(`refs/remotes/${remote}/HEAD`);
        return row
          ? parseDefaultBranchFromRemoteHeadRef(row.symref, remote)
          : yield* resolveDefaultBranchName(cwd, remote);
      });
      const primaryDefault = primaryRemote === null ? null : yield* readDefault(primaryRemote);
      if (
        primaryDefault?.startsWith("origin/") ||
        (primaryRemote !== null && primaryDefault?.startsWith(`${primaryRemote}/`))
      )
        return null;
      const defaultBranch =
        primaryRemote === null || primaryRemote === "origin"
          ? primaryDefault
          : ((yield* readDefault("origin")) ?? primaryDefault);
      const isDefaultBranch =
        branch !== null &&
        (branch === defaultBranch ||
          (defaultBranch === null &&
            DEFAULT_BASE_BRANCH_CANDIDATES.some((name) => name === branch)));
      if (head?.upstream && head.upstream !== expectedUpstream) return null;

      const upstreamName = head?.upstream ?? "";
      const upstream = head?.tracking === "gone" || !upstreamName ? null : byName.get(upstreamName);
      if (upstream === undefined) return null;
      // The full read resolves aliases and unusual refspec layouts with rev-parse.
      if (upstream?.symref) return null;
      const upstreamRef =
        upstream === null ? null : upstreamName.replace(/^refs\/(?:heads|remotes)\//, "");
      const tracking = head?.tracking ?? "";
      const counts = /^(?:ahead (\d+))?(?:, )?(?:behind (\d+))?$/.exec(tracking);
      if (upstreamRef !== null && counts === null) return null;
      const needsRemoteBase = upstreamRef === null || !isDefaultBranch;
      const baseFor = Effect.fnUntraced(function* (allowCurrent: boolean) {
        if (branch === null || headOid === null) return null;
        for (const name of [primaryDefault, ...DEFAULT_BASE_BRANCH_CANDIDATES]) {
          if (name === null || (name === branch && !allowCurrent)) continue;
          if (
            name === branch &&
            head?.upstream.startsWith("refs/remotes/") &&
            head.tracking !== "gone"
          ) {
            const commit = yield* readRefOid(head.upstream);
            if (commit !== null) return [head.upstream, commit] as const;
          }
          if (primaryRemote !== null) {
            const remote = `refs/remotes/${primaryRemote}/${name}`;
            const remoteHead =
              name === primaryDefault
                ? byName.get(`refs/remotes/${primaryRemote}/HEAD`)
                : undefined;
            const commit = remoteHead?.commit ?? (yield* readRefOid(remote));
            if (commit !== null) return [remote, commit] as const;
          }
          if (name !== branch) {
            const local = `refs/heads/${name}`;
            const commit = yield* readRefOid(local);
            if (commit !== null) return [local, commit] as const;
          }
        }
        return null;
      });

      let localBase: readonly [ref: string, commit: string, label?: string] | null;
      let remoteBase: string | null;
      const explicitOid =
        explicitBase !== null && isBranchRef(explicitBase) ? yield* readRefOid(explicitBase) : null;
      if (explicitBase !== null && explicitOid !== null) {
        localBase = [explicitBase, explicitOid];
        remoteBase = needsRemoteBase ? explicitBase : null;
      } else if (branch !== null && headOid !== null && explicitBase !== null) {
        // Short bases (including ones written by createWorktree) can resolve through
        // another branch's upstream before the default candidates are considered.
        const trace = { dependsOnRemoteOfCurrent: false, degraded: false };
        const selected = yield* findBaseBranchForNoUpstream(
          cwd,
          branch,
          { allowRemoteOfCurrent: true },
          trace,
        );
        const remote =
          needsRemoteBase && trace.dependsOnRemoteOfCurrent
            ? yield* findBaseBranchForNoUpstream(cwd, branch, undefined, trace)
            : selected;
        const selectedOid = selected === null ? null : yield* readRefOid(selected.comparisonRef);
        if (trace.degraded || (selected !== null && selectedOid === null)) return null;
        localBase =
          selected && selectedOid ? [selected.comparisonRef, selectedOid, selected.baseRef] : null;
        remoteBase = needsRemoteBase ? (remote?.comparisonRef ?? null) : null;
      } else {
        localBase = yield* baseFor(true);
        remoteBase = needsRemoteBase ? ((yield* baseFor(false))?.[0] ?? null) : null;
      }
      const stamp = yield* encodeStatusInputs([
        gitDir,
        root,
        branch,
        headOid,
        shallow,
        grafts,
        remoteNames,
        defaultBranch,
        localBase,
        explicitBaseAlias !== null && (yield* readRefOid(explicitBaseAlias)) !== null,
        configRows.filter(([key]) => !key.startsWith("branch.") || isCurrentBranchKey(key)),
      ]).pipe(Effect.flatMap(sha256Hex));
      return {
        stamp,
        remoteBase,
        gitCommonDir,
        refsGeneration,
        details: {
          isRepo: true,
          branch,
          hasPrimaryRemote: primaryRemote !== null,
          defaultBranch,
          isDefaultBranch,
          upstreamRef,
          hasUpstream: upstreamRef !== null,
          aheadCount: upstreamRef === null ? 0 : Number(counts?.[1] ?? 0),
          behindCount: upstreamRef === null ? 0 : Number(counts?.[2] ?? 0),
          aheadOfDefaultCount: 0,
        } satisfies GitVcsDriver.GitRemoteStatusDetails,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"] = Effect.fn(
    "GitVcsDriver.readStatusPoll",
  )(
    function* (cwd, branch, refreshUpstream) {
      if (refreshUpstream) {
        yield* refreshStatusUpstreamIfStale(
          cwd,
          branch === null ? "" : `refs/heads/${branch}`,
        ).pipe(Effect.ignoreCause({ log: true }));
      }
      const inputs = yield* readStatusInputs(cwd, branch);
      if (inputs === null) return null;
      const { details, remoteBase } = inputs;
      const needsBaseCount =
        remoteBase !== null && (!details.hasUpstream || !details.isDefaultBranch);
      const baseAheadCount = needsBaseCount
        ? yield* executeGit(
            "GitVcsDriver.computeAheadCountAgainstBase",
            cwd,
            ["rev-list", "--count", "--end-of-options", `${remoteBase}..HEAD`],
            { allowNonZeroExit: true },
          ).pipe(Effect.map((result) => (result.exitCode === 0 ? Number(result.stdout.trim()) : 0)))
        : 0;
      return {
        inputStamp: inputs.stamp,
        inputStampAfterLookup: Effect.gen(function* () {
          if (currentListRefsGeneration(inputs.gitCommonDir) === inputs.refsGeneration) {
            return inputs.stamp;
          }
          return (yield* readStatusInputs(cwd, branch))?.stamp ?? null;
        }),
        details: {
          ...details,
          aheadCount: details.hasUpstream ? details.aheadCount : baseAheadCount,
          aheadOfDefaultCount: details.isDefaultBranch ? 0 : baseAheadCount,
        },
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
    const includeDivergence = options?.includeDivergence !== false;
    // Hidden untracked files could not be committed; `all` stays as configured.
    const untrackedFilesHidden = untrackedFilesHiddenByConfig(
      yield* readConfigValue(cwd, "status.showUntrackedFiles").pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    const statusArgs = [
      "status",
      "--porcelain=2",
      "--branch",
      "-z",
      ...(untrackedFilesHidden ? ["--untracked-files=normal"] : []),
      ...(includeDivergence ? [] : ["--no-ahead-behind"]),
    ];
    const readPaths = (...args: string[]) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.indexPath",
        cwd,
        ["rev-parse", ...args],
        { allowNonZeroExit: true },
      ).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
    const paths = yield* readPaths(
      "--path-format=absolute",
      "--git-path",
      "index",
      "--git-common-dir",
      "--show-toplevel",
    );
    if (paths === null || (paths.exitCode !== 0 && isNonRepositoryGitStderr(paths.stderr))) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    // Older Git may echo the flag. Newlines in paths also require the separate lookups.
    const fields = paths.stdout.replace(/\n$/, "").split("\n");
    const [index, commonDir, root] =
      paths.exitCode === 0 && fields.length === 3 && fields.every(path.isAbsolute) ? fields : [];
    const indexResult = index === undefined ? yield* readPaths("--git-path", "index") : undefined;
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    const indexPath =
      index ?? (indexResult?.exitCode === 0 ? indexResult.stdout.replace(/\n$/, "") : undefined);
    if (indexPath) {
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      if (
        yield* fileSystem.exists(lockPath).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...lockError,
                detail: "Failed to check the Git index lock.",
                cause,
              }),
          ),
        )
      ) {
        return yield* lockError;
      }
    }
    const repositoryPaths =
      commonDir && root
        ? {
            gitCommonDir: yield* fileSystem
              .realPath(commonDir)
              .pipe(Effect.orElseSucceed(() => path.normalize(commonDir))),
            worktreeRoot: path.normalize(root),
          }
        : yield* resolveRepositoryPaths(cwd).pipe(
            Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
          );
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    const refsGeneration =
      statusCacheKey === undefined ? undefined : currentListRefsGeneration(statusCacheKey);
    const readStatus = executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.status",
      cwd,
      statusArgs,
      {
        allowNonZeroExit: true,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    // Porcelain diff rewrites indexes despite GIT_OPTIONAL_LOCKS=0; plumbing with -M preserves rename detection.
    const readNumstat = (ref: string) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.numstat",
        cwd,
        ["diff-index", "-M", "--numstat", "-z", ref, "--"],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
    // diff-index does not read status output, so both spawn together; a non-repository discards it.
    const [statusResult, numstatResult, [hasPrimaryRemote, defaultBranch]] = yield* Effect.all(
      [
        readStatus,
        readNumstat("HEAD").pipe(
          Effect.filterOrElse(
            (result) => result.exitCode === 0 || !isUnbornHeadStderr(result.stderr),
            () => Effect.flatMap(readEmptyTreeHash(cwd), readNumstat),
          ),
          Effect.flatMap((result) => {
            if (result.exitCode === 0) return Effect.succeed(parseReviewNumstat(result.stdout));
            return Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.statusDetails.numstat",
                  cwd,
                  args: ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
                }),
                detail: "git diff-index HEAD --numstat failed.",
                exitCode: result.exitCode,
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            );
          }),
          Effect.result,
        ),
        (statusCacheKey
          ? Cache.get(primaryRemoteExistsCache, statusCacheKey)
          : listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
        ).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((hasRemote) =>
            (hasRemote
              ? statusCacheKey
                ? Cache.get(defaultBranchCache, statusCacheKey)
                : resolvePrimaryDefaultBranchName(cwd)
              : Effect.succeed(null)
            ).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((defaultBranch) => [hasRemote, defaultBranch] as const),
            ),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args: statusArgs,
        }),
        detail: "Git status failed.",
        exitCode: statusResult.exitCode,
        stdoutLength: statusResult.stdout.length,
        stderrLength: statusResult.stderr.length,
      });
    }

    const numstatEntries = yield* Effect.fromResult(numstatResult);
    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let upstreamRef: string | null = null;
    // Git omits branch.ab when the upstream ref is gone, e.g. deleted after its PR merged,
    // and also for an unborn HEAD, which can still track a fetched upstream.
    let upstreamRefExists = false;
    let isUnbornHead = false;
    let headOid: string | null = null;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const changedFilesWithoutNumstat = new Set<string>();
    const untrackedRoots: string[] = [];

    const statusRecords = statusStdout.split("\0");
    for (let index = 0; index < statusRecords.length; index++) {
      const line = statusRecords[index]!;
      if (line === "# branch.oid (initial)") {
        isUnbornHead = true;
        continue;
      }
      if (line.startsWith("# branch.oid ")) {
        headOid = line.slice("# branch.oid ".length).trim();
        continue;
      }
      if (line.startsWith("# branch.head ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.head ".length));
        // `(unknown)` is printed while HEAD names no resolvable branch, e.g. mid-`git clone`.
        refName = value === "(detached)" || value === "(unknown)" ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.upstream ".length));
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        upstreamRefExists = true;
        if (includeDivergence) {
          const parsed = parseBranchAb(line.slice("# branch.ab ".length).trim());
          aheadCount = parsed.ahead;
          behindCount = parsed.behind;
        }
        continue;
      }
      if (line.length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) {
          changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) changedFilesWithoutNumstat.add(originalPath);
        }
      }
    }

    if (commonDir && root && repositoryPaths?.worktreeRoot) {
      const { gitCommonDir, worktreeRoot } = repositoryPaths;
      const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
      if (!(yield* Cache.has(repositoryPathsCache, cacheKey))) {
        const isAtRepositoryRoot = yield* fileSystem.realPath(cwd).pipe(
          Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
          Effect.orElseSucceed(() => undefined),
        );
        if (
          currentListRefsGeneration(gitCommonDir) === refsGeneration &&
          !(yield* Cache.has(repositoryPathsCache, cacheKey))
        ) {
          yield* Cache.set(repositoryPathsCache, cacheKey, {
            gitCommonDir,
            worktreeRoot,
            isAtRepositoryRoot,
          });
        }
      }
    }

    if (!upstreamRefExists && !isUnbornHead) upstreamRef = null;

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    const needsFallbackAhead = includeDivergence && !upstreamRef && refName !== null;
    const needsAheadOfDefault = includeDivergence && refName !== null && !isDefaultBranch;
    const [baseAheadCount, branchChanges] = yield* Effect.all(
      [
        refName !== null && (needsFallbackAhead || needsAheadOfDefault)
          ? computeAheadCountAgainstBase(cwd, refName).pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
        options?.includeBranchChanges
          ? readBranchChangeTotals(repositoryPaths?.worktreeRoot ?? cwd, refName, {
              untrackedRoots,
              headOid,
              ...(index ? { indexPath: index } : {}),
            }).pipe(Effect.orElseSucceed(() => undefined))
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );

    if (needsFallbackAhead) {
      aheadCount = baseAheadCount;
      behindCount = 0;
    }
    if (needsAheadOfDefault) {
      aheadOfDefaultCount = baseAheadCount;
    }

    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      const stat = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      stat.insertions += entry.additions;
      stat.deletions += entry.deletions;
      fileStatMap.set(entry.path, stat);
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
    });

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0 });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        ...(repositoryPaths?.worktreeRoot ? { rootPath: repositoryPaths.worktreeRoot } : {}),
        files,
        insertions,
        deletions,
      },
      ...(branchChanges ? { branchChanges } : {}),
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd, options) {
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const statusDetails: GitVcsDriver.GitVcsDriver["Service"]["statusDetails"] = Effect.fn(
    "statusDetails",
  )(function* (cwd) {
    yield* refreshStatusUpstream(cwd);
    return yield* readStatusDetailsLocal(cwd);
  });

  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      return yield* readStatusDetailsRemote(
        cwd,
        options?.refreshUpstream !== false,
        options?.includeAheadOfDefault !== false,
      );
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  return {
    readStatusDetailsRemote,
    readStatusPoll,
    statusDetailsLocal,
    statusDetails,
    statusDetailsRemote,
    status,
  };
};

export type GitStatusOps = ReturnType<typeof makeGitStatusOps>;
