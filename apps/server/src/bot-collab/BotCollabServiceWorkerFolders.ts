import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import * as BotTaskWorktree from "./BotTaskWorktree.ts";
import type { BotRunRecord, BotTaskRecord } from "./types.ts";
import {
  isRepoWriteTask,
  withKeyedLock,
  repoLockKey,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";

// A finished worker's folder that could not be reclaimed is retried after 1, 2, 4, 8 minutes,
// then left to bot_cleanup and wrap-up.
const RECLAIM_MAX_ATTEMPTS = 5;
const RECLAIM_BACKOFF_BASE_MS = 30_000;
const RECLAIM_BACKOFF_MAX_MS = 30 * 60_000;

export const makeBotWorkerFolders = (
  deps: {
    readonly pathService: Path.Path;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly projects: ProjectService.ProjectService["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso" | "readThreadShell"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot">,
) => {
  const {
    pathService,
    serverConfig,
    store,
    nowIso,
    gitDriver,
    fs,
    threadManagement,
    projects,
    readThreadShell,
    publishSnapshot,
  } = deps;

  // Held while a write task finalizes or is cancelled in a repo so commits and cancels stay serialized.
  const repoLandLocks = new Map<string, Semaphore.Semaphore>();
  const taskWorktreePathFor = (taskId: string) =>
    BotTaskWorktree.taskWorktreePath(pathService, serverConfig.worktreesDir, taskId);

  const taskBaselines = new Map<string, BotRepoWorkspace.RepoDirtyBaseline>();
  const loadTaskBaseline = Effect.fn("BotCollabService.loadTaskBaseline")(function* (
    taskId: string,
  ) {
    const cached = taskBaselines.get(taskId);
    if (cached !== undefined) return cached;
    const raw = yield* store.getTaskWorkspaceBaseline(taskId);
    const parsed = BotRepoWorkspace.deserializeRepoBaseline(raw);
    if (parsed !== null) {
      taskBaselines.set(taskId, parsed);
    }
    return parsed;
  });
  const clearTaskBaseline = Effect.fn("BotCollabService.clearTaskBaseline")(function* (
    taskId: string,
  ) {
    taskBaselines.delete(taskId);
    yield* store.setTaskWorkspaceBaseline({
      taskId,
      baselineJson: null,
      now: yield* nowIso,
    });
  });
  const rollbackAndMaybeClearBaseline = Effect.fn("BotCollabService.rollbackAndMaybeClearBaseline")(
    function* (task: BotTaskRecord) {
      if (!isRepoWriteTask(task) || task.repoPath === null) return;
      const baseline = yield* loadTaskBaseline(task.id);
      if (baseline === null) return;
      const result = yield* withKeyedLock(
        repoLandLocks,
        repoLockKey(task),
        BotRepoWorkspace.rollbackWorkerChanges(gitDriver, fs, pathService, {
          repoPath: task.repoPath,
          baseline,
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotCollabService.rollbackWorkerChanges failed; keeping baseline", {
            taskId: task.id,
            cause: String(cause),
          }).pipe(Effect.as({ ok: false, reverted: [], skippedOwnerFiles: [], failed: [] })),
        ),
      );
      if (result.ok) {
        yield* clearTaskBaseline(task.id);
      } else {
        yield* Effect.logWarning(
          "BotCollabService.rollbackWorkerChanges did not complete cleanly; preserving baseline",
          {
            taskId: task.id,
            failed: result.failed,
          },
        );
      }
    },
  );

  const workerStillUsingFolder = Effect.fn("BotCollabService.workerStillUsingFolder")(function* (
    task: BotTaskRecord,
  ) {
    if (task.workerThreadId === null) return false;
    return yield* threadManagement.getThreadShell(ThreadId.make(task.workerThreadId)).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.deletedAt === null &&
          (shell.activeRunId !== null ||
            shell.pendingRuntimeRequest !== null ||
            (shell.pendingBackgroundTasks?.length ?? 0) > 0),
      ),
      Effect.orElseSucceed(() => null),
    );
  });

  /**
   * Removes a task's folder only when nothing in it would be lost, checking its real path:
   * not used by the project, the coordinator or another active task; every checkout clean,
   * unlocked and already in its target branch; nothing unreadable. Otherwise keeps it and says
   * why. Never forces and never fails: a folder that can't be judged stays.
   */
  const reclaimTaskFolder = Effect.fn("BotCollabService.reclaimTaskFolder")(function* (
    task: BotTaskRecord,
    run: BotRunRecord,
  ) {
    type Reclaim = {
      readonly cleaned: boolean;
      readonly removedPaths: ReadonlyArray<string>;
      readonly kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
      readonly reason: string | null;
      /** Kept only because the worker is still busy: not a failure of the removal itself. */
      readonly transient?: boolean;
    };
    const keptAll = (
      removedPaths: ReadonlyArray<string>,
      kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>,
    ): Reclaim => ({
      cleaned: false,
      removedPaths,
      kept,
      reason: kept.map((item) => `${item.path}: ${item.reason}`).join("; "),
    });
    const keep = (path: string, reason: string) => keptAll([], [{ path, reason }]);
    const removed = (removedPaths: ReadonlyArray<string>): Reclaim => ({
      cleaned: true,
      removedPaths,
      kept: [],
      reason: null,
    });
    if (task.worktreePath === null) return removed([]);
    const worktreePath = task.worktreePath;
    const present = yield* fs.exists(worktreePath).pipe(Effect.option);
    if (Option.isNone(present)) return keep(worktreePath, "could not check whether it exists");
    if (!present.value) return removed([]);
    const workerBusy = yield* workerStillUsingFolder(task);
    if (workerBusy !== false) {
      return {
        ...keep(
          worktreePath,
          workerBusy ? "the worker still has active work" : "could not check the worker's activity",
        ),
        transient: true,
      };
    }
    const realPath = yield* fs.realPath(worktreePath).pipe(Effect.option);
    if (Option.isNone(realPath)) return keep(worktreePath, "could not resolve its real path");
    const folder = realPath.value;

    const projectOpt = yield* projects
      .getById(ProjectId.make(run.projectId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const projectRoot = Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : null;
    const coordRead = yield* readThreadShell(run.coordinatorThreadId);
    if (coordRead._tag === "unread") {
      return {
        ...keep(worktreePath, "could not read the coordinator thread"),
        transient: true,
      };
    }
    const coordShell = coordRead._tag === "present" ? coordRead.shell : null;
    const overlaps = (other: string) =>
      other === folder ||
      other.startsWith(`${folder}${pathService.sep}`) ||
      folder.startsWith(`${other}${pathService.sep}`);
    const users: Array<{ readonly path: string; readonly label: string }> = [];
    // A folder inside the project root is not the root: only the root itself, or a folder that
    // contains it, is shared (the scratch project's root holds every scratch folder).
    const projectRootReal =
      projectRoot === null
        ? null
        : yield* fs
            .realPath(projectRoot)
            .pipe(Effect.orElseSucceed(() => pathService.resolve(projectRoot)));
    if (
      projectRootReal !== null &&
      (projectRootReal === folder || projectRootReal.startsWith(`${folder}${pathService.sep}`))
    ) {
      return keep(worktreePath, "is shared with the project root");
    }
    if (coordShell?.worktreePath) {
      users.push({ path: coordShell.worktreePath, label: "the coordinator thread" });
    }
    for (const other of yield* store.listActiveTasks()) {
      if (other.id !== task.id && other.worktreePath !== null) {
        users.push({ path: other.worktreePath, label: `active task ${other.id}` });
      }
    }
    for (const user of users) {
      const userPath = yield* fs
        .realPath(user.path)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(user.path)));
      if (overlaps(userPath)) return keep(worktreePath, `is shared with ${user.label}`);
    }

    // Paths whose checks passed and whose deletion then began, on an earlier attempt that did not
    // finish: they are deleted on, not judged again, since a half-deleted folder looks like
    // unsaved work. A path is added only after its checks pass, right before its deletion.
    const started = new Set((yield* store.getReclaimState(task.id)).removalStartedPaths);
    const markRemovalStarted = (target: string) =>
      store
        .updateReclaimState(task.id, (state) =>
          state.removalStartedPaths.includes(target)
            ? state
            : { ...state, removalStartedPaths: [...state.removalStartedPaths, target] },
        )
        .pipe(Effect.asVoid);

    if (task.repoPath !== null) {
      const repoReal = yield* fs
        .realPath(task.repoPath)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(task.repoPath!)));
      if (folder === repoReal) return keep(worktreePath, "is the main repository checkout");
    }
    if (projectRoot !== null) {
      const rootReal = yield* fs
        .realPath(projectRoot)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(projectRoot)));
      if (folder === rootReal) return keep(worktreePath, "is the project root directory");
    }

    // A project-less Bot's worker gets a plain scratch folder, usually holding notes only.
    const scratchRoot = yield* fs
      .realPath(pathService.resolve(serverConfig.baseDir, "scratch"))
      .pipe(Effect.orElseSucceed(() => null));
    // A write task's own worktree goes the same way once its commits are in the target branch.
    const botWorktreesRoot = yield* fs
      .realPath(pathService.dirname(taskWorktreePathFor(task.id)))
      .pipe(Effect.orElseSucceed(() => null));
    const parent = pathService.dirname(folder);
    if (
      (scratchRoot !== null && parent === scratchRoot) ||
      (botWorktreesRoot !== null && parent === botWorktreesRoot)
    ) {
      const reclaim = yield* BotRepoWorkspace.reclaimScratchFolder(gitDriver, {
        fs,
        pathService,
        scratchPath: folder,
        relatedRepoPaths: [task.repoPath, projectRoot].filter(
          (candidate): candidate is string => candidate !== null,
        ),
        removalStarted: [...started],
        onRemoving: markRemovalStarted,
      });
      return reclaim.kept.length === 0
        ? removed(reclaim.removed)
        : keptAll(reclaim.removed, reclaim.kept);
    }

    return keep(worktreePath, "is not a scratch folder");
  });

  /**
   * Removes a finished worker's folder once its turn has ended. `bot_worker_done` returns while
   * the turn is still running, and deleting then would take the directory out from under it.
   */
  const reclaimSettledWorkerFolder = Effect.fn("BotCollabService.reclaimSettledWorkerFolder")(
    function* (task: BotTaskRecord) {
      if (task.worktreePath === null || task.worktreeCleanedAt !== null) return;
      const run = yield* store.getRun(task.runId);
      if (!run) return;
      const nowMs = yield* Clock.currentTimeMillis;
      const before = yield* store.getReclaimState(task.id);
      if (before.gaveUpAt !== null) return;
      if (before.nextAttemptAt !== null && Date.parse(before.nextAttemptAt) > nowMs) return;
      const reclaim = yield* reclaimTaskFolder(task, run);
      if (!reclaim.cleaned) {
        if (reclaim.transient === true) return;
        const attempt = before.failures + 1;
        const gaveUp = attempt >= RECLAIM_MAX_ATTEMPTS;
        const nextAttemptAt = gaveUp
          ? null
          : DateTime.formatIso(
              DateTime.makeUnsafe(
                nowMs + Math.min(RECLAIM_BACKOFF_BASE_MS * 2 ** attempt, RECLAIM_BACKOFF_MAX_MS),
              ),
            );
        yield* store.updateReclaimState(task.id, (state) => ({
          ...state,
          failures: attempt,
          nextAttemptAt,
          lastReason: reclaim.reason,
          gaveUpAt: gaveUp ? DateTime.formatIso(DateTime.makeUnsafe(nowMs)) : null,
        }));
        if (gaveUp) {
          yield* Effect.logWarning(
            "bot worker folder not reclaimed after repeated attempts; automatic cleanup stopped until bot_cleanup or wrap-up retries it",
            { taskId: task.id, attempts: attempt, reason: reclaim.reason },
          );
        } else {
          yield* Effect.logInfo("bot worker folder kept after its turn ended", {
            taskId: task.id,
            attempt,
            nextAttemptAt,
            reason: reclaim.reason,
          });
        }
        return;
      }
      yield* store.markTaskWorktreeCleaned({
        taskId: task.id,
        runId: task.runId,
        now: yield* nowIso,
        removedPaths: reclaim.removedPaths,
      });
      yield* publishSnapshot;
    },
  );

  return {
    repoLandLocks,
    taskBaselines,
    loadTaskBaseline,
    clearTaskBaseline,
    rollbackAndMaybeClearBaseline,
    workerStillUsingFolder,
    reclaimTaskFolder,
    reclaimSettledWorkerFolder,
  };
};
