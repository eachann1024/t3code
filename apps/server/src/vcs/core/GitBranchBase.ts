import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { trimAsciiWhitespace } from "@t3tools/contracts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { GitRepositoryOps } from "./GitRepository.ts";
import type { GitRemotesOps } from "./GitRemotes.ts";

/** T3's record of the branch, named as on the host, that a branch was cut from. */
export const branchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;
/**
 * Where T3 kept that record before it had a key of its own, for every host alike: the GitHub
 * CLI's key, which branches cut before then still carry instead.
 */
export const legacyBranchBaseConfigKey = (branch: string) => `branch.${branch}.gh-merge-base`;

const BASE_BRANCH_CACHE_TTL = Duration.minutes(5);

export const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;

class BaseBranchCacheKey extends Data.Class<{
  cwd: string;
  refName: string;
  allowRemoteOfCurrent: boolean;
}> {}

export const makeGitBranchBaseOps = Effect.fnUntraced(function* ({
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
}: Pick<
  GitRepositoryOps,
  | "branchExists"
  | "executeGit"
  | "normalizeRepositoryPathsCacheKey"
  | "readConfigValue"
  | "resolveRepositoryPaths"
  | "sha256Hex"
> &
  Pick<
    GitRemotesOps,
    "findPrimaryRemoteName" | "remoteBranchExists" | "resolveDefaultBranchName"
  > & {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
  const resolveComparisonBaseRef = Effect.fn("resolveComparisonBaseRef")(function* (
    cwd: string,
    baseRef: string,
  ) {
    const comparisonRef =
      baseRef.startsWith("refs/heads/") || baseRef.startsWith("refs/remotes/")
        ? baseRef
        : baseRef.includes("/") && !baseRef.startsWith("refs/")
          ? `refs/remotes/${baseRef}`
          : null;
    if (comparisonRef === null) return null;
    const resolved = yield* executeGit(
      "GitVcsDriver.resolveComparisonBaseRef",
      cwd,
      ["show-ref", "--verify", "--quiet", comparisonRef],
      { allowNonZeroExit: true },
    );
    return resolved.exitCode === 0 ? { baseRef, comparisonRef } : null;
  });

  // Tracking may point to a different remote than the primary one. Resolve its
  // full ref so a similarly named local branch or tag cannot shadow it.
  const resolveTrackedRemoteBaseRef = Effect.fn("resolveTrackedRemoteBaseRef")(function* (
    cwd: string,
    refName: string,
  ) {
    const upstream = yield* executeGit(
      "GitVcsDriver.resolveTrackedRemoteBaseRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", `${refName}@{upstream}`],
      { allowNonZeroExit: true },
    );
    const comparisonRef = trimAsciiWhitespace(upstream.stdout);
    if (upstream.exitCode !== 0 || !comparisonRef.startsWith("refs/remotes/")) return null;
    return { baseRef: comparisonRef.slice("refs/remotes/".length), comparisonRef };
  });

  const findBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    refName: string,
    options?: { readonly allowRemoteOfCurrent?: boolean },
    trace?: { dependsOnRemoteOfCurrent: boolean; degraded: boolean },
  ) {
    const configuredBaseRef = yield* readConfigValue(cwd, `branch.${refName}.t3-merge-base-ref`);
    if (
      configuredBaseRef?.startsWith("refs/heads/") ||
      configuredBaseRef?.startsWith("refs/remotes/")
    ) {
      const base = yield* resolveComparisonBaseRef(cwd, configuredBaseRef);
      if (base !== null) {
        const shortRef = configuredBaseRef.replace(/^refs\/remotes\//, "");
        return {
          ...base,
          baseRef: (yield* branchExists(cwd, shortRef)) ? configuredBaseRef : shortRef,
        };
      }
    }

    const configuredBaseBranch = (yield* readBranchBase(cwd, refName)) ?? "";
    const configuredBase = yield* resolveComparisonBaseRef(cwd, configuredBaseBranch);
    if (
      configuredBase !== null &&
      configuredBaseBranch.includes("/") &&
      !configuredBaseBranch.startsWith("refs/") &&
      (yield* branchExists(cwd, configuredBaseBranch))
    ) {
      const comparisonRef = `refs/heads/${configuredBaseBranch}`;
      return { baseRef: comparisonRef, comparisonRef };
    }
    if (configuredBase !== null) return configuredBase;
    if (configuredBaseBranch.length > 0 && configuredBaseBranch !== refName) {
      const trackedBase = yield* resolveTrackedRemoteBaseRef(cwd, configuredBaseBranch);
      if (trackedBase !== null) return trackedBase;
    }

    const primaryRemoteName = yield* findPrimaryRemoteName(cwd).pipe(
      Effect.orElseSucceed(() => {
        if (trace) trace.degraded = true;
        return null;
      }),
    );
    const candidates = [
      Effect.succeed(configuredBaseBranch),
      primaryRemoteName === null
        ? Effect.succeed(null)
        : resolveDefaultBranchName(cwd, primaryRemoteName),
      ...DEFAULT_BASE_BRANCH_CANDIDATES.map(Effect.succeed),
    ];

    for (const readCandidate of candidates) {
      const candidate = yield* readCandidate;
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0) {
        continue;
      }
      if (normalizedCandidate === refName) {
        // Without allowRemoteOfCurrent the answer it would have given here is unknown.
        if (trace) trace.dependsOnRemoteOfCurrent = true;
        if (options?.allowRemoteOfCurrent) {
          const trackedRemoteBase = yield* resolveTrackedRemoteBaseRef(cwd, refName);
          if (trackedRemoteBase !== null) return trackedRemoteBase;
          if (trace) trace.dependsOnRemoteOfCurrent = false;
          if (
            primaryRemoteName &&
            (yield* remoteBranchExists({
              cwd,
              remoteName: primaryRemoteName,
              refName: normalizedCandidate,
            }))
          ) {
            if (trace) trace.dependsOnRemoteOfCurrent = true;
            return {
              baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
              comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
            };
          }
        }
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists({
          cwd,
          remoteName: primaryRemoteName,
          refName: normalizedCandidate,
        }))
      ) {
        return {
          baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
          comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
        };
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return {
          baseRef: normalizedCandidate,
          comparisonRef: `refs/heads/${normalizedCandidate}`,
        };
      }
    }

    return null;
  });

  // Base selection reads config, which refs exist and each remote's HEAD target, never where a ref
  // points, so commits and fetches keep the stamp. packed-refs names are re-read only when the file
  // changes (repack, packed delete); a loose ref shadowing a packed one adds no name. Reftable keeps
  // no names in files, so its table list's stat stands in for them.
  const packedRefNames = new Map<
    string,
    { readonly token: string; readonly hash: string; readonly names: ReadonlySet<string> }
  >();

  const readBaseBranchInputsStamp = Effect.fn("GitVcsDriverCore.readBaseBranchInputsStamp")(
    function* (cwd: string, gitCommonDir: string) {
      const effectiveConfig = yield* executeGit(
        "GitVcsDriver.readBaseBranchInputsStamp",
        cwd,
        ["config", "--list", "-z"],
        { allowNonZeroExit: true },
      );
      if (effectiveConfig.exitCode !== 0 || effectiveConfig.stdoutTruncated) return null;
      const statToken = (target: string) =>
        fileSystem.stat(target).pipe(
          Effect.map(
            (info) =>
              `${Option.getOrElse(info.ino, () => "")}:${info.size}:${Option.match(info.mtime, {
                onNone: () => "",
                onSome: (mtime) => mtime.getTime(),
              })}`,
          ),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("-")),
        );
      const packedRefsPath = path.join(gitCommonDir, "packed-refs");
      const [packedToken, reftableToken] = yield* Effect.all(
        [statToken(packedRefsPath), statToken(path.join(gitCommonDir, "reftable", "tables.list"))],
        { concurrency: "unbounded" },
      );
      let packed = packedRefNames.get(gitCommonDir);
      if (packed?.token !== packedToken) {
        const contents =
          packedToken === "-"
            ? ""
            : yield* fileSystem
                .readFileString(packedRefsPath)
                .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
        const names = contents
          .split("\n")
          .map((line) => line.slice(line.indexOf(" ") + 1))
          .filter((name) => name.startsWith("refs/heads/") || name.startsWith("refs/remotes/"));
        packed = {
          token: packedToken,
          hash: yield* sha256Hex(names.join("\0")),
          names: new Set(names),
        };
        packedRefNames.set(gitCommonDir, packed);
      }
      const remotesDirectory = path.join(gitCommonDir, "refs", "remotes");
      const directories = [path.join(gitCommonDir, "refs", "heads"), remotesDirectory];
      const looseNames: Array<string> = [];
      const remoteHeads: Array<string> = [];
      for (let index = 0; index < directories.length; index++) {
        const directory = directories[index]!;
        const entries = yield* fileSystem
          .readDirectoryEntries(directory)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
        for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
          const entryPath = path.join(directory, entry.name);
          if (entry.type === "Directory") {
            directories.push(entryPath);
            continue;
          }
          const name = path.relative(gitCommonDir, entryPath).split(path.sep).join("/");
          if (!packed.names.has(name)) looseNames.push(name);
          // A remote name may contain "/", so its HEAD can sit deeper than refs/remotes/<name>.
          if (entry.name === "HEAD" && directory.startsWith(remotesDirectory + path.sep)) {
            remoteHeads.push(entryPath);
          }
        }
      }
      const remoteHeadTargets = yield* Effect.forEach(
        remoteHeads,
        (head) =>
          fileSystem.readFileString(head).pipe(
            Effect.map((target) => `${head}=${target}`),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(`${head}=-`)),
          ),
        { concurrency: "unbounded" },
      );
      // Hashed: names alone reach ~1 MB in busy repositories, and keys behind a stale stamp
      // linger in the cache until its capacity evicts them.
      return yield* sha256Hex(
        [
          effectiveConfig.stdout,
          packed.hash,
          reftableToken,
          ...looseNames,
          ...remoteHeadTargets,
        ].join("\0"),
      );
    },
  );
  const readCurrentBaseBranchInputsStamp = Effect.fnUntraced(function* (cwd: string) {
    const gitCommonDir = (yield* resolveRepositoryPaths(cwd).pipe(Effect.orElseSucceed(() => null)))
      ?.gitCommonDir;
    if (gitCommonDir === undefined) return null;
    return yield* readBaseBranchInputsStamp(cwd, gitCommonDir).pipe(
      Effect.orElseSucceed(() => null),
    );
  });
  // The stamp lives in the value, not the key: a key per stamp would leave every superseded
  // stamp's entry behind until capacity evicts it, since TTL only expires a key that is read again.
  const baseBranchCache = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: BaseBranchCacheKey) {
      const inputsStamp = yield* readCurrentBaseBranchInputsStamp(key.cwd);
      const trace = { dependsOnRemoteOfCurrent: false, degraded: false };
      const base = yield* findBaseBranchForNoUpstream(
        key.cwd,
        key.refName,
        { allowRemoteOfCurrent: key.allowRemoteOfCurrent },
        trace,
      );
      return { base, inputsStamp, ...trace };
    }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => BASE_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream.cached")(
    function* (
      cwd: string,
      refName: string,
      options?: { readonly allowRemoteOfCurrent?: boolean },
    ) {
      const key = { cwd: normalizeRepositoryPathsCacheKey(cwd), refName };
      const allowRemoteOfCurrent = options?.allowRemoteOfCurrent === true;
      const cacheKey = new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent });
      const cached = yield* Cache.getOption(baseBranchCache, cacheKey);
      if (Option.isSome(cached)) {
        const inputsStamp = yield* readCurrentBaseBranchInputsStamp(cwd);
        if (inputsStamp !== null && inputsStamp === cached.value.inputsStamp) {
          return cached.value.base;
        }
        yield* Cache.invalidate(baseBranchCache, cacheKey);
      }
      const entry = yield* Cache.get(baseBranchCache, cacheKey);
      // A fallback forced by a failed remote lookup must not outlive the failure.
      if (entry.degraded || entry.inputsStamp === null) {
        yield* Cache.invalidate(baseBranchCache, cacheKey);
      } else if (!entry.dependsOnRemoteOfCurrent) {
        yield* Cache.set(
          baseBranchCache,
          new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent: !allowRemoteOfCurrent }),
          entry,
        );
      }
      return entry.base;
    },
  );

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* resolveBaseBranchForNoUpstream(cwd, refName);
    if (!base) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", "--end-of-options", `${base.comparisonRef}..HEAD`],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  const readBranchBase: GitVcsDriver.GitVcsDriver["Service"]["readBranchBase"] = Effect.fn(
    "GitVcsDriver.readBranchBase",
  )(function* (cwd, branch) {
    const base = yield* readConfigValue(cwd, branchBaseConfigKey(branch));
    return base ?? (yield* readConfigValue(cwd, legacyBranchBaseConfigKey(branch)));
  });

  return {
    resolveComparisonBaseRef,
    findBaseBranchForNoUpstream,
    resolveBaseBranchForNoUpstream,
    computeAheadCountAgainstBase,
    readBranchBase,
  };
});

export type GitBranchBaseOps = Effect.Success<ReturnType<typeof makeGitBranchBaseOps>>;
