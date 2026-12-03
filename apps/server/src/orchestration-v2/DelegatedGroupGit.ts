import { type OrchestrationV2DelegatedGroupMergeState, type ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

class DelegatedGroupGitError extends Schema.TaggedError<DelegatedGroupGitError>()(
  "DelegatedGroupGitError",
  { detail: Schema.String },
) {}

type Checkout = { readonly source: string; readonly target: string };

export class DelegatedGroupGit extends Context.Service<
  DelegatedGroupGit,
  {
    readonly land: (input: {
      readonly projectId: ProjectId;
      readonly parentWorktreePath: string | null;
      readonly source: string;
      readonly skipDirty: boolean;
    }) => Effect.Effect<OrchestrationV2DelegatedGroupMergeState>;
    readonly clean: (
      projectId: ProjectId,
      source: string,
    ) => Effect.Effect<OrchestrationV2DelegatedGroupMergeState>;
  }
>()("t3/orchestration-v2/DelegatedGroupGit") {}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* TaskFolders.TaskFolders;
  const projects = yield* ProjectService.ProjectService;
  const run = Effect.fn("DelegatedGroupGit.run")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    return yield* git.execute({
      operation: "delegatedGroup.git",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: 120_000,
    });
  });
  const blocked = (detail: string): OrchestrationV2DelegatedGroupMergeState => ({
    status: "blocked",
    files: [],
    detail,
  });
  const checked = Effect.fn("DelegatedGroupGit.checked")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* run(cwd, args);
    if (result.exitCode !== 0) {
      return yield* new DelegatedGroupGitError({
        detail: (result.stderr || result.stdout).trim().slice(-1500),
      });
    }
    return result.stdout.trim();
  });
  const projectRoot = Effect.fn("DelegatedGroupGit.projectRoot")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project))
      return yield* new DelegatedGroupGitError({ detail: "Project not found." });
    return project.value.workspaceRoot;
  });
  const paths = (result: string) => result.split("\0").filter(Boolean);

  const validate = Effect.fn("DelegatedGroupGit.validate")(function* ({
    source,
    target,
  }: Checkout) {
    const sourceRoot = yield* fs.realPath(source);
    const targetRoot = yield* fs.realPath(target);
    const sourceCommon = yield* checked(source, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const sourceGit = yield* checked(source, ["rev-parse", "--absolute-git-dir"]);
    const targetCommon = yield* checked(target, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (
      sourceRoot === targetRoot ||
      sourceCommon === sourceGit ||
      sourceCommon !== targetCommon ||
      sourceRoot !== (yield* checked(source, ["rev-parse", "--show-toplevel"])) ||
      targetRoot !== (yield* checked(target, ["rev-parse", "--show-toplevel"]))
    ) {
      return yield* new DelegatedGroupGitError({
        detail: `Checkout ${source} is not an independent worktree of ${target}.`,
      });
    }
  });

  const landCheckout = Effect.fn("DelegatedGroupGit.landCheckout")(function* ({
    source,
    target,
  }: Checkout) {
    const branch = yield* checked(target, ["symbolic-ref", "HEAD"]);
    const sourceBranch = yield* run(source, ["symbolic-ref", "HEAD"]);
    if (sourceBranch.stdout.trim() === branch)
      return blocked(`The child and parent use the same branch (${branch}).`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const tip = yield* checked(target, ["rev-parse", "HEAD"]);
      const head = yield* checked(source, ["rev-parse", "HEAD"]);
      const alreadyLanded = yield* run(source, ["merge-base", "--is-ancestor", head, tip]);
      if (alreadyLanded.exitCode === 0) return { status: "merged", files: [] } as const;
      const rebase = yield* run(source, [
        "-c",
        "rebase.updateRefs=false",
        "-c",
        "rebase.autoStash=false",
        "rebase",
        "--rebase-merges",
        tip,
      ]);
      if (rebase.exitCode !== 0) {
        const files = paths(
          (yield* run(source, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout,
        );
        const aborted = yield* run(source, ["rebase", "--abort"]);
        const detail = (rebase.stderr || rebase.stdout).trim().slice(-1500);
        return {
          status: files.length > 0 ? "conflict" : "blocked",
          files,
          detail:
            aborted.exitCode !== 0 && files.length > 0
              ? `${detail}\n${aborted.stderr.trim()}`
              : detail,
        } as const;
      }
      if ((yield* checked(target, ["symbolic-ref", "HEAD"])) !== branch) {
        return blocked(`The parent checkout switched branches while merging ${source}.`);
      }
      if ((yield* checked(target, ["rev-parse", "HEAD"])) !== tip) continue;
      const rebased = yield* checked(source, ["rev-parse", "HEAD"]);
      const merge = yield* run(target, [
        "-c",
        "merge.autoStash=false",
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        rebased,
      ]);
      if (merge.exitCode === 0) {
        yield* git.invalidateRefs(target);
        return { status: "merged", files: [] } as const;
      }
      if ((yield* checked(target, ["rev-parse", "HEAD"])) !== tip) continue;
      const incoming = paths(
        (yield* run(source, ["diff", "--name-only", "-z", tip, rebased])).stdout,
      );
      const dirty = yield* Effect.forEach(
        [
          ["diff", "--name-only", "-z"],
          ["diff", "--cached", "--name-only", "-z"],
          ["ls-files", "--others", "--exclude-standard", "-z"],
        ],
        (args) => run(target, args),
      );
      const dirtyPaths = new Set(dirty.flatMap((result) => paths(result.stdout)));
      const files = incoming.filter((file) => dirtyPaths.has(file));
      return {
        status: files.length > 0 ? "conflict" : "blocked",
        files,
        detail: (merge.stderr || merge.stdout).trim().slice(-1500),
      } as const;
    }
    return blocked("The parent branch kept moving. Try the merge again.");
  });

  const land: DelegatedGroupGit["Service"]["land"] = Effect.fn("DelegatedGroupGit.land")(
    function* (input) {
      const root = yield* projectRoot(input.projectId);
      const folder = yield* folders.find(input.source);
      const parentFolder =
        input.parentWorktreePath === null ? null : yield* folders.find(input.parentWorktreePath);
      if (
        folder !== null &&
        (folder.projectPath !== input.source || folder.projectId !== input.projectId)
      ) {
        return blocked("The child worktree no longer matches the task folder.");
      }
      const checkouts: Checkout[] = [];
      if (folder === null || folder.projectIsWorktree) {
        checkouts.push({ source: input.source, target: input.parentWorktreePath ?? root });
      }
      for (const repository of folder?.repositories ?? []) {
        const other = parentFolder?.repositories.find(
          (entry) => entry.repositoryPath === repository.repositoryPath,
        );
        checkouts.push({
          source: repository.worktreePath,
          target: other?.worktreePath ?? path.resolve(root, repository.repositoryPath),
        });
      }
      if (checkouts.length === 0) return blocked("The task folder has no Git worktrees.");
      for (const checkout of checkouts) {
        yield* validate(checkout);
        const dirty = yield* checked(checkout.source, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]);
        if (dirty !== "") {
          const detail = `Uncommitted changes in ${checkout.source}.`;
          return input.skipDirty
            ? ({ status: "skipped", files: [], detail } as const)
            : blocked(detail);
        }
      }
      for (const checkout of checkouts) {
        const result = yield* landCheckout(checkout);
        if (result.status !== "merged") return result;
      }
      return { status: "merged", files: [] } as const;
    },
    Effect.catch((error) =>
      Effect.succeed(
        blocked(error._tag === "DelegatedGroupGitError" ? error.detail : error.message),
      ),
    ),
  );

  const clean: DelegatedGroupGit["Service"]["clean"] = Effect.fn("DelegatedGroupGit.clean")(
    function* (projectId, source) {
      if (yield* fs.exists(source)) {
        const folder = yield* folders.find(source);
        if (folder === null) {
          yield* git.removeWorktree({
            cwd: yield* projectRoot(projectId),
            path: source,
            force: false,
          });
        } else if (folder.projectPath === source && folder.projectId === projectId) {
          const result = yield* folders.remove({
            root: folder.root,
            force: false,
            forget: true,
            projectCommands: "request-not-permitted",
          });
          if (result.kept.length > 0) {
            return {
              status: "cleanup_pending",
              files: [],
              detail: result.kept.map((item) => `${item.path} (${item.reason})`).join("\n"),
            } as const;
          }
        } else {
          return {
            status: "cleanup_pending",
            files: [],
            detail: "The child worktree no longer matches the task folder.",
          } as const;
        }
      }
      return { status: "merged", files: [] } as const;
    },
    Effect.catch((error) =>
      Effect.succeed({
        status: "cleanup_pending" as const,
        files: [],
        detail: error._tag === "DelegatedGroupGitError" ? error.detail : error.message,
      }),
    ),
  );

  return DelegatedGroupGit.of({ land, clean });
});

export const layer = Layer.effect(DelegatedGroupGit, make);
