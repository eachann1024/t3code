import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import {
  GitCommandError,
  type ReviewBranchCommitsInput,
  type ReviewDiffChangeType,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import type * as FileSystem from "effect/FileSystem";
import type { makeIsServerInternalPath } from "../../auth/serverInternalPaths.ts";
import type * as Path from "effect/Path";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import {
  gitCommandContext,
  isMissingGitCwdError,
  isUnbornHeadStderr,
} from "./GitCommandDiagnostics.ts";
import { decodeGitText, REVIEW_METADATA_MAX_OUTPUT_BYTES } from "./GitOutput.ts";
import { splitNullSeparatedGitStdoutPaths } from "./GitRefParsing.ts";
import { STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY } from "./GitUpstream.ts";
import type { GitRepositoryOps } from "./GitRepository.ts";
import type { GitBranchBaseOps } from "./GitBranchBase.ts";

const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;

// Temporary-index git add scales poorly (50k files took ~30 s); report incomplete totals above this cap.
const REVIEW_UNTRACKED_MAX_FILES = 5_000;
const REVIEW_TRACKED_PREVIEW_CAPACITY = 16;
const REVIEW_TRACKED_PREVIEW_TTL_MS = 30_000;
// git diff reads every untracked byte (~5 ms/MB), so larger untracked input stays out of the review index.
const REVIEW_UNTRACKED_MAX_BYTES = 256 * 1024 * 1024;
// The listing walks the whole untracked tree before the cap applies, so a folder whose listing
// failed (too many files, output limit, timeout) is not listed again on every status poll.
const UNTRACKED_TOTALS_RETRY_MIN_MS = 60_000;
const UNTRACKED_TOTALS_RETRY_MAX_MS = 30 * 60_000;
const REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
// Git's ident clean step (convert.c ident_to_git): `$Id:` up to the next `$` on the same line.
const GIT_IDENT_KEYWORD = /\$Id:[^$\n]*\$/g;
const REVIEW_BRANCH_COMMIT_LIMIT = 100;
const REVIEW_BRANCH_SUBJECT_LIMIT = 300;
const truncateReviewSubject = (subject: string) =>
  subject.slice(
    0,
    splitsSurrogatePair(subject, REVIEW_BRANCH_SUBJECT_LIMIT)
      ? REVIEW_BRANCH_SUBJECT_LIMIT - 1
      : REVIEW_BRANCH_SUBJECT_LIMIT,
  );
const REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES = 128 * 1024;
// Client patch parsers require a/ and b/ prefixes; override user diff prefix settings.
export const PATCH_RENDER_PREFIX_ARGS = ["--src-prefix=a/", "--dst-prefix=b/"] as const;
// Client patch parsers drop blank context lines under diff.suppressBlankEmpty and summaries under diff.submodule.
const REVIEW_DIFF_ARGS = [
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  ...PATCH_RENDER_PREFIX_ARGS,
];

function rawChangeType(status: string): ReviewDiffChangeType {
  switch (status[0]) {
    case "A":
      return "new";
    case "D":
      return "deleted";
    case "R":
      return status === "R100" ? "rename-pure" : "rename-changed";
    default:
      return "change";
  }
}

// Parses `--numstat -z`, optionally preceded by `--raw` records that carry each file's change type.
export function parseReviewNumstat(stdout: string): ReviewDiffFileStat[] {
  const fields = stdout.split("\0");
  const changeTypes = new Map<string, ReviewDiffChangeType>();
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.startsWith(":")) {
      const status = field.slice(field.lastIndexOf(" ") + 1);
      if (/^[RC]/.test(status)) index++;
      changeTypes.set(fields[++index]!, rawChangeType(status));
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const path = previousPath !== null ? fields[++index]! : match[3]!;
    const changeType = changeTypes.get(path);
    files.push({
      path,
      previousPath,
      ...(changeType === undefined ? {} : { changeType }),
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return files;
}

export const makeGitReviewOps = ({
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
}: Pick<
  GitRepositoryOps,
  | "branchExists"
  | "executeGit"
  | "readCurrentBranch"
  | "readEmptyTreeHash"
  | "resolveRepositoryPaths"
  | "runGitStdout"
  | "runGitStdoutWithOptions"
> &
  Pick<GitBranchBaseOps, "resolveBaseBranchForNoUpstream" | "resolveComparisonBaseRef"> & {
    readonly digest: Digest.Digest["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly isServerInternalPath: Effect.Success<typeof makeIsServerInternalPath>;
    readonly path: Path.Path;
    readonly random: SecureRandom.SecureRandom["Service"];
  }) => {
  const resolveReviewRepository = Effect.fn("resolveReviewRepository")(function* (
    cwd: string,
    needsCurrentBranch: boolean,
  ) {
    // A cached layout outlives a removed cwd, which must still read as a missing cwd.
    if (
      !needsCurrentBranch &&
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    const repository = yield* resolveRepositoryPaths(cwd);
    if (repository?.worktreeRoot == null) return null;
    // The cached branch outlives a checkout made outside T3 Code, so it is read fresh.
    const currentBranch = needsCurrentBranch
      ? yield* readCurrentBranch("GitVcsDriver.review.currentBranch", cwd)
      : null;
    return { worktreeRoot: repository.worktreeRoot, currentBranch };
  });

  const untrackedTotalsFailures = new Map<
    string,
    {
      readonly roots: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();
  // Keyed by cwd: the HEAD and merge base whose totals diff failed, retried after a backoff.
  const branchTotalsDiffFailures = new Map<
    string,
    {
      readonly key: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();

  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
    allowPartial: boolean,
    knownIndexPath: string | undefined,
    isolated: boolean,
  ) {
    const [stagedDeletionsStdout, indexValue] = yield* Effect.all(
      [
        isolated
          ? Effect.succeed("")
          : runGitStdoutWithOptions(
              "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.stagedDeletions",
              cwd,
              [
                "diff",
                "--cached",
                "--no-renames",
                "--name-only",
                "--diff-filter=D",
                "-z",
                "HEAD",
                "--",
              ],
              { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
            ),
        isolated || knownIndexPath !== undefined
          ? Effect.succeed(knownIndexPath ?? "")
          : runGitStdout("GitVcsDriver.readUnifiedWorkingTreeReviewDiff.indexPath", cwd, [
              "rev-parse",
              "--git-path",
              "index",
            ]),
      ],
      { concurrency: 2 },
    );
    const stagedDeletions = new Set(stagedDeletionsStdout.split("\0").filter(Boolean));
    // Staged deletions never enter the index, so their worktree copies must not spend the budget.
    // A nested repository (listed with a trailing slash) with no commits cannot be indexed:
    // Git before 2.53 fails the add, and later versions accept it and then fail every diff.
    const candidates = yield* Effect.filter(
      untrackedPaths.filter((relativePath) => !stagedDeletions.has(relativePath)),
      (relativePath) =>
        relativePath.endsWith("/")
          ? executeGit(
              "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.nestedRepositoryHead",
              path.resolve(cwd, relativePath),
              ["rev-parse", "--verify", "--quiet", "HEAD"],
              { allowNonZeroExit: true },
            ).pipe(Effect.map((result) => result.exitCode !== 1))
          : Effect.succeed(true),
      { concurrency: 16 },
    );
    const sizes = yield* Effect.forEach(
      candidates,
      (relativePath) =>
        fileSystem.lstat(path.resolve(cwd, relativePath)).pipe(
          Effect.map((info) => (info.type === "File" ? Number(info.size) : 0)),
          Effect.orElseSucceed(() => 0),
          Effect.map((size) => ({ relativePath, size })),
        ),
      { concurrency: 16 },
    );
    // Smallest first, so which files fit does not depend on how their names sort.
    const pathsToAdd: string[] = [];
    let bytes = 0;
    for (const { relativePath, size } of sizes.toSorted((left, right) => left.size - right.size)) {
      bytes += size;
      if (bytes > REVIEW_UNTRACKED_MAX_BYTES) break;
      pathsToAdd.push(relativePath);
    }
    const omitted = pathsToAdd.length < candidates.length;
    if (pathsToAdd.length === 0 || (omitted && !allowPartial)) return { env: undefined, omitted };

    const prefix = `t3code-review-index-${process.pid}-`;
    // The pathspec excludes every other entry, so an index holding only the added paths diffs
    // the same as a copy of the real one. Git reads the missing file as an empty index.
    const tempIndexPath = isolated
      ? path.join(yield* fileSystem.makeTempDirectoryScoped({ prefix }), "index")
      : yield* fileSystem.makeTempFileScoped({ prefix });
    const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
    const tempIndexConfig = [
      "-c",
      "core.splitIndex=false",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    if (!isolated) {
      const indexPath = knownIndexPath ?? path.resolve(cwd, indexValue.replace(/\n$/, ""));
      const indexExists = yield* fileSystem.exists(indexPath);
      if (indexExists) {
        const { mtime } = yield* fileSystem.stat(indexPath);
        yield* fileSystem.copyFile(indexPath, tempIndexPath);
        // stat truncates bigint times to ms; floor seconds to avoid making preceding-second files racy.
        const indexTime = Option.isSome(mtime)
          ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
          : 0;
        yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
      } else {
        yield* executeGit("GitVcsDriver.review.emptyIndex", cwd, ["read-tree", "--empty"], {
          env,
        });
      }
      yield* executeGit(
        "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.expandSplitIndex",
        cwd,
        [...tempIndexConfig, "update-index", "--no-split-index"],
        { env },
      );
    }
    yield* executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.addUntracked",
      cwd,
      [
        ...tempIndexConfig,
        // Avoid redundant tracked-entry pathspec matching in this disposable index.
        "-c",
        "core.preloadIndex=false",
        // Sparse checkout refuses to add untracked files outside the cone, failing the whole review.
        "-c",
        "core.sparseCheckout=false",
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, stdin: `${pathsToAdd.join("\0")}\0` },
    );
    return { env, omitted };
  });

  const prepareUntrackedReviewIndexOrReason = Effect.fn("prepareUntrackedReviewIndex")(function* (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath: string | undefined,
    allowPartial: boolean,
    knownIndexPath?: string,
  ) {
    // Only the untracked path itself in the pathspec: a rename's tracked previous path needs its
    // real index entry.
    const isolated = onlyPath !== undefined && pathArgs.length === 1;
    const listUntracked = (withTree: boolean) =>
      executeGit(
        "GitVcsDriver.review.listUntracked",
        cwd,
        [
          "ls-files",
          "--others",
          "--exclude-standard",
          ...(withTree ? ["--with-tree=HEAD"] : []),
          "-z",
          "--",
          ...pathArgs,
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, allowNonZeroExit: withTree },
      );
    // An isolated index skips prepareReviewIndex's staged-deletion read, so --with-tree drops them
    // here. It fails only without a HEAD, where nothing can be a staged deletion.
    const untracked = yield* (
      isolated
        ? listUntracked(true).pipe(
            Effect.filterOrElse(
              (result) => result.exitCode === 0,
              () => listUntracked(false),
            ),
          )
        : listUntracked(false)
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          Effect.succeed({ unavailable: `Could not list untracked files: ${error.detail}` }),
      }),
    );
    if ("unavailable" in untracked) return untracked;
    // ls-files lists a nested repository with a trailing slash; its diff path has none.
    const paths = splitNullSeparatedGitStdoutPaths(untracked).filter(
      (candidate) =>
        onlyPath === undefined || candidate === onlyPath || candidate === `${onlyPath}/`,
    );
    if (paths.length === 0) return { env: undefined, omitted: false };
    if (paths.length > REVIEW_UNTRACKED_MAX_FILES)
      return { unavailable: "Too many untracked files to count." };
    const index = yield* prepareReviewIndex(
      cwd,
      paths,
      allowPartial,
      knownIndexPath,
      isolated,
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.prepareReviewIndex",
              cwd,
              command: "git diff",
              detail: "Could not prepare the review index.",
              cause,
            }),
          ),
      }),
    );
    if (index.omitted && !allowPartial)
      return { unavailable: "Untracked files are too large to count." };
    return index;
  });
  const prepareUntrackedReviewIndex = (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath?: string,
  ) =>
    prepareUntrackedReviewIndexOrReason(cwd, pathArgs, onlyPath, true).pipe(
      Effect.map((result) => ("unavailable" in result ? null : result)),
    );

  const resolveReviewMergeBase = Effect.fn("resolveReviewMergeBase")(function* (
    cwd: string,
    branch: string | null,
    explicitBaseRef?: string,
  ) {
    const base =
      explicitBaseRef !== undefined
        ? ((yield* resolveComparisonBaseRef(cwd, explicitBaseRef)) ?? {
            baseRef: explicitBaseRef,
            comparisonRef:
              !explicitBaseRef.startsWith("refs/") && (yield* branchExists(cwd, explicitBaseRef))
                ? `refs/heads/${explicitBaseRef}`
                : explicitBaseRef,
          })
        : branch
          ? yield* resolveBaseBranchForNoUpstream(cwd, branch, {
              allowRemoteOfCurrent: true,
            }).pipe(Effect.orElseSucceed(() => null))
          : null;
    if (base === null) return { baseRef: null, mergeBase: "HEAD" };
    const { baseRef, comparisonRef } = base;
    const args = ["merge-base", "--end-of-options", comparisonRef, "HEAD"];
    const result = yield* executeGit("GitVcsDriver.resolveReviewMergeBase", cwd, args, {
      allowNonZeroExit: true,
    });
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBase.length === 0) {
      const head = yield* executeGit(
        "GitVcsDriver.resolveReviewMergeBase.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (explicitBaseRef === undefined && head.exitCode !== 0) {
        return { baseRef: null, mergeBase: "HEAD" };
      }
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.resolveReviewMergeBase", cwd, args }),
        detail: `Could not find a common commit between '${baseRef}' and HEAD.`,
        exitCode: result.exitCode,
      });
    }
    return { baseRef, mergeBase };
  });

  const readBranchChangeTotals = Effect.fn("readBranchChangeTotals")(function* (
    cwd: string,
    branch: string | null,
    options?: {
      readonly untrackedRoots: ReadonlyArray<string>;
      readonly headOid: string | null;
      readonly indexPath?: string;
    },
  ) {
    const resolved = yield* resolveReviewMergeBase(cwd, branch);
    // A rename after `git status` read HEAD moves the base config away, so the base was guessed.
    const { baseRef, mergeBase } =
      branch === null || (yield* branchExists(cwd, branch))
        ? resolved
        : { baseRef: null, mergeBase: "HEAD" };
    // A moved HEAD or merge base skips the backoff and diffs again.
    const diffKey = options?.headOid ? `${options.headOid}\0${mergeBase}` : null;
    const diffFailure = branchTotalsDiffFailures.get(cwd);
    if (
      diffFailure !== undefined &&
      diffFailure.key === diffKey &&
      (yield* Clock.currentTimeMillis) < diffFailure.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: diffFailure.detail,
      });
    }
    const roots = options?.untrackedRoots ?? [];
    // Bound pathspec matching work and stay below Windows' command-line limit.
    const pathspecs =
      roots.length <= 128 && roots.reduce((length, root) => length + root.length + 16, 0) < 8_000
        ? roots.map((root) => `:(top,literal)${root}`)
        : [];
    // Changed untracked roots skip the backoff and scan again.
    const rootsKey = roots.join("\0");
    const remembered = untrackedTotalsFailures.get(cwd);
    if (
      remembered !== undefined &&
      remembered.roots === rootsKey &&
      (yield* Clock.currentTimeMillis) < remembered.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: remembered.detail,
      });
    }
    // Status always lists untracked files, so no roots means there are none to scan.
    const untracked =
      roots.length === 0
        ? { env: undefined, omitted: false }
        : yield* prepareUntrackedReviewIndexOrReason(
            cwd,
            pathspecs,
            undefined,
            false,
            options?.indexPath,
          );
    if ("unavailable" in untracked) {
      const count = remembered?.roots === rootsKey ? remembered.count + 1 : 1;
      untrackedTotalsFailures.delete(cwd);
      untrackedTotalsFailures.set(cwd, {
        roots: rootsKey,
        count,
        retryAt:
          (yield* Clock.currentTimeMillis) +
          Math.min(UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1), UNTRACKED_TOTALS_RETRY_MAX_MS),
        detail: untracked.unavailable,
      });
      if (untrackedTotalsFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        const oldestKey = untrackedTotalsFailures.keys().next().value;
        if (oldestKey !== undefined) untrackedTotalsFailures.delete(oldestKey);
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: untracked.unavailable,
      });
    }
    untrackedTotalsFailures.delete(cwd);
    const readNumstat = (ref: string) =>
      executeGit(
        "GitVcsDriver.readBranchChangeTotals",
        cwd,
        // Plumbing: porcelain diff refreshes and rewrites the real index, taking index.lock.
        ["diff-index", "-M", "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env: untracked.env,
        },
      );
    let result = yield* readNumstat(mergeBase).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (diffKey === null) return;
          const count = diffFailure?.key === diffKey ? diffFailure.count + 1 : 1;
          branchTotalsDiffFailures.delete(cwd);
          branchTotalsDiffFailures.set(cwd, {
            key: diffKey,
            count,
            retryAt:
              (yield* Clock.currentTimeMillis) +
              Math.min(
                UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1),
                UNTRACKED_TOTALS_RETRY_MAX_MS,
              ),
            detail: error.detail,
          });
          if (branchTotalsDiffFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
            const oldestKey = branchTotalsDiffFailures.keys().next().value;
            if (oldestKey !== undefined) branchTotalsDiffFailures.delete(oldestKey);
          }
        }),
      ),
    );
    branchTotalsDiffFailures.delete(cwd);
    if (result.exitCode !== 0 && mergeBase === "HEAD" && isUnbornHeadStderr(result.stderr)) {
      result = yield* readNumstat(yield* readEmptyTreeHash(cwd));
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: "Could not read Changes totals.",
        exitCode: result.exitCode,
      });
    }
    let insertions = 0;
    let deletions = 0;
    for (const file of parseReviewNumstat(result.stdout)) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return { baseRef, insertions, deletions };
  }, Effect.scoped);

  const reviewCommitError = (cwd: string, detail: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.reviewCommit",
      command: "git cat-file",
      cwd,
      detail,
    });

  const resolveReviewCommit = Effect.fn("resolveReviewCommit")(function* (
    cwd: string,
    sha: string,
  ) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    const present = yield* executeGit(
      "GitVcsDriver.reviewCommit.present",
      cwd,
      ["cat-file", "-e", `${sha}^{commit}`],
      { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
    );
    if (present.exitCode !== 0) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    // The raw object keeps the parents a shallow clone grafts away, so a boundary is not a root.
    const object = yield* runGitStdout("GitVcsDriver.reviewCommit.parents", cwd, [
      "cat-file",
      "commit",
      sha,
    ]);
    const secondLine = object.split("\n", 2)[1];
    const firstParent = secondLine?.startsWith("parent ") ? secondLine.slice(7) : undefined;
    if (firstParent !== undefined) {
      const parent = yield* executeGit(
        "GitVcsDriver.reviewCommit.parent",
        cwd,
        ["cat-file", "-e", `${firstParent}^{commit}`],
        { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
      );
      if (parent.exitCode !== 0) {
        return yield* reviewCommitError(cwd, "Selected commit's parent is not available locally.");
      }
    }
    return { sha: sha.toLowerCase(), parent: firstParent ?? (yield* readEmptyTreeHash(cwd)) };
  });

  const readReviewCommitMessage = Effect.fn("GitVcsDriver.readReviewCommitMessage")(function* (
    cwd: string,
    sha: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.readReviewCommitMessage",
      cwd,
      ["show", "-s", "--no-notes", "--no-show-signature", "--format=%s", sha],
      { maxOutputBytes: 8_192, appendTruncationMarker: true },
    );
    const endOfSubject = result.stdout.indexOf("\n");
    return {
      subject: truncateReviewSubject(
        result.stdout.slice(0, endOfSubject < 0 ? undefined : endOfSubject),
      ),
    };
  });

  const getReviewBranchCommits = Effect.fn("getReviewBranchCommits")(function* (
    input: ReviewBranchCommitsInput,
  ) {
    const repository = yield* resolveReviewRepository(input.cwd, true);
    if (!repository?.worktreeRoot) return { commits: [], truncated: false };
    const cwd = repository.worktreeRoot;
    const head = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits.head",
      cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { allowNonZeroExit: true },
    );
    if (head.exitCode !== 0) {
      if (head.exitCode === 1 && head.stderr.trim() === "") {
        return { commits: [], truncated: false };
      }
      return yield* reviewCommitError(cwd, "Could not resolve the current branch commit.");
    }
    const { mergeBase } = yield* resolveReviewMergeBase(
      cwd,
      repository.currentBranch,
      input.baseRef,
    );
    const result = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits",
      cwd,
      [
        "log",
        "-z",
        "--no-notes",
        "--no-show-signature",
        "--format=%H%x00%s%x00%cI",
        `--max-count=${REVIEW_BRANCH_COMMIT_LIMIT + 1}`,
        `${mergeBase}..HEAD`,
      ],
      {
        maxOutputBytes: REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );
    if (!result.stdoutTruncated && result.stdout.length > 0 && !result.stdout.endsWith("\0")) {
      return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
    }
    const fields = result.stdout.split("\0");
    const completeFieldCount = fields.length - 1;
    const commits: Array<{ sha: string; subject: string; committedAt: string }> = [];
    for (
      let index = 0;
      index + 2 < completeFieldCount && commits.length <= REVIEW_BRANCH_COMMIT_LIMIT;
      index += 3
    ) {
      const sha = fields[index];
      const subject = fields[index + 1];
      const committedAt = fields[index + 2];
      if (
        !sha ||
        subject === undefined ||
        !committedAt ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)
      ) {
        return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
      }
      commits.push({ sha, subject: truncateReviewSubject(subject), committedAt });
    }
    if (result.stdoutTruncated && commits.length === 0) {
      return yield* reviewCommitError(cwd, "Branch commit metadata exceeds the response limit.");
    }
    return {
      commits: commits.slice(0, REVIEW_BRANCH_COMMIT_LIMIT),
      truncated: result.stdoutTruncated || commits.length > REVIEW_BRANCH_COMMIT_LIMIT,
    };
  });

  type ReviewTrackedDiff = {
    readonly stdout: string;
    readonly stdoutTruncated: boolean;
    readonly files: ReadonlyArray<ReviewDiffFileStat>;
  };
  // A trackedOnly read, kept by its completionToken so the complete read that follows it adds
  // only the untracked files. Taken once, so a later complete read always reads fresh.
  const trackedReviewPreviews = new Map<
    string,
    {
      readonly key: string;
      readonly expiresAt: number;
      readonly repository: { readonly worktreeRoot: string; readonly currentBranch: string | null };
      readonly review: { readonly baseRef: string | null; readonly mergeBase: string | null };
      readonly dirty: ReviewTrackedDiff;
      readonly base: ReviewTrackedDiff;
    }
  >();
  const trackedReviewPreviewKey = (input: ReviewDiffPreviewInput) =>
    JSON.stringify([
      input.cwd,
      input.baseRef ?? null,
      input.sourceKind ?? null,
      input.ignoreWhitespace === true,
      input.metadataOnly === true,
    ]);
  const takeTrackedReviewPreview = Effect.fn("takeTrackedReviewPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    if (input.completionToken === undefined || input.trackedOnly) return undefined;
    const entry = trackedReviewPreviews.get(input.completionToken);
    if (entry === undefined) return undefined;
    trackedReviewPreviews.delete(input.completionToken);
    if (entry.key !== trackedReviewPreviewKey(input)) return undefined;
    if ((yield* Clock.currentTimeMillis) > entry.expiresAt) return undefined;
    return entry;
  });

  const getReviewDiffPreview = Effect.fn("getReviewDiffPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    const pathArgs = input.file
      ? [input.file.path, ...(input.file.previousPath ? [input.file.previousPath] : [])].map(
          (path) => `:(top,literal)${path}`,
        )
      : [];
    const patchLimit = input.file
      ? REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES
      : REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES;
    if (
      input.sourceKind !== undefined &&
      input.file &&
      input.file.sourceKind !== input.sourceKind
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview",
        command: "git diff",
        cwd: input.cwd,
        detail: "Review source selectors must agree.",
      });
    }
    const sourceKind = input.file?.sourceKind ?? input.sourceKind;
    const previewMergeBase =
      input.file?.sourceKind === "branch-range" ? input.mergeBase : undefined;
    const needsCurrentBranch =
      input.commitSha === undefined &&
      input.file?.sourceKind !== "commit" &&
      sourceKind !== "working-tree" &&
      previewMergeBase === undefined;
    const reusesTracked = input.file === undefined && input.commitSha === undefined;
    const tracked = reusesTracked ? yield* takeTrackedReviewPreview(input) : undefined;
    const repository =
      tracked?.repository ??
      (yield* resolveReviewRepository(input.cwd, needsCurrentBranch).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      ));
    if (!repository?.worktreeRoot) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const cwd = repository.worktreeRoot;
    const hashDiff = (diff: string, files: ReadonlyArray<ReviewDiffFileStat>) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(JSON.stringify([diff, files]))).pipe(
        Effect.map(Hex.encode),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.getReviewDiffPreview.hash",
              command: "crypto.digest SHA-256",
              cwd,
              detail: "Failed to hash review diff.",
              cause,
            }),
        ),
      );
    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (!input.commitSha || (input.file && input.file.sourceKind !== "commit")) {
        return yield* reviewCommitError(cwd, "Selected commit request is invalid.");
      }
      const commit = yield* resolveReviewCommit(cwd, input.commitSha);
      const { subject } = yield* readReviewCommitMessage(cwd, commit.sha);
      const diffArgs = [
        ...REVIEW_DIFF_ARGS,
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
      ];
      const stat = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.commitStat",
        cwd,
        [...diffArgs, "--raw", "--numstat", "-z", commit.parent, commit.sha, "--", ...pathArgs],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
      const files = parseReviewNumstat(stat.stdout);
      const patch =
        input.metadataOnly && !input.file
          ? { stdout: "", stdoutTruncated: false }
          : yield* executeGit(
              "GitVcsDriver.getReviewDiffPreview.commitPatch",
              cwd,
              [...diffArgs, "--patch", commit.parent, commit.sha, "--", ...pathArgs],
              { maxOutputBytes: patchLimit, appendTruncationMarker: true },
            );
      const diffHash = yield* hashDiff(patch.stdout, files);
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [
          {
            id: commit.sha,
            kind: "commit" as const,
            title: `Commit ${commit.sha.slice(0, 7)}`,
            ...(subject.trim() ? { commitSubject: subject.trim() } : {}),
            baseRef: commit.parent,
            headRef: commit.sha,
            diff: patch.stdout,
            files,
            diffHash,
            truncated: patch.stdoutTruncated,
            ...(input.metadataOnly && !input.file ? { patchesDeferred: true } : {}),
          },
        ],
      };
    }

    const dirtyRef = sourceKind === "branch-range" ? null : "HEAD";
    const review =
      tracked?.review ??
      (sourceKind === "working-tree"
        ? { baseRef: input.baseRef ?? null, mergeBase: null }
        : previewMergeBase !== undefined
          ? { baseRef: input.baseRef ?? null, mergeBase: previewMergeBase }
          : yield* resolveReviewMergeBase(cwd, repository.currentBranch, input.baseRef));

    const diffArgs = [
      ...REVIEW_DIFF_ARGS,
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
    ];
    const readStats = Effect.fn("GitVcsDriver.getReviewDiffPreview.stat")(function* (
      ref: string,
      env?: NodeJS.ProcessEnv,
    ) {
      const args = [...diffArgs, "--raw", "--numstat", "-z"];
      const result = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        [...args, ref, "--", ...pathArgs],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
      );
      if (result.exitCode === 0) return { ref, files: parseReviewNumstat(result.stdout) };
      if (ref === "HEAD" && isUnbornHeadStderr(result.stderr)) {
        const emptyTree = yield* readEmptyTreeHash(cwd);
        const stdout = yield* runGitStdoutWithOptions(
          "GitVcsDriver.getReviewDiffPreview.unbornStat",
          cwd,
          [...args, emptyTree, "--", ...pathArgs],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
        );
        return { ref: emptyTree, files: parseReviewNumstat(stdout) };
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        command: "git diff --numstat",
        detail: "Could not read complete diff statistics.",
        exitCode: result.exitCode,
      });
    });
    // A file the preview did not list as new is stat-ed against the real index first. `git diff`
    // lists an indexed path as anything but deleted, and `ls-files --others` never lists one.
    const indexedRef =
      input.file && !input.trackedOnly && input.file.changeType && input.file.changeType !== "new"
        ? (dirtyRef ?? review.mergeBase)
        : null;
    const indexedStat = indexedRef === null ? undefined : yield* readStats(indexedRef);
    const indexed =
      indexedStat?.files.some(
        (file) =>
          file.path === input.file?.path &&
          file.changeType !== undefined &&
          file.changeType !== "deleted",
      ) === true;
    const readTrackedDiff = Effect.fn("GitVcsDriver.getReviewDiffPreview.tracked")(function* (
      ref: string | null,
      env?: NodeJS.ProcessEnv,
      metadataOnly = false,
    ) {
      if (ref === null) return { stdout: "", stdoutTruncated: false, files: [] };
      const stat =
        env === undefined && ref === indexedRef && indexedStat !== undefined
          ? indexedStat
          : yield* readStats(ref, env);
      if (metadataOnly || stat.files.length === 0) {
        return { stdout: "", stdoutTruncated: false, files: stat.files };
      }
      const patch = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.patch",
        cwd,
        [...diffArgs, "--patch", stat.ref, "--", ...pathArgs],
        { maxOutputBytes: patchLimit, appendTruncationMarker: true, env },
      );
      return { ...patch, files: stat.files };
    });
    const [dirtyTrackedResult, baseResult] = yield* Effect.gen(function* () {
      const untracked =
        input.trackedOnly || indexed
          ? { env: undefined, omitted: false }
          : yield* prepareUntrackedReviewIndex(cwd, pathArgs, input.file?.path);
      // Untracked files left out make the file list partial, so the bounded patch is sent instead.
      const complete = untracked !== null && !untracked.omitted;
      // With no untracked files to add, the tracked read already is the complete diff.
      if (tracked !== undefined && complete && untracked.env === undefined) {
        return [tracked.dirty, tracked.base] as const;
      }
      const metadataOnly = input.metadataOnly === true && !input.file && complete;
      const [dirty, base] =
        review.mergeBase === dirtyRef
          ? yield* readTrackedDiff(dirtyRef, untracked?.env, metadataOnly).pipe(
              Effect.map((result) => [result, result] as const),
            )
          : yield* Effect.all(
              [
                readTrackedDiff(dirtyRef, untracked?.env, metadataOnly),
                readTrackedDiff(review.mergeBase, untracked?.env, metadataOnly),
              ],
              { concurrency: 2 },
            );
      if (complete) return [dirty, base] as const;
      const incomplete = (ref: string | null, result: typeof dirty) =>
        ref === null ? result : { ...result, files: undefined, stdoutTruncated: true };
      return [incomplete(dirtyRef, dirty), incomplete(review.mergeBase, base)] as const;
    }).pipe(Effect.scoped);
    let completionToken: string | undefined;
    if (input.trackedOnly && reusesTracked && dirtyTrackedResult.files && baseResult.files) {
      completionToken = yield* random.uuidV4();
      trackedReviewPreviews.set(completionToken, {
        key: trackedReviewPreviewKey(input),
        expiresAt: (yield* Clock.currentTimeMillis) + REVIEW_TRACKED_PREVIEW_TTL_MS,
        repository,
        review,
        dirty: { ...dirtyTrackedResult, files: dirtyTrackedResult.files },
        base: { ...baseResult, files: baseResult.files },
      });
      if (trackedReviewPreviews.size > REVIEW_TRACKED_PREVIEW_CAPACITY) {
        const oldestKey = trackedReviewPreviews.keys().next().value;
        if (oldestKey !== undefined) trackedReviewPreviews.delete(oldestKey);
      }
    }
    const dirtyFiles = dirtyTrackedResult.files;
    const baseFiles = baseResult.files;
    const dirtyDiff = dirtyTrackedResult.stdout;
    const baseDiff = baseResult.stdout;
    const [dirtyDiffHash, baseDiffHash] = yield* Effect.all([
      hashDiff(dirtyDiff, dirtyFiles ?? []),
      hashDiff(baseDiff, baseFiles ?? []),
    ]);

    const sources: ReviewDiffPreviewSource[] = [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Uncommitted",
        baseRef: "HEAD",
        headRef: null,
        diff: dirtyDiff,
        ...(dirtyFiles === undefined ? {} : { files: dirtyFiles }),
        diffHash: dirtyDiffHash,
        truncated: dirtyTrackedResult.stdoutTruncated,
        ...(input.metadataOnly && !input.file && dirtyFiles !== undefined
          ? { patchesDeferred: true }
          : {}),
      },
      {
        id: "branch-range",
        kind: "branch-range",
        title: review.baseRef ? `Changes vs ${review.baseRef}` : "Changes",
        baseRef: review.baseRef,
        headRef: repository.currentBranch ?? "HEAD",
        ...(review.mergeBase === null ? {} : { mergeBase: review.mergeBase }),
        diff: baseDiff,
        ...(baseFiles === undefined ? {} : { files: baseFiles }),
        diffHash: baseDiffHash,
        truncated: baseResult.stdoutTruncated,
        ...(input.metadataOnly && !input.file && baseFiles !== undefined
          ? { patchesDeferred: true }
          : {}),
      },
    ];

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources: input.sourceKind
        ? sources.filter((source) => source.kind === input.sourceKind)
        : sources,
      ...(input.trackedOnly ? { incomplete: true } : {}),
      ...(completionToken === undefined ? {} : { completionToken }),
    };
  });

  const reviewDiffFileError = (
    input: ReviewDiffFileContentsInput,
    detail: string,
    cause?: unknown,
  ) =>
    new GitCommandError({
      operation: "GitVcsDriver.getReviewDiffFileContents",
      command: "git",
      cwd: input.cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const isPathWithinRoot = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const readReviewFileAtRevision = Effect.fn("readReviewFileAtRevision")(function* (
    input: ReviewDiffFileContentsInput,
    revision: string,
    relativePath: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.revision",
      input.cwd,
      ["show", "--end-of-options", `${revision}:${relativePath}`],
      { maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES },
    );
    if (result.stdout.includes("\0")) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${relativePath}'.`);
    }
    return result.stdout;
  });

  const readWorkingTreeReviewFile = Effect.fn("readWorkingTreeReviewFile")(function* (
    input: ReviewDiffFileContentsInput,
    repositoryRoot: string,
  ) {
    const fileError = (stage: string, detail: string, cause?: unknown) =>
      new GitCommandError({
        operation: `GitVcsDriver.getReviewDiffFileContents.workingTree.${stage}`,
        command: stage,
        cwd: input.cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const requestedPath = path.resolve(repositoryRoot, input.newPath);
    if (!isPathWithinRoot(repositoryRoot, requestedPath)) {
      return yield* fileError(
        "path.resolve",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }

    const [realRepositoryRoot, realTarget] = yield* Effect.all([
      fileSystem.realPath(repositoryRoot),
      fileSystem.realPath(requestedPath),
    ]).pipe(
      Effect.mapError((cause) =>
        fileError("fs.realPath", `Could not resolve diff file '${input.newPath}'.`, cause),
      ),
    );
    if (!isPathWithinRoot(realRepositoryRoot, realTarget)) {
      return yield* fileError(
        "fs.realPath",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }
    if (yield* isServerInternalPath(realTarget)) {
      return yield* fileError("fs.realPath", `Diff file '${input.newPath}' is not available.`);
    }

    const info = yield* fileSystem
      .stat(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.stat", `Could not inspect diff file '${input.newPath}'.`, cause),
        ),
      );
    if (info.type !== "File") {
      return yield* fileError("fs.stat", `Diff path '${input.newPath}' is not a file.`);
    }
    if (info.size > BigInt(REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES)) {
      return yield* fileError(
        "fs.stat",
        `Diff file '${input.newPath}' exceeds the 1 MB expansion limit.`,
      );
    }

    const bytes = yield* fileSystem
      .readFile(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.readFile", `Could not read diff file '${input.newPath}'.`, cause),
        ),
      );
    if (bytes.includes(0)) {
      return yield* fileError("fs.readFile", `Cannot expand binary file '${input.newPath}'.`);
    }
    const contents = decodeGitText(bytes);
    if (!contents.includes("$Id:")) return contents;
    const collapsed = contents.replace(GIT_IDENT_KEYWORD, () => "$Id$");
    if (collapsed === contents) return contents;
    // check-attr reports both boolean ident and literal ident=set as "set".
    const attribute = yield* runGitStdout(
      "GitVcsDriver.getReviewDiffFileContents.workingTree.ident",
      repositoryRoot,
      ["check-attr", "-z", "ident", "filter", "--", input.newPath],
    );
    const attributes = attribute.split("\0");
    if (attributes[2] !== "set" || attributes[5] !== "unspecified") return contents;

    // Literal filter=unspecified is indistinguishable from an absent filter in check-attr.
    const filters = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.workingTree.filters",
      repositoryRoot,
      ["config", "--name-only", "--get-regexp", "^filter\\.unspecified\\."],
      { allowNonZeroExit: true },
    );
    if (filters.exitCode !== 1 || filters.stdout.length > 0) return contents;
    // Probe a nonoverlapping keyword so ident conversion runs once on the actual file.
    const [canonicalHash, collapsedHash] = yield* Effect.all([
      runGitStdoutWithOptions(
        "GitVcsDriver.getReviewDiffFileContents.workingTree.canonicalHash",
        repositoryRoot,
        ["hash-object", "--stdin", `--path=${input.newPath}`],
        { stdin: "$Id: probe $" },
      ),
      runGitStdoutWithOptions(
        "GitVcsDriver.getReviewDiffFileContents.workingTree.collapsedHash",
        repositoryRoot,
        ["hash-object", "--stdin", `--path=${input.newPath}`],
        { stdin: "$Id$" },
      ),
    ]);
    return canonicalHash === collapsedHash ? collapsed : contents;
  });

  const getReviewDiffFileContents = Effect.fn("getReviewDiffFileContents")(function* (
    input: ReviewDiffFileContentsInput,
  ) {
    const repositoryRoot = yield* runGitStdout(
      "GitVcsDriver.getReviewDiffFileContents.repositoryRoot",
      input.cwd,
      ["rev-parse", "--show-toplevel"],
    ).pipe(Effect.map((value) => value.replace(/\n$/, "")));
    if (repositoryRoot.length === 0) {
      return yield* reviewDiffFileError(input, "Could not resolve the Git repository root.");
    }
    if (input.sourceKind === "commit") {
      if (!input.headRef) {
        return yield* reviewDiffFileError(input, "Selected commit is no longer available.");
      }
      const commit = yield* resolveReviewCommit(input.cwd, input.headRef);
      if (input.baseRef !== commit.parent) {
        return yield* reviewDiffFileError(
          input,
          "Selected commit changed. Refresh the comparison.",
        );
      }
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.parent, input.oldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.sha, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
    const oldRevision =
      input.sourceKind === "working-tree"
        ? (input.baseRef ?? "HEAD")
        : (yield* resolveReviewMergeBase(input.cwd, null, input.baseRef ?? undefined)).mergeBase;
    const [oldContents, newContents] = yield* Effect.all(
      [
        input.changeType === "new"
          ? Effect.succeed("")
          : readReviewFileAtRevision(input, oldRevision, input.oldPath),
        input.changeType === "deleted"
          ? Effect.succeed("")
          : readWorkingTreeReviewFile(input, repositoryRoot),
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

  return {
    readBranchChangeTotals,
    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,
  };
};

export type GitReviewOps = ReturnType<typeof makeGitReviewOps>;
