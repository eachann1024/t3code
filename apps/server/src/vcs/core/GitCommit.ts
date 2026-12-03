import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitCommandError } from "@t3tools/contracts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { REVIEW_METADATA_MAX_OUTPUT_BYTES } from "./GitOutput.ts";
import type { GitRepositoryOps } from "./GitRepository.ts";

const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;

// Parses "git version 2.24.3 (Apple Git-128)" or "git version 2.45.1.windows.1".
const gitSupportsPathspecFromFile = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 25);
};

export const makeGitCommitOps = ({
  executeGit,
  fileSystem,
  path,
  privateObjectDirectoryEnv,
  readEmptyTreeHash,
  runGit,
  runGitStdout,
  runGitStdoutWithOptions,
  gitNothingToCommitError,
}: Pick<
  GitRepositoryOps,
  | "executeGit"
  | "privateObjectDirectoryEnv"
  | "readEmptyTreeHash"
  | "runGit"
  | "runGitStdout"
  | "runGitStdoutWithOptions"
> & {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly gitNothingToCommitError: typeof GitVcsDriver.GitNothingToCommitError;
}) => {
  // git add takes --pathspec-from-file from Git 2.25; older Git keeps the argument form.
  let pathspecFromFileSupported: boolean | undefined;
  const supportsPathspecFromFile = Effect.fn("GitVcsDriver.supportsPathspecFromFile")(function* (
    cwd: string,
  ) {
    if (pathspecFromFileSupported !== undefined) return pathspecFromFileSupported;
    const version = yield* executeGit("GitVcsDriver.version", cwd, ["version"]).pipe(Effect.option);
    if (Option.isNone(version)) return false;
    pathspecFromFileSupported = gitSupportsPathspecFromFile(version.value.stdout);
    return pathspecFromFileSupported;
  });

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) {
    const config = env
      ? ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"]
      : [];
    let preserveUnselectedConflicts = false;
    if (filePaths && filePaths.length > 0) {
      if (env) {
        const head = yield* executeGit(
          "GitVcsDriver.prepareCommitContext.head",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Even with GIT_INDEX_FILE, reset clears the repository's merge state.
        yield* runGit(
          "GitVcsDriver.prepareCommitContext.readTree",
          cwd,
          [...config, "read-tree", ...(head.exitCode === 0 ? ["HEAD"] : ["--empty"])],
          { env },
        );
      } else {
        const inProgressHeads = [
          { head: "MERGE_HEAD", operation: "merge" },
          { head: "CHERRY_PICK_HEAD", operation: "cherry-pick" },
          { head: "REVERT_HEAD", operation: "revert" },
          // A conflicted multi-commit `cherry-pick --no-commit` writes only the sequencer; reset
          // would clear its unmerged entries, so `--continue` would walk past the conflict.
          { head: "sequencer", operation: "cherry-pick or revert" },
        ] as const;
        const headPaths = yield* runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
          "rev-parse",
          ...inProgressHeads.flatMap(({ head }) => ["--git-path", head]),
        ]);
        const resolvedHeadPaths = headPaths.trim().split("\n");
        // Git's relative paths use the physical cwd, even when the project uses a symlink.
        const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        // Reftable keeps CHERRY_PICK_HEAD and REVERT_HEAD as refs with no file under .git. A
        // same-named branch resolves to its full name; an ambiguity warning would blank stdout.
        const operationRefs = new Set<string>(["CHERRY_PICK_HEAD", "REVERT_HEAD"]);
        const isOperationRef = (head: string) =>
          runGitStdout(
            "GitVcsDriver.commit.operationRef",
            cwd,
            [
              "-c",
              "core.warnAmbiguousRefs=false",
              "rev-parse",
              "--verify",
              "--quiet",
              "--symbolic-full-name",
              head,
            ],
            true,
          ).pipe(Effect.map((ref) => ref.trim() === head));
        const inProgress = yield* Effect.findFirst(inProgressHeads, ({ head }, index) =>
          fileSystem.exists(path.resolve(physicalCwd, resolvedHeadPaths[index] ?? "")).pipe(
            Effect.filterOrElse(
              (exists) => exists || !operationRefs.has(head),
              () => isOperationRef(head),
            ),
          ),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "GitVcsDriver.commit.mergeHead",
                command: "git commit",
                cwd,
                detail: "Could not check whether a merge, cherry-pick or revert is in progress.",
                cause,
              }),
          ),
        );
        // Like git commit --only, reject partial commits before reset can discard their state.
        if (Option.isSome(inProgress)) {
          const { operation } = inProgress.value;
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit selected files during a ${operation}. Commit all files to finish the ${operation}.`,
          });
        }
        const selectedFiles = new Set(filePaths);
        const unmergedPaths = yield* runGitStdoutWithOptions(
          "GitVcsDriver.commit.unmergedPaths",
          cwd,
          ["-c", "diff.relative=false", "diff", "--cached", "--name-only", "--diff-filter=U", "-z"],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        );
        // Reset drops every conflict stage, so keep the index while unselected files are conflicted.
        preserveUnselectedConflicts = unmergedPaths
          .split("\0")
          .some((file) => file.length > 0 && !selectedFiles.has(file));
        if (!preserveUnselectedConflicts) {
          yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset", "--quiet"]);
        }
      }
      // Status paths are repository-relative, while cwd can be a subdirectory.
      const pathspecs = filePaths.map((file) => `:(top,literal)${file}`);
      const fromStdin = yield* supportsPathspecFromFile(cwd);
      yield* runGit(
        "GitVcsDriver.commit.addSelected",
        cwd,
        fromStdin
          ? [...config, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"]
          : [...config, "add", "-A", "--", ...pathspecs],
        {
          ...(env ? { env } : {}),
          ...(fromStdin ? { stdin: pathspecs.map((pathspec) => `${pathspec}\0`).join("") } : {}),
        },
      );
    } else {
      // add -A marks unmerged paths resolved, so refuse while one still has conflict markers.
      const unmergedPaths = (yield* runGitStdoutWithOptions(
        "GitVcsDriver.commit.unmergedPaths",
        cwd,
        ["-c", "diff.relative=false", "diff", "--name-only", "--diff-filter=U", "-z"],
        env ? { env } : {},
      ))
        .split("\0")
        .filter((file) => file.length > 0);
      if (unmergedPaths.length > 0) {
        const check = yield* executeGit(
          "GitVcsDriver.commit.conflictMarkers",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--check",
            "--no-color",
            "--",
            ...unmergedPaths.map((file) => `:(top,literal)${file}`),
          ],
          {
            ...(env ? { env } : {}),
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        );
        const reports = check.stdout.split("\n");
        const conflicted: string[] = [];
        let emptyTree: string | undefined;
        for (const file of unmergedPaths) {
          const markerLines = new Set(
            reports.flatMap((line) => {
              const match = line.startsWith(`${file}:`)
                ? /^(\d+): leftover conflict marker$/.exec(line.slice(file.length + 1))
                : null;
              return match ? [Number(match[1]) - 1] : [];
            }),
          );
          if (markerLines.size === 0) continue;
          emptyTree ??= yield* readEmptyTreeHash(cwd);
          // --check numbers lines after working-tree-encoding and clean filters; a diff from the
          // empty tree prints that view. Read it in full so large resolved files can still commit.
          const fileDiff = yield* runGitStdoutWithOptions(
            "GitVcsDriver.commit.conflictMarkers",
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--text",
              emptyTree,
              "--",
              `:(top,literal)${file}`,
            ],
            { ...(env ? { env } : {}), maxOutputBytes: Number.POSITIVE_INFINITY },
          ).pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  operation: "GitVcsDriver.commit.conflictMarkers",
                  command: "git commit",
                  cwd,
                  detail: `Could not check ${file} for conflict markers.`,
                  cause,
                }),
            ),
          );
          const diffLines = fileDiff.split("\n");
          const lines = diffLines
            .slice(diffLines.findIndex((line) => line.startsWith("@@")) + 1)
            .filter((line) => line.startsWith("+"))
            .map((line) => line.slice(1));
          // Git also reports a lone "=======", which is valid content such as a heading underline.
          const reported = (marker: string) =>
            lines.some((line, index) => markerLines.has(index) && line.startsWith(marker));
          if (reported("<") && reported(">")) conflicted.push(file);
        }
        if (conflicted.length > 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit with unresolved merge conflicts in ${conflicted.join(", ")}. Resolve them, then commit.`,
          });
        }
      }
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        [...config, "add", "-A"],
        env ? { env } : {},
      );
    }
    return preserveUnselectedConflicts && filePaths
      ? filePaths.map((file) => `:(top,literal)${file}`)
      : undefined;
  });

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, options) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const [indexValue = "", objectsValue = ""] = (yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.gitPaths",
            cwd,
            ["rev-parse", "--git-path", "index", "--git-path", "objects"],
          )).split("\n");
          // Git's relative paths use the physical cwd, even when the project uses a symlink.
          const physicalCwd = yield* fileSystem.realPath(cwd);
          const indexPath = path.resolve(physicalCwd, indexValue.trim());
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-commit-index-",
          });
          const tempIndexPath = path.join(directory, "index");
          // Staging writes blobs; put them in the temp directory so a draft leaves nothing behind.
          const objectDirectories = yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.alternates",
            cwd,
            ["count-objects", "-v"],
          );
          const tempObjectsPath = path.join(directory, "objects");
          yield* fileSystem.makeDirectory(tempObjectsPath);
          const env = {
            GIT_INDEX_FILE: tempIndexPath,
            ...privateObjectDirectoryEnv(
              tempObjectsPath,
              path.resolve(physicalCwd, objectsValue.trim()),
              objectDirectories,
            ),
          } satisfies NodeJS.ProcessEnv;
          const config = [
            "-c",
            "core.splitIndex=false",
            "-c",
            "splitIndex.sharedIndexExpire=never",
          ];
          if (yield* fileSystem.exists(indexPath)) {
            const { mtime } = yield* fileSystem.stat(indexPath);
            yield* fileSystem.copyFile(indexPath, tempIndexPath);
            const indexTime = Option.isSome(mtime)
              ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
              : 0;
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.expandSplitIndex",
              cwd,
              [...config, "update-index", "--no-split-index"],
              { env },
            );
          } else {
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.emptyIndex",
              cwd,
              [...config, "read-tree", "--empty"],
              { env },
            );
          }
          yield* stageCommitChanges(cwd, filePaths, env);

          const stagedSummary = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedSummary",
            cwd,
            // cwd can be a subdirectory; diff.relative would hide changes outside it.
            ["-c", "diff.relative=false", "diff", "--cached", "--name-status"],
            { env, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (stagedSummary.length === 0) {
            // Like git commit, a merge resolved to HEAD's tree still records its merge commit.
            const mergeHeadPath = yield* runGitStdout(
              "GitVcsDriver.prepareCommitContext.mergeHead",
              cwd,
              ["rev-parse", "--git-path", "MERGE_HEAD"],
            );
            if (!(yield* fileSystem.exists(path.resolve(physicalCwd, mergeHeadPath.trim())))) {
              return null;
            }
          }

          // A user-supplied message needs change detection, but no patch for generation.
          if (options?.includePatch === false) return { stagedSummary, stagedPatch: "" };

          const stagedPatch = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--cached",
              "--patch",
              "--minimal",
            ],
            {
              env,
              maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          );

          return {
            stagedSummary,
            stagedPatch,
          };
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.prepareCommitContext",
              command: "git",
              cwd,
              detail: "Failed to prepare the temporary commit index.",
              cause,
            }),
        }),
      );
    });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    const diffCached = [
      "-c",
      "diff.relative=false",
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
    ];
    if (options?.stage?.unverified) {
      const indexMatchesHead =
        (yield* executeGit("GitVcsDriver.commit.indexChanges", cwd, [...diffCached, "--quiet"], {
          allowNonZeroExit: true,
        })).exitCode === 0;
      // Staging an empty result would overwrite what is already staged, so check a scratch index.
      if (
        !indexMatchesHead &&
        (yield* prepareCommitContext(cwd, options.stage.filePaths, { includePatch: false })) ===
          null
      ) {
        return yield* new gitNothingToCommitError({
          operation: "GitVcsDriver.commit",
          cwd,
          detail: "Staging found no changes.",
        });
      }
    }
    const partialCommitPaths =
      options?.stage !== undefined
        ? yield* stageCommitChanges(cwd, options.stage.filePaths)
        : undefined;
    // Preserved unselected conflicts always show as index changes, so only selected paths count.
    const selectedPaths = partialCommitPaths && new Set(options?.stage?.filePaths);
    const hasStagedChanges = selectedPaths
      ? (yield* runGitStdoutWithOptions(
          "GitVcsDriver.commit.stagedChanges",
          cwd,
          [...diffCached, "--no-renames", "--name-only", "-z"],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        ))
          .split("\0")
          .some((file) => file.length > 0 && selectedPaths.has(file))
      : (yield* executeGit("GitVcsDriver.commit.stagedChanges", cwd, [...diffCached, "--quiet"], {
          allowNonZeroExit: true,
        })).exitCode !== 0;
    if (!hasStagedChanges) {
      // Like git commit, a merge resolved to HEAD's tree still records its merge commit.
      const mergeHeadPath = yield* runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
        "rev-parse",
        "--git-path",
        "MERGE_HEAD",
      ]);
      const merging = yield* fileSystem.realPath(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
        Effect.flatMap((physicalCwd) =>
          fileSystem.exists(path.resolve(physicalCwd, mergeHeadPath.trim())),
        ),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.commit.mergeHead",
              command: "git commit",
              cwd,
              detail: "Could not check whether a merge is in progress.",
              cause,
            }),
        ),
      );
      if (!merging) {
        return yield* new gitNothingToCommitError({
          operation: "GitVcsDriver.commit",
          cwd,
          detail: "Staging found no changes.",
        });
      }
    }
    const args = ["commit", "-m", subject];
    const trimmedBody = body.trim();
    if (trimmedBody.length > 0) {
      args.push("-m", trimmedBody);
    }
    const onlyFromStdin = partialCommitPaths ? yield* supportsPathspecFromFile(cwd) : false;
    const onlyPathspecArgs = onlyFromStdin
      ? ["--pathspec-from-file=-", "--pathspec-file-nul"]
      : ["--", ...(partialCommitPaths ?? [])];
    const onlyPathspecStdin =
      partialCommitPaths && onlyFromStdin
        ? { stdin: partialCommitPaths.map((pathspec) => `${pathspec}\0`).join("") }
        : {};
    if (partialCommitPaths) {
      args.push("--only", ...onlyPathspecArgs);
    }
    const progress =
      options?.progress?.onOutputLine === undefined
        ? options?.progress
        : {
            ...options.progress,
            onStdoutLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ?? Effect.void,
            onStderrLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ?? Effect.void,
          };
    yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
      maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      ...onlyPathspecStdin,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(progress ? { progress } : {}),
    }).pipe(Effect.asVoid);
    if (partialCommitPaths) {
      // --only runs hooks on a temporary index, so a hook's `git add` never reaches the real one.
      yield* runGit(
        "GitVcsDriver.commit.syncSelectedIndex",
        cwd,
        ["reset", "--quiet", "HEAD", ...onlyPathspecArgs],
        onlyPathspecStdin,
      );
    }
    const commitSha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
      "rev-parse",
      "HEAD",
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const readRangeContext: GitVcsDriver.GitVcsDriver["Service"]["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const commitRange = `${baseRef}..HEAD`;
    const diffRange = `${baseRef}...HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          [
            "log",
            "--oneline",
            "--no-color",
            "--no-decorate",
            "--no-show-signature",
            "--end-of-options",
            commitRange,
          ],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--stat",
            "--no-color",
            "--end-of-options",
            diffRange,
          ],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--patch",
            "--minimal",
            "--end-of-options",
            diffRange,
          ],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  return { prepareCommitContext, commit, readRangeContext };
};
