import * as Effect from "effect/Effect";
import { GitCommandError } from "@t3tools/contracts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import { gitCommandContext } from "./GitCommandDiagnostics.ts";
import { branchBaseConfigKey, type GitBranchBaseOps } from "./GitBranchBase.ts";
import type { GitRepositoryOps } from "./GitRepository.ts";
import type { GitRemotesOps } from "./GitRemotes.ts";
import type { GitUpstreamOps } from "./GitUpstream.ts";
import type { GitStatusOps } from "./GitStatus.ts";

// Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
const isAliasOfUpstreamHead = (branch: string, upstreamBranch: string, upstreamRef: string) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));

export const makeGitPushOps = ({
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
}: Pick<
  GitRepositoryOps,
  "executeGitWithStableDiagnostics" | "readConfigValue" | "writeConfigValue"
> &
  Pick<
    GitRemotesOps,
    | "fetchRemoteTrackingBranch"
    | "pushesOnlyToFetchUrl"
    | "readCurrentUpstreamRef"
    | "remoteRefContainsHead"
    | "resolveConfiguredPushRemoteName"
    | "resolveCurrentUpstream"
    | "resolvePublishBranchName"
    | "resolvePushRemoteName"
  > &
  Pick<GitUpstreamOps, "refreshStatusUpstream"> &
  Pick<GitBranchBaseOps, "readBranchBase" | "resolveBaseBranchForNoUpstream"> &
  Pick<GitStatusOps, "readStatusDetailsRemote">) => {
  // `push -u` exits 0 without the upstream when another writer holds the config lock.
  const recordPushedUpstream = Effect.fn("recordPushedUpstream")(
    function* (cwd: string, branch: string, remoteName: string, publishBranch: string) {
      // Without a prior upstream, Git ignores a merge ref with no remote, so losing the second
      // write leaves none rather than a wrong one.
      yield* writeConfigValue({
        cwd,
        key: `branch.${branch}.merge`,
        value: `refs/heads/${publishBranch}`,
      });
      yield* writeConfigValue({ cwd, key: `branch.${branch}.remote`, value: remoteName });
      // Matches what `push -u` sets for a remote upstream.
      const autoSetupRebase = yield* readConfigValue(cwd, "branch.autoSetupRebase");
      if (autoSetupRebase === "always" || autoSetupRebase === "remote") {
        yield* writeConfigValue({ cwd, key: `branch.${branch}.rebase`, value: "true" });
      }
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("pushed, but could not record the branch upstream", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // `publishes` is false only when HEAD goes to the head of its current `upstream`.
  const resolvePushDestination = Effect.fn("resolvePushDestination")(function* (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) {
    if (!hasUpstream) {
      // A deleted upstream keeps its config: republish to it when it was this branch's own,
      // otherwise it was the base, so keep that before publishing.
      let goneUpstream: { remoteName: string; branchName: string } | null = null;
      let goneBaseUpstream: { remoteName: string; branchName: string; upstreamRef: string } | null =
        null;
      const mergeRef = yield* readConfigValue(cwd, `branch.${branch}.merge`);
      const mergeBranch = mergeRef?.startsWith("refs/heads/")
        ? mergeRef.slice("refs/heads/".length)
        : null;
      const configuredRemoteName = yield* readConfigValue(cwd, `branch.${branch}.remote`);
      if (mergeBranch && configuredRemoteName && configuredRemoteName !== ".") {
        if (isAliasOfUpstreamHead(branch, mergeBranch, `${configuredRemoteName}/${mergeBranch}`)) {
          goneUpstream = { remoteName: configuredRemoteName, branchName: mergeBranch };
        } else {
          goneBaseUpstream = {
            remoteName: configuredRemoteName,
            branchName: mergeBranch,
            upstreamRef: `${configuredRemoteName}/${mergeBranch}`,
          };
        }
      }
      const remoteName = yield* resolvePushRemoteName(cwd, branch, goneUpstream?.remoteName);
      if (!remoteName) return null;
      // A gone local upstream still gets the full local name, as below.
      const branchName =
        goneUpstream?.branchName ??
        (configuredRemoteName === "." ? branch : resolvePublishBranchName(branch, remoteName));
      return {
        remoteName,
        branchName,
        publishes: true,
        upstream: goneBaseUpstream,
        pushRemote: null,
      };
    }

    if ((yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".") {
      const localUpstream = yield* readCurrentUpstreamRef(cwd).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (localUpstream === null) return null;
      // A local upstream is a base; publish under the full local name so `origin/main` never lands on remote `main`.
      const remoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!remoteName) return null;
      return {
        remoteName,
        branchName: branch,
        publishes: true,
        upstream: { remoteName: ".", branchName: localUpstream, upstreamRef: localUpstream },
        pushRemote: null,
      };
    }

    const upstream = yield* resolveCurrentUpstream(cwd).pipe(Effect.orElseSucceed(() => null));
    if (!upstream) return null;
    if (isAliasOfUpstreamHead(branch, upstream.branchName, upstream.upstreamRef)) {
      // A fork workflow pushes to the configured push remote and keeps the upstream for pulls, as plain `git push` does.
      const configuredPushRemote = yield* resolveConfiguredPushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      const pushRemote =
        configuredPushRemote && configuredPushRemote !== upstream.remoteName
          ? configuredPushRemote
          : null;
      return {
        remoteName: pushRemote ?? upstream.remoteName,
        branchName: upstream.branchName,
        publishes: false,
        upstream,
        pushRemote,
      };
    }
    const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
      Effect.orElseSucceed(() => null),
    );
    const remoteName = publishRemoteName ?? upstream.remoteName;
    return {
      remoteName,
      branchName: resolvePublishBranchName(branch, remoteName),
      publishes: true,
      upstream,
      pushRemote: null,
    };
  });

  const resolvePushTarget: GitVcsDriver.GitVcsDriver["Service"]["resolvePushTarget"] = Effect.fn(
    "resolvePushTarget",
  )(function* (cwd, current) {
    const destination = yield* resolvePushDestination(cwd, current.branch, current.hasUpstream);
    return destination
      ? {
          remoteName: destination.remoteName,
          branchName: destination.branchName,
          viaPushRemote: destination.pushRemote !== null,
        }
      : null;
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    // Refresh first so the branch, upstream and divergence reads below stay close together.
    yield* refreshStatusUpstream(cwd);
    const details = yield* readStatusDetailsRemote(cwd, false, false);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    const requestedRemoteName = options?.remoteName?.trim() || null;
    if (requestedRemoteName) {
      const publishBranch = resolvePublishBranchName(branch, requestedRemoteName);
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "--", requestedRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${requestedRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, requestedRemoteName, publishBranch),
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const destination = yield* resolvePushDestination(cwd, branch, details.hasUpstream);
    if (hasNoLocalDelta && details.hasUpstream) {
      if (!destination?.pushRemote) {
        // A local upstream and a separate push URL both leave the publish destination unchecked.
        if (
          !destination ||
          (destination.upstream?.remoteName !== "." &&
            (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName)))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }
      } else {
        const { pushRemote, branchName } = destination;
        const pushRemoteRef = `${pushRemote}/${branchName}`;
        // The local ref can be stale when the branch was deleted or rewound elsewhere.
        const pushRemoteHasHead =
          (yield* pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* fetchRemoteTrackingBranch({
            cwd,
            remoteName: pushRemote,
            remoteBranch: branchName,
          }).pipe(
            Effect.andThen(remoteRefContainsHead(cwd, pushRemoteRef)),
            Effect.orElseSucceed(() => false),
          ));
        if (pushRemoteHasHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            upstreamBranch: pushRemoteRef,
            pushRemote,
          };
        }
      }
    } else if (hasNoLocalDelta) {
      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        if (!destination) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        // The configured diff base can contain HEAD while the publish branch is still behind.
        if (
          (yield* remoteRefContainsHead(
            cwd,
            `${destination.remoteName}/${destination.branchName}`,
          )) &&
          (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (
      !destination &&
      (!details.hasUpstream || (yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".")
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push because no git remote is configured for this repository.",
      });
    }

    if (destination?.publishes) {
      const { remoteName, branchName: publishBranch, upstream } = destination;
      // Publishing retargets the upstream, so preserve its comparison base first.
      if (upstream && (yield* readBranchBase(cwd, branch)) === null) {
        yield* writeConfigValue({
          cwd,
          key: branchBaseConfigKey(branch),
          value: upstream.branchName,
        });
        if (!(yield* readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`))) {
          yield* writeConfigValue({
            cwd,
            key: `branch.${branch}.t3-merge-base-ref`,
            value:
              upstream.remoteName === "."
                ? `refs/heads/${upstream.branchName}`
                : `refs/remotes/${upstream.upstreamRef}`,
          });
        }
      }
      yield* executeGitWithStableDiagnostics(
        upstream
          ? "GitVcsDriver.pushCurrentBranch.pushOwnBranch"
          : "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "--", remoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
      };
    }

    if (destination?.upstream) {
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", destination.remoteName, `HEAD:refs/heads/${destination.branchName}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        ...(destination.pushRemote
          ? {
              upstreamBranch: `${destination.remoteName}/${destination.branchName}`,
              pushRemote: destination.pushRemote,
            }
          : { upstreamBranch: destination.upstream.upstreamRef }),
        setUpstream: false,
      };
    }

    yield* executeGitWithStableDiagnostics("GitVcsDriver.pushCurrentBranch.push", cwd, ["push"], {
      timeoutMs: null,
      pushes: true,
    });
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  return { resolvePushTarget, pushCurrentBranch };
};
