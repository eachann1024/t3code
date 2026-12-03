import {
  CommandId,
  ProjectId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import { resolveInteractionMode, resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import { isBotStartupFailure } from "../orchestration-v2/BotTurnPolicy.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import * as BotVault from "./BotVault.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import * as BotTaskWorktree from "./BotTaskWorktree.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import { workIsWithWorker } from "./types.ts";
import type {
  BotGateRecord,
  BotRunRecord,
  BotTaskQueue,
  BotTaskRecord,
  BotTaskTarget,
} from "./types.ts";
import { BotCollabError } from "./BotCollabServiceTypes.ts";
import {
  isRepoWriteTask,
  makeBotCollabError,
  BOT_RUNTIME_MODE,
  isPatrolWorkerTask,
  clipText,
  itemWorkerTaskIds,
  withKeyedLock,
  type KeyedLock,
  repoLockKey,
  readThreadRecords,
  isRunningTaskStatus,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import {
  minRuntimeMode,
  minInteractionMode,
  formatWorkerModelLabel,
  classifyRetryableModelError,
  workerModelKey,
  type makeBotWorkerModels,
} from "./BotCollabServiceWorkerModels.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  detectCycleInDag,
  gateWakeText,
  readPrepWatchdogTimeoutMs,
  readWatchdogTimeoutMs,
} from "./BotCollabServiceTaskPolicy.ts";
import { type makeBotWorkerFolders } from "./BotCollabServiceWorkerFolders.ts";
import { type makeBotPostMerge } from "./BotCollabServicePostMerge.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { type makeBotItems } from "./BotCollabServiceItems.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotRoutines } from "./BotCollabServiceRoutines.ts";

const DEFAULT_MAX_PARALLEL_TASKS = 16;

/** How long a launch waits after its coordinator thread could not be read. */
const COORDINATOR_READ_RETRY_MS = 5_000;

const WAKE_SUMMARY_CHARS = 300;
const WAKE_FILES_LISTED = 5;

const clipWake = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** The lines of a worker's wake that cost context: files by count, summary clipped, result by pointer. */
function workerDoneDetailLines(input: {
  readonly taskId: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly summary: string;
  readonly result: string | null;
}): Array<string> {
  return [
    `Changed Files: ${
      input.changedFiles.length === 0
        ? "(none)"
        : input.changedFiles.length > WAKE_FILES_LISTED
          ? `${input.changedFiles.length} files`
          : input.changedFiles.join(", ")
    }`,
    `Summary: ${clipWake(input.summary, WAKE_SUMMARY_CHARS)}`,
    ...(input.result
      ? [
          `Result: ${input.result.length} characters stored; read with \`bot_status\` { taskId: "${input.taskId}" }.`,
        ]
      : []),
  ];
}

/** How many workers of one run may work at once: the global Bot setting, or `T3_FORK_BOT_MAX_PARALLEL` over it. */
function readMaxParallelTasks(fromSettings: number = DEFAULT_MAX_PARALLEL_TASKS): number {
  const parsed = Number(process.env["T3_FORK_BOT_MAX_PARALLEL"]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fromSettings;
}

/** Ids are left out on purpose: `bot_ask` and `bot_worker_done` find the task from the worker's thread. */
function buildWorkerPreamble(input: {
  readonly title: string;
  readonly spec: string;
  readonly workspace?:
    | {
        readonly repoPath: string;
        readonly targetBranch: string;
        readonly readOnly: boolean;
        readonly protectedOwnerFiles?: ReadonlyArray<string> | undefined;
        /** The task's own worktree; T3 merges it into `targetBranch` when the worker is done. */
        readonly worktreePath?: string | undefined;
        readonly installStep?: boolean | undefined;
      }
    | undefined;
}): string {
  const ws = input.workspace;
  const protectedFiles = ws?.protectedOwnerFiles ?? [];
  const folderLines = ws
    ? ws.readOnly
      ? [
          `- This is a read-only investigation/review task in ${ws.repoPath} (branch \`${ws.targetBranch}\`). Do NOT edit files, do NOT create branches or worktrees, and do NOT commit.`,
        ]
      : [
          ws.worktreePath !== undefined && ws.worktreePath !== ws.repoPath
            ? `- Work only in your own folder ${ws.worktreePath}: a git worktree of ${ws.repoPath} at the latest \`${ws.targetBranch}\` (detached HEAD). Commit there. Do NOT edit ${ws.repoPath} itself, do NOT create branches or worktrees, NEVER force-push, and NEVER bypass git hooks (\`--no-verify\`, \`-n\`, \`HUSKY=0\`). When your run ends, T3 commits remaining task changes, rebases your commits onto the latest \`${ws.targetBranch}\`, re-runs the pre-commit hook, and merges them; other workers run at the same time in their own folders.`
            : `- Work directly in ${ws.repoPath} on the current branch \`${ws.targetBranch}\`. NEVER create a new branch, NEVER create a git worktree, NEVER switch branches, NEVER force-push, and NEVER bypass git hooks (\`--no-verify\`, \`-n\`, \`HUSKY=0\`).`,
          `- When committing, stage ONLY the files you changed. If you leave your changes uncommitted, T3 will commit them after your run ends.`,
          ...(protectedFiles.length > 0
            ? [
                `- IMPORTANT: The owner has uncommitted changes in these protected files. DO NOT touch, revert, or stage them, and NEVER run \`git add -A\`, \`git add .\`, or \`git commit -a\`: ${protectedFiles.slice(0, 20).join(", ")}${protectedFiles.length > 20 ? ` (+${protectedFiles.length - 20} more)` : ""}`,
              ]
            : []),
          ...(ws.installStep === true
            ? [
                `- Do not run the project's install step yourself; T3 runs check & install after your commit lands.`,
              ]
            : []),
        ]
    : [];
  return [
    `[Bot Worker Assignment] ${input.title.replace(/\s+/g, " ").trim()}`,
    ``,
    ...folderLines,
    `- Do not start subagents unless explicitly asked.`,
    `- To ask the coordinator, call \`bot_ask\` (if MCP tools are deferred, \`tool_search("bot")\` first), then end your turn.`,
    `- T3 settles the task after your run ends. You can call \`bot_worker_done\` once to attach a summary and result.`,
    `- Optionally attach \`board\` in \`bot_worker_done\` for ≥3 metrics/comparisons/trends, and set \`needsCoordinator: true\` for important owner notices even when the task succeeded.`,
    ``,
    input.spec,
  ].join("\n");
}

/** A started task holds a parallel slot until it settles. */
function isOccupyingTask(task: BotTaskRecord): boolean {
  return (
    task.dispatchId !== null &&
    (task.status === "running" || task.status === "waiting_reply" || task.status === "stuck")
  );
}

/**
 * Why a ready task must still wait: the parallel cap, or an active write task in the same repo
 * whose declared `scope` overlaps its own. Write tasks work in their own worktrees otherwise.
 */
function queueBlockers(
  task: BotTaskRecord,
  occupying: ReadonlyArray<BotTaskRecord>,
  maxParallel: number,
): BotTaskQueue | null {
  const others = occupying.filter((t) => t.id !== task.id);
  const describe = (list: ReadonlyArray<BotTaskRecord>) =>
    list.map((t) => ({ taskId: t.id, title: t.title }));
  if (others.length >= maxParallel) return { reason: "limit", waitingOn: describe(others) };
  if (isRepoWriteTask(task)) {
    const taskRepoId = BotRepoWorkspace.repoIdentity(task);
    if (taskRepoId !== null) {
      const overlapping = others.filter(
        (other) =>
          isRepoWriteTask(other) &&
          BotRepoWorkspace.repoIdentity(other) === taskRepoId &&
          BotTaskWorktree.scopesOverlap(task.scope, other.scope),
      );
      if (overlapping.length > 0) {
        return { reason: "scope", waitingOn: describe(overlapping) };
      }
    }
  }
  return null;
}

export const makeBotWorkerLifecycle = (
  deps: {
    readonly pathService: Path.Path;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly workerAdmission: Semaphore.Semaphore;
    readonly workerLaunches: Set<string>;
    readonly ownsRepoCommandGroup: boolean;
    readonly threadLaunch: ThreadLaunchService.ThreadLaunchService["Service"];
    readonly serviceScope: Scope.Scope;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    | "nowIso"
    | "newId"
    | "store"
    | "readThreadShell"
    | "isBotPausedForThread"
    | "readGlobalDefaults"
    | "workerThreadLink"
  > &
    Pick<
      ReturnType<typeof makeBotWorkerModels>,
      | "buildWorkerCandidates"
      | "resolveTargetConfiguration"
      | "orderUntriedCandidates"
      | "activeCooldownMap"
      | "selectCandidateFromCooldowns"
      | "recordWorkerModelCooldown"
      | "pickWorkerDefault"
    > &
    Pick<
      ReturnType<typeof makeBotWorkerFolders>,
      "loadTaskBaseline" | "repoLandLocks" | "clearTaskBaseline" | "reclaimSettledWorkerFolder"
    > &
    Pick<
      ReturnType<typeof makeBotPostMerge>,
      "repoSettingsFor" | "maybeTriggerPostMergeForRepo" | "triggerPostMergeForRun"
    > &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet"> &
    Pick<
      ReturnType<typeof makeBotOutbox>,
      "makeWorkerFailureOutbox" | "flushOutbox" | "enqueueAndFlushWake" | "makeOutboxInput"
    > &
    Pick<
      ReturnType<typeof makeBotItems>,
      | "releaseItemsFromEndedTask"
      | "maybeAutoCloseItemsForTask"
      | "inferTaskItemIds"
      | "pickPrimaryWorkerTask"
      | "linkItemToActiveRun"
    > &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<
      ReturnType<typeof makeBotWrapUp>,
      "pendingDispatchStartByBotId" | "maybeRunPendingWrapUpByThread"
    > &
    Pick<ReturnType<typeof makeBotRoutines>, "wakePatrol" | "finishPatrolWorker">,
) => {
  const {
    nowIso,
    newId,
    store,
    readThreadShell,
    buildWorkerCandidates,
    resolveTargetConfiguration,
    loadTaskBaseline,
    pathService,
    serverConfig,
    gitDriver,
    fs,
    repoSettingsFor,
    threadLaunch,
    orderUntriedCandidates,
    activeCooldownMap,
    selectCandidateFromCooldowns,
    recordWorkerModelCooldown,
    recordQuiet,
    makeWorkerFailureOutbox,
    workerAdmission,
    workerLaunches,
    ownsRepoCommandGroup,
    maybeTriggerPostMergeForRepo,
    releaseItemsFromEndedTask,
    maybeAutoCloseItemsForTask,
    serviceScope,
    isBotPausedForThread,
    threadManagement,
    readGlobalDefaults,
    publishSnapshot,
    flushOutbox,
    triggerPostMergeForRun,
    inferTaskItemIds,
    pickWorkerDefault,
    pickPrimaryWorkerTask,
    linkItemToActiveRun,
    pendingDispatchStartByBotId,
    enqueueAndFlushWake,
    wakePatrol,
    repoLandLocks,
    makeOutboxInput,
    workerThreadLink,
    clearTaskBaseline,
    finishPatrolWorker,
    maybeRunPendingWrapUpByThread,
    reclaimSettledWorkerFolder,
  } = deps;

  const cooldownRetryTimers = new Map<
    string,
    { readonly wakeAtMs: number; readonly fiber: Fiber.Fiber<void, never> }
  >();

  const workerLandings = new Set<string>();

  const runSemaphores = new Map<string, KeyedLock>();
  const withRunLock = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) =>
    withKeyedLock(runSemaphores, runId, effect);

  const launchWorkerTask = Effect.fn("BotCollabService.launchWorkerTask")(function* (
    run: BotRunRecord,
    task: BotTaskRecord,
    resumeDispatchId?: string,
  ): Effect.fn.Return<
    | { readonly kind: "launched" | "failed" | "skipped"; readonly task: BotTaskRecord | null }
    | {
        readonly kind: "cooldown_wait";
        readonly wakeAtMs: number;
        readonly task: BotTaskRecord | null;
      },
    never
  > {
    const now = yield* nowIso;
    let claimed: BotTaskRecord | null = task;
    let dispatchId = resumeDispatchId;

    if (dispatchId === undefined) {
      dispatchId = yield* newId("botdisp");
      const newDispatchId = dispatchId;
      claimed = yield* workerAdmission.withPermits(1)(
        Effect.gen(function* () {
          const maxParallel = readMaxParallelTasks((yield* readGlobalDefaults).maxParallelWorkers);
          const occupying = (yield* store.listActiveTasks()).filter(isOccupyingTask);
          const blocked = queueBlockers(task, occupying, maxParallel);
          if (blocked !== null) {
            yield* store.setTaskQueue({ taskId: task.id, queue: blocked, now });
            return null;
          }
          if (
            isRepoWriteTask(task) &&
            (yield* store.listRunningPostMerge()).some((row) => row.repoPath === task.repoPath)
          )
            return null;
          return yield* store.claimTaskForLaunch({
            taskId: task.id,
            runId: run.id,
            dispatchId: newDispatchId,
            now,
          });
        }),
      );
      if (claimed === null) {
        return { kind: "skipped" as const, task: yield* store.getTask(task.id) };
      }
    }

    const activeTask = claimed;
    const activeDispatchId = dispatchId;

    const executeLaunch = Effect.gen(function* () {
      if (resumeDispatchId !== undefined) {
        const priorLaunch = yield* store.getLaunchedWorker(activeTask.id, activeDispatchId);
        if (priorLaunch !== null) {
          const prior = yield* readThreadShell(priorLaunch.threadId);
          if (prior._tag === "unread") return { kind: "skipped" as const, task: activeTask };
          if (prior._tag === "absent" || prior.shell.deletedAt !== null) {
            return yield* makeBotCollabError(
              "launch_failed",
              "The previously started worker thread was deleted.",
            );
          }
          const attached = yield* store.attachWorkerThread({
            taskId: activeTask.id,
            dispatchId: activeDispatchId,
            workerThreadId: priorLaunch.threadId,
            providerInstanceId: prior.shell.modelSelection.instanceId,
            model: prior.shell.modelSelection.model,
            worktreePath: activeTask.worktreePath ?? prior.shell.worktreePath,
            branch: prior.shell.branch,
            now: yield* nowIso,
          });
          if (
            attached !== null &&
            prior.shell.activityRunStatus === "preparing" &&
            prior.shell.activeRunId !== null
          ) {
            yield* threadLaunch.prepareRun({
              commandId: CommandId.make(priorLaunch.commandId),
              threadId: ThreadId.make(priorLaunch.threadId),
              runId: prior.shell.activeRunId,
            });
          }
          return { kind: "launched" as const, task: attached };
        }
      }
      const coordinatorThreadId = ThreadId.make(run.coordinatorThreadId);
      const coordinatorRead = yield* readThreadShell(String(coordinatorThreadId));
      if (coordinatorRead._tag === "unread") {
        const requeued = yield* store.requeueTaskForCooldown({
          taskId: activeTask.id,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        const wakeAtMs = (yield* Clock.currentTimeMillis) + COORDINATOR_READ_RETRY_MS;
        return { kind: "cooldown_wait" as const, wakeAtMs, task: requeued };
      }
      const coordinatorShell = coordinatorRead._tag === "present" ? coordinatorRead.shell : null;
      if (!coordinatorShell || coordinatorShell.deletedAt !== null) {
        return yield* makeBotCollabError(
          "coordinator_not_found",
          `Coordinator thread ${run.coordinatorThreadId} was not found.`,
        );
      }

      const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = isBotOwner
        ? BOT_RUNTIME_MODE
        : minRuntimeMode(coordinatorShell.runtimeMode, activeLimit?.runtimeMode);
      const effectiveParentInteraction = minInteractionMode(
        coordinatorShell.interactionMode,
        activeLimit?.interactionMode,
      );

      if (
        coordinatorShell.linkOrigin !== undefined &&
        activeTask.linkOrigin !== null &&
        coordinatorShell.linkOrigin.sessionId !== activeTask.linkOrigin.sessionId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Task ${activeTask.id} link origin does not match coordinator thread link origin.`,
        );
      }
      const effectiveLinkOrigin = activeTask.linkOrigin ?? coordinatorShell.linkOrigin ?? undefined;

      const projectId = ProjectId.make(run.projectId);
      const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
        projectId,
        task: activeTask,
        saved: isBotOwner ? coordinatorBot.workerModelSelection : null,
        session: coordinatorShell.modelSelection,
        isBotOwner,
        ...(isBotOwner ? { patrolBot: coordinatorBot } : {}),
        parentRuntimeMode: effectiveParentRuntime,
        parentInteractionMode: effectiveParentInteraction,
      });

      const resolveForTarget = (
        coordinatorSelection: ModelSelection,
        target: BotTaskTarget | null,
      ) =>
        resolveTargetConfiguration({
          projectId,
          coordinatorSelection,
          parentRuntimeMode: effectiveParentRuntime,
          parentInteractionMode: effectiveParentInteraction,
          target,
        });

      type PreparedTaskWorkspace = {
        readonly repoPath: string;
        readonly targetBranch: string;
        readonly worktreePath: string;
        readonly branch: string | null;
        readonly readOnly: boolean;
        readonly protectedOwnerFiles: ReadonlyArray<string>;
        readonly installStep: boolean;
      };

      let preparedWorkspace:
        | {
            readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
            readonly taskWorkspace: PreparedTaskWorkspace | undefined;
          }
        | undefined;

      const ensureWorkspacePrepared = Effect.gen(function* () {
        if (preparedWorkspace !== undefined) return preparedWorkspace;
        let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
        let taskWorkspace: PreparedTaskWorkspace | undefined;
        if (activeTask.repoPath !== null && activeTask.targetBranch !== null) {
          const readOnly = BotRepoWorkspace.isReadOnlyTaskKind(activeTask.kind);
          let protectedOwnerFiles: ReadonlyArray<string> = [];
          let folder = activeTask.repoPath;
          const existingBaseline = readOnly ? null : yield* loadTaskBaseline(activeTask.id);
          // A write task gets its own worktree; one started on the checkout itself keeps it.
          if (!readOnly && existingBaseline === null) {
            folder = BotTaskWorktree.hasOwnWorktree(activeTask)
              ? activeTask.worktreePath!
              : BotTaskWorktree.taskWorktreePath(
                  pathService,
                  serverConfig.worktreesDir,
                  activeTask.id,
                );
            const reserved = yield* store.updateTaskWorkspace({
              taskId: activeTask.id,
              dispatchId: activeDispatchId,
              workerThreadId: null,
              worktreePath: folder,
              branch: null,
              now: yield* nowIso,
            });
            if (reserved === null)
              return yield* makeBotCollabError(
                "invalid_state",
                "The worker task is no longer starting.",
              );
            const made = yield* BotTaskWorktree.ensureTaskWorktree(gitDriver, fs, pathService, {
              repoPath: activeTask.repoPath,
              targetBranch: activeTask.targetBranch,
              worktreePath: folder,
            });
            if (!made.ok) return yield* makeBotCollabError("worktree_not_ready", made.reason);
            protectedOwnerFiles = yield* BotTaskWorktree.ownerDirtyFiles(
              gitDriver,
              activeTask.repoPath,
            );
          } else if (existingBaseline !== null) {
            protectedOwnerFiles = Array.from(existingBaseline.dirtyFiles.keys());
          }
          const repoSettings = yield* repoSettingsFor(activeTask.repoPath);
          taskWorkspace = {
            repoPath: activeTask.repoPath,
            targetBranch: activeTask.targetBranch,
            worktreePath: folder,
            branch: folder === activeTask.repoPath ? activeTask.targetBranch : null,
            readOnly,
            protectedOwnerFiles,
            installStep: repoSettings.installCommand !== "",
          };
          workspaceStrategy = { type: "existing_worktree", worktreePath: folder };
        } else {
          workspaceStrategy = { type: "root" };
        }
        preparedWorkspace = { workspaceStrategy, taskWorkspace };
        return preparedWorkspace;
      });

      const runLaunch = (
        selection: ModelSelection,
        cmdSuffix: string,
        taskRuntimeMode: RuntimeMode,
        taskInteractionMode: ProviderInteractionMode,
        workspace: {
          readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
          readonly taskWorkspace: PreparedTaskWorkspace | undefined;
        },
      ) =>
        threadLaunch
          .launch({
            commandId: CommandId.make(
              `bot:launch:${activeTask.id}:${activeDispatchId}${cmdSuffix}`,
            ),
            projectId,
            title: `[Bot] ${activeTask.title}`,
            titleRenamed: true,
            modelSelection: selection,
            runtimeMode: taskRuntimeMode,
            interactionMode: taskInteractionMode,
            ...(effectiveLinkOrigin !== undefined ? { linkOrigin: effectiveLinkOrigin } : {}),
            workspaceStrategy: workspace.workspaceStrategy,
            createdBy: "agent",
            creationSource: "mcp",
            hiddenSubagent: true,
            initialMessage: {
              senderThreadId: coordinatorThreadId,
              text: buildWorkerPreamble({
                title: activeTask.title,
                spec: activeTask.spec,
                workspace: workspace.taskWorkspace,
              }),
              attachments: [],
            },
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: taskRuntimeMode,
              interactionMode: taskInteractionMode,
            }),
            Effect.mapError((error) =>
              makeBotCollabError(
                "launch_failed",
                `Failed to launch worker for ${activeTask.id}: ${error.message}`,
              ),
            ),
          );

      let fallbackCount = activeTask.modelFallbackCount ?? 0;
      let currentFallbackFrom = activeTask.modelFallbackFrom ?? null;
      let currentFallbackReason = activeTask.modelFallbackReason ?? null;
      const triedKeys = [...(activeTask.modelTried ?? [])];
      let lastFailure: BotCollabError | null = null;
      let launchResult: ThreadLaunchService.ThreadLaunchResult | null = null;
      let activeSelection: ModelSelection | null = null;
      let activeTaskWorkspace: PreparedTaskWorkspace | undefined;
      let cooldownWaitAtMs: number | null = null;
      let cooldownSkippedNotice: { readonly from: string; readonly reason: string } | null = null;

      while (true) {
        const orderedUntried = orderUntriedCandidates(candidates, triedKeys, preferQueueOrder);
        const cooldowns = yield* activeCooldownMap;
        const picked = selectCandidateFromCooldowns(orderedUntried, cooldowns);
        if (picked.kind === "exhausted") {
          return yield* (
            lastFailure ??
            makeBotCollabError(
              "launch_failed",
              `All candidate worker models failed for ${activeTask.id}.`,
            )
          );
        }
        if (picked.kind === "wait_cooldown") {
          cooldownWaitAtMs = picked.wakeAtMs;
          break;
        }
        if (picked.skipped.length > 0 && cooldownSkippedNotice === null && fallbackCount === 0) {
          const firstSkipped = picked.skipped[0]!;
          const skippedFrom = firstSkipped.candidate.selection
            ? formatWorkerModelLabel(firstSkipped.candidate.selection)
            : firstSkipped.candidate.key;
          cooldownSkippedNotice = {
            from: skippedFrom,
            reason: `cooldown: ${firstSkipped.cooldown.reason}`,
          };
        }

        const resolvedResult = yield* (
          picked.candidate.kind === "target"
            ? resolveForTarget(picked.candidate.base, picked.candidate.target)
            : resolveForTarget(picked.candidate.selection, null)
        ).pipe(Effect.result);

        if (Result.isFailure(resolvedResult)) {
          const err = resolvedResult.failure;
          const classified = classifyRetryableModelError(`${err.code}: ${err.detail}`);
          if (classified === null || (isPatrolWorkerTask(activeTask) && fallbackCount >= 1)) {
            return yield* err;
          }
          const reason = `${classified.category}: ${classified.detail}`;
          const failedSelection = picked.candidate.selection;
          const fromLabel = failedSelection
            ? formatWorkerModelLabel(failedSelection)
            : picked.candidate.key;
          if (failedSelection) {
            yield* recordWorkerModelCooldown({
              instanceId: failedSelection.instanceId,
              model: failedSelection.model,
              reason,
            });
          }
          const recorded = yield* store.recordTaskModelFallback({
            taskId: activeTask.id,
            from: fromLabel,
            reason,
            expectedCount: fallbackCount,
            expectedDispatchId: activeDispatchId,
            triedKey: picked.candidate.key,
            now: yield* nowIso,
          });
          if (!recorded) {
            return yield* err;
          }
          triedKeys.push(picked.candidate.key);
          fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
          currentFallbackFrom = recorded.modelFallbackFrom ?? fromLabel;
          currentFallbackReason = recorded.modelFallbackReason ?? reason;
          cooldownSkippedNotice = null;
          lastFailure = err;
          continue;
        }

        const resolved = resolvedResult.success;
        const taskRuntimeMode = isBotOwner
          ? BOT_RUNTIME_MODE
          : yield* resolveRuntimeMode(effectiveParentRuntime, activeTask.runtimeMode ?? undefined, {
              modelSelection: resolved.modelSelection,
              supportedRuntimeModes: resolved.supportedRuntimeModes,
            }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

        const taskInteractionMode = yield* resolveInteractionMode(
          effectiveParentInteraction,
          activeTask.interactionMode ?? undefined,
        ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

        const workspace = yield* ensureWorkspacePrepared;
        const launchRes = yield* runLaunch(
          resolved.modelSelection,
          fallbackCount === 0 ? "" : `:attempt:${fallbackCount}`,
          taskRuntimeMode,
          taskInteractionMode,
          workspace,
        ).pipe(Effect.result);

        if (Result.isSuccess(launchRes)) {
          launchResult = launchRes.success;
          activeSelection = resolved.modelSelection;
          activeTaskWorkspace = workspace.taskWorkspace;
          break;
        }

        const err = launchRes.failure;
        const classified = classifyRetryableModelError(`${err.code}: ${err.detail}`);
        if (classified === null || (isPatrolWorkerTask(activeTask) && fallbackCount >= 1)) {
          return yield* err;
        }
        const reason = `${classified.category}: ${classified.detail}`;
        const failedSelection = resolved.modelSelection;
        const failedKey =
          picked.candidate.kind === "target" && picked.candidate.key === "__target__"
            ? "__target__"
            : workerModelKey(failedSelection);
        const fromLabel = formatWorkerModelLabel(failedSelection);
        yield* recordWorkerModelCooldown({
          instanceId: failedSelection.instanceId,
          model: failedSelection.model,
          reason,
        });
        const recorded = yield* store.recordTaskModelFallback({
          taskId: activeTask.id,
          from: fromLabel,
          reason,
          expectedCount: fallbackCount,
          expectedDispatchId: activeDispatchId,
          triedKey: failedKey,
          now: yield* nowIso,
        });
        if (!recorded) {
          return yield* err;
        }
        triedKeys.push(failedKey);
        fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
        currentFallbackFrom = recorded.modelFallbackFrom ?? fromLabel;
        currentFallbackReason = recorded.modelFallbackReason ?? reason;
        cooldownSkippedNotice = null;
        lastFailure = err;
      }

      if (cooldownWaitAtMs !== null) {
        const requeued = yield* store.requeueTaskForCooldown({
          taskId: activeTask.id,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        return { kind: "cooldown_wait" as const, wakeAtMs: cooldownWaitAtMs, task: requeued };
      }

      if (launchResult === null || activeSelection === null) {
        return yield* (
          lastFailure ??
          makeBotCollabError("launch_failed", `Failed to launch worker for ${activeTask.id}.`)
        );
      }

      const toLabel = formatWorkerModelLabel(activeSelection);
      if (cooldownSkippedNotice !== null) {
        const recorded = yield* store.recordTaskModelFallback({
          taskId: activeTask.id,
          from: cooldownSkippedNotice.from,
          to: toLabel,
          reason: cooldownSkippedNotice.reason,
          expectedCount: fallbackCount,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        if (recorded) {
          fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
          currentFallbackFrom = recorded.modelFallbackFrom ?? cooldownSkippedNotice.from;
          currentFallbackReason = recorded.modelFallbackReason ?? cooldownSkippedNotice.reason;
        }
      }

      const attachNow = yield* nowIso;
      const attached = yield* store.attachWorkerThread({
        taskId: activeTask.id,
        dispatchId: activeDispatchId,
        workerThreadId: launchResult.threadId,
        providerInstanceId: activeSelection.instanceId,
        model: activeSelection.model,
        worktreePath:
          activeTaskWorkspace?.worktreePath ?? launchResult.projection.thread.worktreePath ?? null,
        branch: launchResult.projection.thread.branch ?? null,
        now: attachNow,
      });
      if (attached === null) {
        const current = yield* store.getTask(activeTask.id);
        if (current?.workerThreadId !== launchResult.threadId) {
          yield* threadManagement
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`bot:stop-unattached:${activeDispatchId}`),
              threadId: launchResult.threadId,
              reason: "The worker task ended before its thread was attached.",
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return { kind: "skipped" as const, task: current };
      }
      if (
        isPatrolWorkerTask(activeTask) &&
        (!modelSelectionsEqual(
          activeSelection,
          coordinatorBot?.workerModelSelection ?? coordinatorShell.modelSelection,
        ) ||
          fallbackCount > 0)
      ) {
        const line = `Patrol switched to ${toLabel}.`;
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `patrol-model:${activeTask.id}:${activeDispatchId}`,
          line,
          notice: { title: line, status: "info" },
        });
      } else if (fallbackCount > 0 && currentFallbackFrom !== null) {
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `worker-model-fallback:${activeTask.id}:${activeDispatchId}:${toLabel}`,
          line: `Task ${activeTask.id} (${activeTask.title}) is in progress on ${toLabel}: T3 started it there because ${currentFallbackFrom} was unavailable (${currentFallbackReason ?? "unavailable"}). Do not dispatch it again.`,
        });
      }
      return { kind: "launched" as const, task: attached };
    });

    const exit = yield* Effect.acquireUseRelease(
      Effect.sync(() => workerLaunches.add(activeTask.id)),
      () => executeLaunch,
      () => Effect.sync(() => workerLaunches.delete(activeTask.id)),
    ).pipe(Effect.exit);
    if (exit._tag === "Success") {
      return exit.value;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return { kind: "skipped" as const, task: null };
    }
    const failNow = yield* nowIso;
    const redactLaunchError = yield* Effect.promise(() => BotVault.secretRedactor());
    const reason = clipText(redactLaunchError(String(Cause.squash(exit.cause))), 500);
    const failed = yield* store.failTaskFromNonTerminal({
      taskId: activeTask.id,
      expectedStatuses: ["queued", "running", "stuck"],
      dispatchId: activeDispatchId,
      summary: reason,
      errorMessage: reason,
      now: failNow,
      eventType: "task.failed",
      payload: { reason: "launch_failed", error: reason },
      outbox: yield* makeWorkerFailureOutbox({
        task: activeTask,
        run,
        reason: `The worker could not start. ${clipText(reason, 300)}`,
        nextStep: "Check the worker model and workspace, then retry the task when ready.",
        now: failNow,
      }),
    });
    if (failed) {
      yield* maybeTriggerPostMergeForRepo(activeTask.repoPath);
      yield* releaseItemsFromEndedTask(activeTask, failNow);
      yield* maybeAutoCloseItemsForTask(activeTask.id);
    }
    return { kind: "failed" as const, task: failed };
  });

  const recomputeRunStatus = Effect.fn("BotCollabService.recomputeRunStatus")(function* (
    runId: string,
  ) {
    const run = yield* store.getRun(runId);
    if (!run) return "failed" as const;
    const tasks = yield* store.listTasksByRun(runId);
    if (tasks.length === 0) return run.status;
    const hasPending = tasks.some(
      (task) =>
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "waiting_reply" ||
        task.status === "waiting_gate" ||
        task.status === "stuck",
    );
    if (hasPending) {
      if (run.status !== "active") {
        yield* store.updateRunStatus(runId, "active", yield* nowIso);
      }
      return "active" as const;
    }
    const nextStatus = tasks.some((task) => task.status === "failed") ? "failed" : "completed";
    if (run.status !== nextStatus) {
      yield* store.updateRunStatus(runId, nextStatus, yield* nowIso);
    }
    return nextStatus;
  });

  const scheduleReadyTasks = Effect.fn("BotCollabService.scheduleReadyTasks")(function* (
    runId: string,
  ) {
    yield* scheduleRun(runId);
  });

  const scheduleRepoWaiters = Effect.fn("BotCollabService.scheduleRepoWaiters")(function* (
    finishedTask: BotTaskRecord,
  ) {
    yield* scheduleReadyTasks(finishedTask.runId);
    const finishedRepoId = isRepoWriteTask(finishedTask)
      ? BotRepoWorkspace.repoIdentity(finishedTask)
      : null;
    const active = yield* store.listActiveTasks();
    const otherRunIds = new Set<string>();
    for (const candidate of active) {
      if (candidate.runId === finishedTask.runId || candidate.status !== "queued") continue;
      if (
        candidate.queue?.reason === "limit" ||
        (finishedRepoId !== null &&
          isRepoWriteTask(candidate) &&
          BotRepoWorkspace.repoIdentity(candidate) === finishedRepoId)
      )
        otherRunIds.add(candidate.runId);
    }
    for (const otherRunId of otherRunIds) {
      yield* scheduleReadyTasks(otherRunId);
    }
  });

  const scheduleCooldownRetry = Effect.fn("BotCollabService.scheduleCooldownRetry")(function* (
    runId: string,
    wakeAtMs: number,
  ): Effect.fn.Return<void> {
    const existing = cooldownRetryTimers.get(runId);
    if (existing && existing.wakeAtMs <= wakeAtMs) return;
    if (existing) {
      cooldownRetryTimers.delete(runId);
      yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const delayMs = Math.max(1, wakeAtMs - nowMs);
    let ownFiber: Fiber.Fiber<void, never> | undefined;
    ownFiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const current = cooldownRetryTimers.get(runId);
          if (current && current.fiber === ownFiber) {
            cooldownRetryTimers.delete(runId);
          }
        }),
      ),
      Effect.andThen(scheduleReadyTasks(runId)),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(serviceScope),
    );
    cooldownRetryTimers.set(runId, { wakeAtMs, fiber: ownFiber });
  });

  const scheduleRun = Effect.fn("BotCollabService.scheduleRun")(function* (runId: string) {
    let earliestCooldownWakeMs: number | null = null;
    let workerFailed = false;
    yield* withRunLock(
      runId,
      Effect.gen(function* () {
        const run = yield* store.getRun(runId);
        if (!run) return;
        if (yield* isBotPausedForThread(run.coordinatorThreadId)) return;
        const coordinatorShell = yield* threadManagement
          .getThreadShell(ThreadId.make(run.coordinatorThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
        const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;
        const activeLimit = yield* DispatchModeLimit;
        const effectiveParentRuntime =
          isBotOwner || coordinatorShell === null
            ? BOT_RUNTIME_MODE
            : minRuntimeMode(coordinatorShell.runtimeMode, activeLimit?.runtimeMode);
        const effectiveParentInteraction =
          coordinatorShell === null
            ? "default"
            : minInteractionMode(coordinatorShell.interactionMode, activeLimit?.interactionMode);

        let progressed = true;
        while (progressed) {
          progressed = false;
          const tasks = yield* store.listTasksByRun(runId);
          const gates = yield* store.listGatesByRun(runId);
          const taskById = new Map(tasks.map((task) => [task.id, task]));
          const gateById = new Map(gates.map((gate) => [gate.id, gate]));
          const now = yield* nowIso;
          const maxParallel = readMaxParallelTasks((yield* readGlobalDefaults).maxParallelWorkers);
          const occupying = (yield* store.listActiveTasks()).filter(isOccupyingTask);
          const launching: Array<BotTaskRecord> = [];
          const cooldowns = yield* activeCooldownMap;

          for (const task of tasks) {
            if (task.status !== "queued" && task.status !== "waiting_gate") continue;

            const missingDep = task.dependsOn.find((depId) => !taskById.has(depId));
            if (missingDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Missing dependency ${missingDep} in run ${runId}.`,
                errorMessage: `Missing dependency ${missingDep}.`,
                now,
                eventType: "task.failed",
                payload: { reason: "missing_dependency", missingDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const failedDep = task.dependsOn.find((depId) => {
              const status = taskById.get(depId)?.status;
              return status === "failed" || status === "cancelled";
            });
            if (failedDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Blocked because upstream task ${failedDep} failed.`,
                errorMessage: `Upstream task ${failedDep} failed.`,
                now,
                eventType: "task.failed",
                payload: { reason: "upstream_failed", failedDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const openDeps = task.dependsOn.filter(
              (depId) => taskById.get(depId)?.status !== "completed",
            );
            if (openDeps.length > 0) {
              if (task.status === "queued") {
                yield* store.setTaskQueue({
                  taskId: task.id,
                  queue: {
                    reason: "depends",
                    waitingOn: openDeps.map((depId) => ({
                      taskId: depId,
                      title: taskById.get(depId)?.title ?? depId,
                    })),
                  },
                  now,
                });
              }
              continue;
            }

            const gate = task.gateId ? gateById.get(task.gateId) : undefined;
            if (task.gateId && (!gate || gate.runId !== runId)) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Gate ${task.gateId} not found in run ${runId}.`,
                errorMessage: `Gate ${task.gateId} missing or cross-run.`,
                now,
                eventType: "task.failed",
                payload: { reason: "invalid_gate", gateId: task.gateId },
              });
              if (failed) progressed = true;
              continue;
            }
            if (gate) {
              if (gate.status === "rejected") {
                const failed = yield* store.failTaskFromNonTerminal({
                  taskId: task.id,
                  expectedStatuses: ["queued", "waiting_gate"],
                  summary: `Gate "${gate.title}" was rejected.`,
                  errorMessage: gate.resolutionNote ?? `Gate ${gate.id} rejected.`,
                  now,
                  eventType: "task.failed",
                  payload: { reason: "gate_rejected", gateId: gate.id },
                });
                if (failed) progressed = true;
                continue;
              }
              if (gate.status === "pending") {
                if (task.status !== "waiting_gate") {
                  const changed = yield* store.markTaskWaitingGate({
                    taskId: task.id,
                    runId,
                    gateId: gate.id,
                    now,
                    payload: { gateId: gate.id },
                  });
                  if (changed) progressed = true;
                }
                continue;
              }
            }

            const blocked = queueBlockers(task, occupying, maxParallel);
            if (blocked !== null) {
              yield* store.setTaskQueue({ taskId: task.id, queue: blocked, now });
              continue;
            }

            if (coordinatorShell && coordinatorShell.deletedAt === null) {
              const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
                projectId: ProjectId.make(run.projectId),
                task,
                saved: isBotOwner && coordinatorBot ? coordinatorBot.workerModelSelection : null,
                session: coordinatorShell.modelSelection,
                isBotOwner,
                ...(isBotOwner && coordinatorBot ? { patrolBot: coordinatorBot } : {}),
                parentRuntimeMode: effectiveParentRuntime,
                parentInteractionMode: effectiveParentInteraction,
              });
              const orderedUntried = orderUntriedCandidates(
                candidates,
                task.modelTried ?? [],
                preferQueueOrder,
              );
              const selection = selectCandidateFromCooldowns(orderedUntried, cooldowns);
              if (selection.kind === "wait_cooldown") {
                if (task.queue !== null) {
                  yield* store.setTaskQueue({ taskId: task.id, queue: null, now });
                }
                earliestCooldownWakeMs =
                  earliestCooldownWakeMs === null
                    ? selection.wakeAtMs
                    : Math.min(earliestCooldownWakeMs, selection.wakeAtMs);
                continue;
              }
              if (selection.kind === "exhausted") {
                const reason = task.modelFallbackReason ?? "All candidate worker models failed.";
                const failed = yield* store.failTaskFromNonTerminal({
                  taskId: task.id,
                  expectedStatuses: ["queued", "waiting_gate"],
                  summary: "All candidate worker models failed.",
                  errorMessage: reason,
                  now,
                  eventType: "task.failed",
                  payload: { reason: "launch_failed" },
                  outbox: yield* makeWorkerFailureOutbox({
                    task,
                    run,
                    reason,
                    nextStep: "Choose an available worker model before retrying the task.",
                    now,
                  }),
                });
                if (failed) {
                  workerFailed = true;
                  yield* maybeTriggerPostMergeForRepo(task.repoPath);
                  yield* releaseItemsFromEndedTask(task, now);
                  yield* maybeAutoCloseItemsForTask(task.id);
                  progressed = true;
                }
                continue;
              }
            }

            // It holds its parallel slot from here, so the next task counts it; the launches
            // themselves run together below instead of one worktree after another.
            occupying.push(task);
            launching.push(task);
          }
          const outcomes = yield* Effect.forEach(launching, (task) => launchWorkerTask(run, task), {
            concurrency: "unbounded",
          });
          for (const outcome of outcomes) {
            if (outcome.kind === "failed" && outcome.task !== null) workerFailed = true;
            if (outcome.kind === "cooldown_wait") {
              earliestCooldownWakeMs =
                earliestCooldownWakeMs === null
                  ? outcome.wakeAtMs
                  : Math.min(earliestCooldownWakeMs, outcome.wakeAtMs);
            }
          }
          if (outcomes.some((o) => o.kind === "launched" || o.kind === "failed")) {
            progressed = true;
          }
        }
        yield* recomputeRunStatus(runId);
        yield* publishSnapshot;
      }),
    );
    if (workerFailed) yield* flushOutbox;
    if (earliestCooldownWakeMs !== null) {
      yield* scheduleCooldownRetry(runId, earliestCooldownWakeMs);
    }
    // Outside the run lock: a task that just left the active set may unblock a check.
    yield* triggerPostMergeForRun(runId);
  });

  const sameModel = (
    left: ModelSelection,
    right: {
      readonly model?: string | undefined;
      readonly providerInstanceId?: string | undefined;
      readonly driverKind?: string | undefined;
    } | null,
  ) =>
    right !== null &&
    right.model === left.model &&
    (right.providerInstanceId === undefined || right.providerInstanceId === left.instanceId);

  /** The owner's quote is kept only for a model they named; the configured model has none. */
  const keptNamedReason = (
    saved: ModelSelection | null,
    target: BotTaskTarget | null | undefined,
    reason: string | undefined,
  ): string | null => {
    if (!target?.model && !target?.providerInstanceId && !target?.driverKind) return null;
    if (saved !== null && sameModel(saved, target)) return null;
    return reason?.trim() || null;
  };

  const dispatch: BotCollabService["Service"]["dispatch"] = Effect.fn("BotCollabService.dispatch")(
    function* (input) {
      if (input.tasks.length === 0) {
        return yield* makeBotCollabError("invalid_request", "At least one task is required.");
      }
      if (input.newRun === true && input.runId !== undefined) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Choose `newRun` or an existing `runId`.",
        );
      }
      if (
        input.callerThreadId !== undefined &&
        input.coordinatorThreadId !== input.callerThreadId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          "Caller thread does not match coordinatorThreadId.",
        );
      }

      const containsSecret = yield* Effect.promise(() =>
        BotVault.containsAnySecret(
          [
            input.objective,
            ...input.tasks.flatMap((task) => [
              task.title,
              task.spec,
              task.targetReason,
              task.gateTitle,
              task.gateQuestion,
            ]),
          ]
            .filter((text) => text !== undefined)
            .join("\n"),
        ),
      );
      if (containsSecret) {
        return yield* makeBotCollabError(
          "secret_rejected",
          "Use the vault to share credentials with workers.",
        );
      }

      const shell = yield* threadManagement
        .getThreadShell(input.coordinatorThreadId)
        .pipe(
          Effect.mapError(() =>
            makeBotCollabError("orchestration_error", "Could not read the coordinator thread."),
          ),
        );
      if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Thread ${input.coordinatorThreadId} was not found or is archived.`,
        );
      }

      if (yield* isBotPausedForThread(input.coordinatorThreadId)) {
        return yield* makeBotCollabError(
          "bot_paused",
          "This Bot is paused. Resume it before dispatching workers.",
        );
      }
      const coordinatorBot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      const coordinatorIsBot = coordinatorBot !== null && coordinatorBot.deletedAt === null;

      const effectiveItemIds = coordinatorIsBot
        ? yield* inferTaskItemIds({
            bot: coordinatorBot,
            activeRunId: shell.activeRunId == null ? null : String(shell.activeRunId),
            tasks: input.tasks,
          })
        : input.tasks.map((task) => task.itemId);

      // Every Item a task names is checked before anything is created: a bad id must not leave
      // queued tasks behind that a later scheduling pass would launch.
      for (const [index, taskInput] of input.tasks.entries()) {
        const itemId = effectiveItemIds[index];
        if (taskInput.itemId === undefined && itemId === undefined) {
          if (taskInput.autoClose === true && !coordinatorIsBot) {
            return yield* makeBotCollabError(
              "invalid_request",
              `\`autoClose\` for task "${taskInput.title}" needs an \`itemId\`: the Item it closes.`,
            );
          }
          continue;
        }
        if (!coordinatorIsBot) {
          return yield* makeBotCollabError(
            "invalid_request",
            "`itemId` can only be used from a Bot coordinator thread.",
          );
        }
        const item = yield* store.getItem(itemId!);
        if (!item || item.botId !== coordinatorBot.id) {
          return yield* makeBotCollabError(
            "item_not_found",
            `Item ${itemId} was not found for this Bot. Open it with \`bot_item\` first, or leave \`itemId\` out.`,
          );
        }
        if (item.state === "dropped") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Item #${item.number} was dropped and cannot take a new worker. Reopen it with \`bot_item\` \`update\` (\`state: "in_progress"\`) first.`,
          );
        }
      }

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = coordinatorIsBot
        ? BOT_RUNTIME_MODE
        : minRuntimeMode(
            minRuntimeMode(shell.runtimeMode, input.callerLimits?.runtimeMode),
            activeLimit?.runtimeMode,
          );
      const effectiveParentInteraction = minInteractionMode(
        minInteractionMode(shell.interactionMode, input.callerLimits?.interactionMode),
        activeLimit?.interactionMode,
      );
      const effectiveLinkOrigin = input.callerLinkOrigin ?? shell.linkOrigin ?? null;

      let existingRun: BotRunRecord | null = null;
      if (input.runId !== undefined) {
        existingRun = yield* store.getRun(input.runId);
        if (!existingRun) {
          return yield* makeBotCollabError("run_not_found", `Run ${input.runId} was not found.`);
        }
        if (existingRun.coordinatorThreadId !== input.coordinatorThreadId) {
          return yield* makeBotCollabError(
            "unauthorized",
            `Run ${input.runId} belongs to a different coordinator thread.`,
          );
        }
      } else if (!input.newRun) {
        existingRun = yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
      }

      const now = yield* nowIso;
      const runId = existingRun ? existingRun.id : yield* newId("botrun");
      const createRunRecord: BotRunRecord | undefined = existingRun
        ? undefined
        : {
            id: runId,
            projectId: shell.projectId,
            coordinatorThreadId: input.coordinatorThreadId,
            objective: input.objective?.trim() || input.tasks[0]?.title || "Bot collaboration run",
            status: "active",
            createdAt: now,
            updatedAt: now,
          };

      const aliasMap = new Map<string, string>();
      const preparedIds: Array<string> = [];
      for (const taskInput of input.tasks) {
        const taskId = yield* newId("bottask");
        preparedIds.push(taskId);
        if (taskInput.alias) {
          if (aliasMap.has(taskInput.alias)) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Duplicate task alias "${taskInput.alias}" in dispatch batch.`,
            );
          }
          aliasMap.set(taskInput.alias, taskId);
        }
      }
      const preparedIdSet = new Set(preparedIds);
      const existingTasks = existingRun ? yield* store.listTasksByRun(existingRun.id) : [];
      const existingTaskById = new Map(existingTasks.map((t) => [t.id, t]));
      const existingGates = existingRun ? yield* store.listGatesByRun(existingRun.id) : [];
      const existingGateById = new Map(existingGates.map((g) => [g.id, g]));

      const resolvedConfigs: Array<{
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      }> = [];
      const resolvedDepsList: Array<ReadonlyArray<string>> = [];
      const resolvedRepos: Array<{
        readonly repoPath: string | null;
        readonly repoKey: string | null;
        readonly targetBranch: string | null;
        readonly scope: ReadonlyArray<string>;
      }> = [];
      const adjacency = new Map<string, ReadonlyArray<string>>();
      for (const existing of existingTasks) {
        adjacency.set(existing.id, existing.dependsOn);
      }

      const gatesToCreate: Array<BotGateRecord> = [];
      const gateIdByIndex: Array<{
        readonly gateId: string | null;
        readonly initialPending: boolean;
      }> = [];

      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const workerDefault = yield* pickWorkerDefault({
          projectId: shell.projectId,
          saved: coordinatorIsBot ? coordinatorBot.workerModelSelection : null,
          session: shell.modelSelection,
        });
        const targetResult = yield* resolveTargetConfiguration({
          projectId: shell.projectId,
          coordinatorSelection: workerDefault.selection,
          parentRuntimeMode: effectiveParentRuntime,
          parentInteractionMode: effectiveParentInteraction,
          target:
            taskInput.target && coordinatorIsBot
              ? { ...taskInput.target, runtimeMode: undefined }
              : (taskInput.target ?? null),
        }).pipe(Effect.result);
        if (Result.isFailure(targetResult)) {
          const err = targetResult.failure;
          const retryable =
            coordinatorIsBot && classifyRetryableModelError(`${err.code}: ${err.detail}`) !== null;
          if (!retryable) {
            return yield* err;
          }
          const fallbackInteractionMode = yield* resolveInteractionMode(
            effectiveParentInteraction,
            taskInput.target?.interactionMode,
          ).pipe(Effect.mapError((e) => makeBotCollabError(e.code, e.message)));
          resolvedConfigs.push({
            runtimeMode: BOT_RUNTIME_MODE,
            interactionMode: fallbackInteractionMode,
          });
        } else {
          resolvedConfigs.push({
            runtimeMode: coordinatorIsBot ? BOT_RUNTIME_MODE : targetResult.success.runtimeMode,
            interactionMode: targetResult.success.interactionMode,
          });
        }

        const repoInput = taskInput.repo?.trim();
        if (repoInput) {
          if (!pathService.isAbsolute(repoInput)) {
            return yield* makeBotCollabError(
              "invalid_request",
              `\`repo\` for task "${taskInput.title}" must be an absolute path.`,
            );
          }
          const repo = yield* BotRepoWorkspace.resolveRepository(gitDriver, repoInput);
          if (!repo.ok) {
            return yield* makeBotCollabError("invalid_request", repo.reason);
          }
          resolvedRepos.push({
            repoPath: repo.repoPath,
            repoKey: yield* BotRepoWorkspace.repositoryKey(
              gitDriver,
              fs,
              pathService,
              repo.repoPath,
            ),
            targetBranch: repo.targetBranch,
            scope: BotRepoWorkspace.normalizeScope(taskInput.scope, repo.repoPath),
          });
        } else {
          resolvedRepos.push({
            repoPath: null,
            repoKey: null,
            targetBranch: null,
            scope: BotRepoWorkspace.normalizeScope(taskInput.scope, null),
          });
        }

        const deps = (taskInput.dependsOn ?? []).map((dep) => aliasMap.get(dep) ?? dep);
        const dedupedDeps = [...new Set(deps)];
        for (const depId of dedupedDeps) {
          if (depId === taskId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Task "${taskInput.title}" cannot depend on itself (${depId}).`,
            );
          }
          const existingDep = existingTaskById.get(depId);
          if (!preparedIdSet.has(depId) && existingDep === undefined) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" for task "${taskInput.title}" was not found in run ${runId}.`,
            );
          }
          if (existingDep?.status === "failed" || existingDep?.status === "cancelled") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" is already ${existingDep.status} and cannot satisfy "${taskInput.title}".`,
            );
          }
        }
        resolvedDepsList.push(dedupedDeps);
        adjacency.set(taskId, dedupedDeps);

        let gateId = taskInput.gateId ?? null;
        let initialPending = false;
        if (gateId !== null) {
          const gate = existingGateById.get(gateId) ?? (yield* store.getGate(gateId));
          if (!gate || gate.runId !== runId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} does not exist in run ${runId}.`,
            );
          }
          if (gate.status === "rejected") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} is already rejected.`,
            );
          }
          initialPending = gate.status === "pending";
        } else if (taskInput.requiresGate === true) {
          const createdGateId = yield* newId("botgate");
          gateId = createdGateId;
          initialPending = true;
          gatesToCreate.push({
            id: createdGateId,
            runId,
            title: taskInput.gateTitle?.trim() || `Approve: ${taskInput.title}`,
            question:
              taskInput.gateQuestion?.trim() ||
              `Approve executing worker task "${taskInput.title}"?`,
            blockedTaskIds: [taskId],
            status: "pending",
            resolutionNote: null,
            resolvedBy: null,
            createdAt: now,
            resolvedAt: null,
          });
        }
        gateIdByIndex.push({ gateId, initialPending });
      }

      const cycle = detectCycleInDag(adjacency);
      if (cycle !== null) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Cyclic dependency detected in task graph: ${cycle}`,
        );
      }

      const tasksToCreate: Array<BotTaskRecord> = [];
      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const cfg = resolvedConfigs[index]!;
        const deps = resolvedDepsList[index]!;
        const { gateId, initialPending } = gateIdByIndex[index]!;
        const repo = resolvedRepos[index]!;
        tasksToCreate.push({
          id: taskId,
          runId,
          title: taskInput.title.trim(),
          spec: taskInput.spec.trim(),
          dependsOn: deps,
          gateId,
          target: taskInput.target ?? null,
          kind: taskInput.kind ?? null,
          targetReason: coordinatorIsBot
            ? keptNamedReason(
                coordinatorBot.workerModelSelection,
                taskInput.target ?? null,
                taskInput.targetReason,
              )
            : taskInput.targetReason?.trim() || null,
          runtimeMode: cfg.runtimeMode,
          interactionMode: cfg.interactionMode,
          linkOrigin: effectiveLinkOrigin,
          status: initialPending ? "waiting_gate" : "queued",
          dispatchId: null,
          workerThreadId: null,
          providerInstanceId: null,
          model: null,
          worktreePath: null,
          branch: null,
          worktreeCleanedAt: null,
          resultStatus: null,
          summary: null,
          result: null,
          changedFiles: [],
          workerDoneSubmittedAt: null,
          errorMessage: null,
          lastActivityAt: null,
          stuckNotifiedAt: null,
          repoPath: repo.repoPath,
          repoKey: repo.repoKey,
          targetBranch: repo.targetBranch,
          scope: repo.scope,
          mergeState: null,
          mergeNote: null,
          mergeAttempts: 0,
          queue: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      // Create and link Items only after the batch's event key has been checked in the transaction.
      const prepareItemLinks = Effect.gen(function* () {
        const itemLinks: Array<BotCollabStore.DispatchItemLink> = [];
        if (!coordinatorIsBot) return itemLinks;

        // A task that names no Item gets its own, titled like the task and closing by itself.
        const autoItemIdByIndex = new Map<number, string>();
        const runningPatrol = effectiveItemIds.some((entry) => entry === undefined)
          ? yield* store.getLatestRunningPatrolTimeline(coordinatorBot.id)
          : null;
        for (const [index, taskInput] of input.tasks.entries()) {
          if (effectiveItemIds[index] !== undefined || isPatrolWorkerTask(taskInput)) continue;
          const opened = yield* store.openItem({
            id: yield* newId("botitem"),
            botId: coordinatorBot.id,
            title: taskInput.title.trim(),
            origin: runningPatrol ? "patrol" : "owner",
            originDetail: null,
            sourceBotId: null,
            assigneeType: "worker",
            assigneeLabel: taskInput.title.trim(),
            workerTaskId: null,
            autoClose: true,
            state: "in_progress",
            waitingReason: null,
            now,
          });
          if (opened) autoItemIdByIndex.set(index, opened.id);
        }
        const newTaskById = new Map(tasksToCreate.map((task) => [task.id, task]));
        const batchByItem = new Map<
          string,
          { readonly taskIds: Array<string>; readonly titles: Array<string>; autoClose: boolean }
        >();
        for (const [index, taskInput] of input.tasks.entries()) {
          const itemId = effectiveItemIds[index] ?? autoItemIdByIndex.get(index);
          if (itemId === undefined) continue;
          const entry = batchByItem.get(itemId) ?? {
            taskIds: [],
            titles: [],
            autoClose: false,
          };
          entry.taskIds.push(preparedIds[index]!);
          entry.titles.push(taskInput.title.trim());
          entry.autoClose ||= taskInput.itemId === undefined || taskInput.autoClose === true;
          batchByItem.set(itemId, entry);
        }
        for (const [itemId, entry] of batchByItem) {
          const item = yield* store.getItem(itemId);
          if (!item) continue;
          const allIds = [...new Set([...itemWorkerTaskIds(item), ...entry.taskIds])];
          const taskById = new Map<string, BotTaskRecord>();
          for (const id of allIds) {
            const known = newTaskById.get(id) ?? (yield* store.getTask(id));
            if (known) taskById.set(id, known);
          }
          const primary =
            pickPrimaryWorkerTask(allIds, taskById) ?? newTaskById.get(entry.taskIds.at(-1)!);
          if (!primary) continue;
          itemLinks.push({
            botId: coordinatorBot.id,
            itemId,
            taskIds: entry.taskIds,
            workerTaskId: primary.id,
            assigneeLabel: primary.title,
            iterationTitle: entry.titles[0] ?? primary.title,
            originRunId: shell.activeRunId == null ? null : String(shell.activeRunId),
            autoClose: entry.autoClose,
          });
        }

        // More work on a finished Item reopens it; accepting it again is a new close.
        for (const link of itemLinks) {
          const linked = yield* store.getItem(link.itemId);
          if (linked?.state === "done") {
            yield* store.updateItem({
              itemId: link.itemId,
              state: "in_progress",
              waitingReason: null,
              bumpMovedAt: true,
              now,
            });
          }
        }
        return itemLinks;
      });

      const batch = yield* store.createDispatchBatch({
        ...(createRunRecord
          ? { createRun: { ...createRunRecord, eventDedupeKey: input.eventDedupeKey } }
          : { reactivateRunId: runId }),
        gates: gatesToCreate,
        tasks: tasksToCreate,
        prepareItemLinks,
        now,
      });
      if (batch.outcome === "existing") {
        return { run: batch.run, tasks: yield* store.listTasksByRun(batch.run.id) };
      }
      if (batch.outcome === "duplicate") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Item ${batch.itemId} already has this task queued. Existing taskId: ${batch.taskId}.`,
        );
      }
      if (batch.outcome === "rejected") {
        return yield* makeBotCollabError(
          batch.reason === "closed" ? "invalid_state" : "item_not_found",
          batch.reason === "closed"
            ? `Item ${batch.itemId} was closed while this dispatch was being made. Nothing was dispatched.`
            : `Item ${batch.itemId} was not found for this Bot. Nothing was dispatched.`,
        );
      }
      for (const link of batch.itemLinks) {
        yield* linkItemToActiveRun(link.botId, link.itemId);
      }

      if (coordinatorIsBot) {
        const readyWrapUp = yield* store.getReadyWrapUpForThread(coordinatorBot.homeThreadId);
        if (readyWrapUp !== null) {
          const threadRecords = yield* threadManagement
            .getThreadRecords(ThreadId.make(coordinatorBot.homeThreadId), ["runs"])
            .pipe(Effect.orElseSucceed(() => null));
          const claimedByRun = (threadRecords?.runs ?? []).some(
            (r) =>
              BotWrapUp.wrapUpRecordId(r.contextHandoffId) === readyWrapUp.id &&
              r.status !== "cancelled" &&
              r.status !== "failed",
          );
          if (!claimedByRun) {
            yield* store.discardReadyWrapUp({
              recordId: readyWrapUp.id,
              reason: "Superseded by a new dispatch.",
              now,
            });
          }
        }
      }

      const botIdForCounter = coordinatorIsBot ? coordinatorBot.id : null;
      if (botIdForCounter !== null) {
        pendingDispatchStartByBotId.set(
          botIdForCounter,
          (pendingDispatchStartByBotId.get(botIdForCounter) ?? 0) + 1,
        );
      }
      yield* scheduleReadyTasks(runId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("async scheduleReadyTasks after dispatch failed", {
            runId,
            cause,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (botIdForCounter === null) return;
            const next = (pendingDispatchStartByBotId.get(botIdForCounter) ?? 1) - 1;
            if (next <= 0) pendingDispatchStartByBotId.delete(botIdForCounter);
            else pendingDispatchStartByBotId.set(botIdForCounter, next);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      const updatedRun = (yield* store.getRun(runId)) ?? createRunRecord ?? existingRun!;
      if (coordinatorIsBot && gatesToCreate.length > 0) {
        for (const gate of gatesToCreate) {
          yield* store.insertTimelineRecord({
            id: yield* newId("bottl"),
            botId: coordinatorBot.id,
            threadId: coordinatorBot.homeThreadId,
            kind: "worker_gate",
            anchorRunId: shell.activeRunId ?? null,
            anchorMessageId: null,
            title: gate.title,
            detail: gate.question,
            secondaryDetail: null,
            status: "pending",
            noActionNeeded: true,
            relatedTaskId: gate.blockedTaskIds[0] ?? null,
            relatedPeerBotId: null,
            relatedPeerRequestId: null,
            relatedBatchId: null,
            lookedAt: null,
            found: null,
            createdAt: now,
            updatedAt: now,
          });
          yield* enqueueAndFlushWake({
            run: updatedRun,
            taskId: gate.blockedTaskIds[0] ?? null,
            dedupeKey: `gate-wake:${gate.id}`,
            text: gateWakeText(gate),
          });
        }
      }
      const allTasks = yield* store.listTasksByRun(runId);
      const createdTasks = allTasks.filter((task) => preparedIdSet.has(task.id));
      if (input.eventDedupeKey !== undefined && coordinatorIsBot) {
        yield* wakePatrol(coordinatorBot.id).pipe(Effect.ignoreCause({ log: true }));
      }
      return { run: updatedRun, tasks: createdTasks };
    },
  );

  const finishWorkerTurn = Effect.fn("BotCollabService.finishWorkerTurn")(function* (input: {
    readonly task: BotTaskRecord;
    readonly run: BotRunRecord;
    readonly latestRunId: RunId | null;
    readonly providerCompleted: boolean;
    readonly runtimeFailure: string;
  }) {
    const { task, run, latestRunId } = input;
    if (task.dispatchId === null || task.workerThreadId === null) return;
    const dispatchId = task.dispatchId;
    const workerThreadId = task.workerThreadId;
    const writeTask = isRepoWriteTask(task) && task.targetBranch !== null;
    const reason = input.providerCompleted
      ? "The worker turn ended without a result."
      : input.runtimeFailure || "The worker turn ended before producing a result.";
    const message = yield* workerLastMessage(workerThreadId, latestRunId);
    if (message === null) return;
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    let failure: string | null = null;
    let preCommitExitCode: number | null = null;
    let committed: Extract<BotTaskWorktree.LandOutcome, { kind: "committed" }> | null = null;
    const repoPath = task.repoPath;
    const targetBranch = task.targetBranch;
    const runCheck = (cwd: string, base: string | null, command: string) =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          BotVault.startRepoCommand(
            cwd,
            "/bin/sh",
            ["-c", command.replaceAll("{since}", base ?? "")],
            15 * 60_000,
            ownsRepoCommandGroup,
          ),
        ),
        (handle) => Effect.promise(() => handle.result),
        (handle) => Effect.sync(handle.cancel),
      );
    if (writeTask && repoPath !== null && targetBranch !== null) {
      const settings = yield* repoSettingsFor(repoPath);
      const attempt = yield* withKeyedLock(
        repoLandLocks,
        repoLockKey(task),
        Effect.gen(function* () {
          const claimed = yield* store.beginWorkerLanding({
            taskId: task.id,
            workerThreadId,
            dispatchId,
            latestRunId,
            now: yield* nowIso,
          });
          if (!claimed) return null;
          yield* publishSnapshot;
          const check =
            settings.checkCommand === ""
              ? undefined
              : (cwd: string, base: string | null) => runCheck(cwd, base, settings.checkCommand);
          if (BotTaskWorktree.hasOwnWorktree(task)) {
            return yield* BotTaskWorktree.landTaskWorktree(gitDriver, fs, pathService, {
              repoPath,
              targetBranch,
              worktreePath: task.worktreePath!,
              commitTitle: task.title,
              verifiedSha: task.mergeVerifiedSha,
              verifyLanding: Effect.fn("BotCollabService.verifyWorkerLanding")(
                function* (commitSha, baseSha) {
                  return yield* store.verifyWorkerLanding({
                    taskId: task.id,
                    workerThreadId,
                    dispatchId,
                    latestRunId,
                    commitSha,
                    baseSha,
                    now: yield* nowIso,
                  });
                },
              ),
              check,
            });
          }
          const baseline = yield* loadTaskBaseline(task.id);
          const landed = yield* BotRepoWorkspace.finalizeMainRepoTask(gitDriver, fs, pathService, {
            repoPath,
            targetBranch,
            baseline,
            verifiedCommitSha: task.mergedCommitSha ?? task.mergeVerifiedSha,
          });
          if (landed.kind === "committed") {
            // Save the proven SHA before checking so startup can resume from this exact commit.
            yield* store.recordTaskCommit({
              taskId: task.id,
              expectedDispatchId: dispatchId,
              commitSha: landed.commitSha,
              changedFiles: landed.changedFiles,
              note: null,
              now: yield* nowIso,
            });
            if (check !== undefined) {
              const result = yield* check(repoPath, landed.baseHead);
              if (!result.ok)
                return {
                  kind: "check_failed" as const,
                  commit: landed,
                  reason: `Repository check failed (exit ${result.exitCode}). ${clipText(result.output, 600)}`,
                };
            }
          }
          return landed;
        }),
      );
      if (attempt === null || attempt.kind === "superseded") return;
      if (attempt.kind === "blocked" && (task.mergeBlockedCount ?? 0) < 3) {
        const now = yield* DateTime.now;
        const delaySeconds = 30 * 2 ** (task.mergeBlockedCount ?? 0);
        yield* store.parkWorkerLanding({
          taskId: task.id,
          dispatchId,
          note: redact(attempt.reason),
          now: DateTime.formatIso(now),
          retryAt: DateTime.formatIso(DateTime.add(now, { seconds: delaySeconds })),
        });
        yield* publishSnapshot;
        return;
      }
      if (
        attempt.kind === "conflict" &&
        attempt.files.length > 0 &&
        latestRunId !== null &&
        input.providerCompleted &&
        (task.mergeAttempts ?? 0) === 0
      ) {
        const now = yield* nowIso;
        const note = redact(attempt.reason);
        const returned = yield* store.returnWorkerLanding({
          taskId: task.id,
          dispatchId,
          workerThreadId,
          latestRunId,
          note,
          now,
          outbox: yield* makeOutboxInput({
            dedupeKey: `merge-return:${task.id}:${dispatchId}`,
            kind: "worker_reply",
            runId: run.id,
            taskId: task.id,
            projectId: run.projectId,
            targetThreadId: workerThreadId,
            senderThreadId: run.coordinatorThreadId,
            text: `[Bot Merge Returned]\n${note}\nResolve the conflict in your existing worktree and leave the target checkout and the owner's changes alone. T3 will try landing again when the turn ends.`,
            mode: "queue",
            createdAt: now,
          }),
        });
        if (returned) {
          yield* flushOutbox;
          yield* publishSnapshot;
          return;
        }
      }
      if (attempt.kind === "committed") {
        committed = attempt;
        preCommitExitCode =
          attempt.autoCommitted || ("hookVerified" in attempt && attempt.hookVerified)
            ? 0
            : (task.preCommitExitCode ?? null);
      } else if (attempt.kind === "check_failed") {
        committed = attempt.commit;
        preCommitExitCode =
          committed?.autoCommitted === true || committed?.hookVerified === true
            ? 0
            : (task.preCommitExitCode ?? null);
        failure = attempt.reason;
      } else {
        if (attempt.kind === "hook_failed") preCommitExitCode = attempt.exitCode;
        failure =
          attempt.kind === "nothing"
            ? "The worker turn ended without repository changes."
            : attempt.reason;
      }
    } else if (!input.providerCompleted || message === "") {
      failure = reason;
    }

    const now = yield* nowIso;
    const status = failure === null ? "completed" : "failed";
    const summary = redact(
      (failure ?? task.summary ?? clipText(message, 300)) || "The worker changes landed.",
    );
    const result = task.result ?? (message === "" ? null : redact(message));
    const changedFiles = (committed?.changedFiles ?? (writeTask ? [] : task.changedFiles)).map(
      redact,
    );
    const needsCoordinator = failure !== null || task.needsCoordinator === true;
    const needsReason = failure === null ? (task.needsCoordinatorReason ?? null) : summary;
    const outside = BotRepoWorkspace.filesOutsideScope(changedFiles, task.scope);
    const mergeNote =
      outside.length > 0 ? `Files outside scope: ${outside.slice(0, 10).join(", ")}` : null;
    const settings =
      committed && status === "completed" && repoPath ? yield* repoSettingsFor(repoPath) : null;
    const outbox = yield* makeOutboxInput({
      dedupeKey: `task-terminal:${task.id}:${dispatchId}`,
      kind: "coordinator_wake",
      runId: run.id,
      taskId: task.id,
      projectId: run.projectId,
      targetThreadId: run.coordinatorThreadId,
      senderThreadId: workerThreadId,
      text: [
        `[Bot Worker Done] ${task.id} (${task.title}): ${status}`,
        ...workerDoneDetailLines({ taskId: task.id, changedFiles, summary, result }),
        ...(committed ? [`Commit: ${committed.commitSha}`] : []),
        ...(needsReason ? [`Coordinator action: ${needsReason}`] : []),
        ...(outside.length > 0 ? [`Files outside scope: ${outside.slice(0, 10).join(", ")}`] : []),
        `Thread: ${workerThreadLink(workerThreadId, task.title)}`,
      ].join("\n"),
      mode: "queue",
      createdAt: now,
    });
    const accepted = yield* store.settleWorkerTask({
      taskId: task.id,
      workerThreadId,
      dispatchId,
      resultStatus: status,
      summary,
      result,
      board: task.board ?? null,
      changedFiles,
      needsCoordinator,
      needsCoordinatorReason: needsReason,
      settlement: {
        latestRunId,
        commitSha: committed?.commitSha ?? null,
        preCommitExitCode,
        outbox,
        mergeNote,
        ...(settings &&
        (settings.installCommand !== "" || settings.prebuildCommand !== "") &&
        repoPath &&
        targetBranch
          ? { enqueuePostMerge: { repoPath, targetBranch } }
          : {}),
      },
      now,
    });
    if (!accepted) return;

    if (committed && status === "completed") yield* clearTaskBaseline(task.id);
    yield* releaseItemsFromEndedTask(task, now);
    yield* scheduleRepoWaiters(task);
    if (isPatrolWorkerTask(task)) {
      const updatedTask = (yield* store.getTask(task.id)) ?? task;
      yield* finishPatrolWorker({ task: updatedTask, run, status, summary });
    }
    yield* maybeAutoCloseItemsForTask(task.id);
    yield* maybeTriggerPostMergeForRepo(repoPath);
    yield* flushOutbox;
    yield* publishSnapshot;
    yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
  });

  const handleTerminalWorkerRun = Effect.fn("BotCollabService.handleTerminalWorkerRun")(
    function* (input: { readonly task: BotTaskRecord; readonly eventRunId?: string }) {
      const { task } = input;
      if (!workIsWithWorker(task) && task.mergeState !== "merging") {
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) {
          yield* reclaimSettledWorkerFolder(task);
        }
        const run = yield* store.getRun(task.runId);
        if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
        return;
      }
      // The copy on the event can predate a takeover. A replaced worker must not fail the new one.
      const liveTask = yield* store.getTask(task.id);
      if (!liveTask || liveTask.takeoverState === "stopping") return;
      if (!workIsWithWorker(liveTask) && liveTask.mergeState !== "merging") return;
      if (
        liveTask.workerThreadId !== task.workerThreadId ||
        liveTask.dispatchId !== task.dispatchId
      ) {
        return;
      }
      if (liveTask.status !== "running" && liveTask.status !== "stuck") return;
      if (liveTask.dispatchId === null || liveTask.workerThreadId === null) return;
      if (
        liveTask.mergeRetryAt &&
        Date.parse(liveTask.mergeRetryAt) > (yield* Clock.currentTimeMillis)
      )
        return;
      const { dispatchId, workerThreadId } = liveTask;
      const workerRead = yield* readThreadShell(workerThreadId);
      if (workerRead._tag !== "present") return;
      const workerShell = workerRead.shell;
      if (
        workerShell.deletedAt !== null ||
        workerShell.activeRunId !== null ||
        workerShell.pendingRuntimeRequest !== null ||
        backgroundWorkHoldsCompletion(workerShell.pendingBackgroundTasks ?? [])
      )
        return;
      const records = yield* readThreadRecords(
        threadManagement.getThreadRecords(
          ThreadId.make(workerThreadId),
          ["runs", "subagents", "runtimeRequests"],
          {
            latestRunLimit: 1,
            runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
            runtimeRequestStatuses: ["pending"],
            omitSettledSubagents: true,
          },
        ),
      );
      if (records._tag === "unread") return;
      if (
        records.value.runtimeRequests.length > 0 ||
        records.value.subagents.some(subagentHoldsCompletion)
      )
        return;
      const [latestRun] = records.value.runs;
      if (
        records.value.runs.some(
          (run) =>
            run.status === "queued" ||
            run.status === "preparing" ||
            run.status === "starting" ||
            run.status === "running" ||
            run.status === "waiting",
        )
      )
        return;
      const runId = latestRun?.id ?? null;
      if (input.eventRunId !== undefined && input.eventRunId !== runId) return;
      if (
        runId !== null &&
        (yield* hasRunningWorkerTool(ThreadId.make(workerThreadId), runId)) !== false
      )
        return;
      if (yield* store.hasPendingWorkerReply({ taskId: task.id, dispatchId })) return;

      const nowMs = yield* Clock.currentTimeMillis;
      // A thread can be attached just before its initial turn is queued.
      if (
        runId === null &&
        nowMs - Date.parse(liveTask.updatedAt) < readPrepWatchdogTimeoutMs(readWatchdogTimeoutMs())
      )
        return;
      const run = yield* store.getRun(task.runId);
      if (!run) return;
      const now = yield* nowIso;
      const runtimeFailureText = [
        workerShell.lastErrorClass,
        workerShell.lastErrorCode,
        workerShell.lastError,
      ]
        .filter(Boolean)
        .join(" | ");
      if (latestRun?.status === "failed" && liveTask.mergeState !== "merging") {
        const patrol = isPatrolWorkerTask(liveTask);
        let patrolStartupFailure = false;
        if (patrol && (liveTask.modelFallbackCount ?? 0) === 0) {
          const failureRecords = yield* readThreadRecords(
            threadManagement.getThreadRecords(ThreadId.make(workerThreadId), ["turnItems"], {
              turnItemRunIds: [latestRun.id],
            }),
          );
          if (failureRecords._tag === "unread") return;
          const items = failureRecords.value.turnItems;
          patrolStartupFailure =
            isBotStartupFailure(latestRootProviderFailure(latestRun, items) ?? undefined) &&
            !items.some(
              (item) =>
                item.type !== "user_message" &&
                item.type !== "error" &&
                item.type !== "system_notice" &&
                item.type !== "handoff",
            );
        }
        const classified = patrol
          ? patrolStartupFailure
            ? { category: "provider startup", detail: "provider could not start this turn" }
            : null
          : latestRun.startedAt === null
            ? classifyRetryableModelError(runtimeFailureText)
            : null;
        if (classified !== null) {
          const coordinatorRead = yield* readThreadShell(run.coordinatorThreadId);
          if (coordinatorRead._tag === "unread") return;
          const coordinatorShell =
            coordinatorRead._tag === "present" ? coordinatorRead.shell : null;
          const fallbackReason = `${classified.category}: ${classified.detail}`;
          const failedSelection =
            task.providerInstanceId && task.model
              ? { instanceId: task.providerInstanceId, model: task.model }
              : null;
          if (failedSelection !== null) {
            yield* recordWorkerModelCooldown({
              instanceId: failedSelection.instanceId,
              model: failedSelection.model,
              reason: fallbackReason,
            });
          }
          const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
          const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;
          if (coordinatorShell && coordinatorShell.deletedAt === null && isBotOwner) {
            const activeLimit = yield* DispatchModeLimit;
            const failedKey = failedSelection ? workerModelKey(failedSelection) : "__unknown__";
            const nextTried = [...(task.modelTried ?? []), ...(failedSelection ? [failedKey] : [])];
            const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
              projectId: ProjectId.make(run.projectId),
              task: { ...task, modelTried: nextTried },
              saved: coordinatorBot.workerModelSelection,
              session: coordinatorShell.modelSelection,
              isBotOwner: true,
              patrolBot: coordinatorBot,
              parentRuntimeMode: BOT_RUNTIME_MODE,
              parentInteractionMode: minInteractionMode(
                coordinatorShell.interactionMode,
                activeLimit?.interactionMode,
              ),
            });
            const orderedUntried = orderUntriedCandidates(candidates, nextTried, preferQueueOrder);
            const cooldowns = yield* activeCooldownMap;
            const nextPick = selectCandidateFromCooldowns(orderedUntried, cooldowns);
            if (nextPick.kind !== "exhausted") {
              const currentModelKey = `${task.providerInstanceId ?? ""} / ${task.model ?? ""}`;
              const nextModelLabel = nextPick.candidate.selection
                ? formatWorkerModelLabel(nextPick.candidate.selection)
                : "next available model";
              const reset = yield* store.recordTaskModelFallback({
                taskId: task.id,
                from: currentModelKey,
                to: nextModelLabel,
                reason: fallbackReason,
                resetForRelaunch: true,
                expectedCount: task.modelFallbackCount ?? 0,
                ...(task.dispatchId ? { expectedDispatchId: task.dispatchId } : {}),
                ...(failedSelection ? { triedKey: failedKey } : {}),
                now,
              });
              if (reset) {
                const line =
                  nextPick.kind === "ready"
                    ? `Task ${task.id} (${task.title}) is still in progress: T3 moved the same task to ${nextModelLabel} and it continues there with a new worker. Do not dispatch it again. Its previous worker stopped on ${currentModelKey} (${fallbackReason}); that does not count as a failure.`
                    : `Task ${task.id} (${task.title}) is still in progress: its previous worker stopped on ${currentModelKey} (${fallbackReason}); all fallback models are cooling down so T3 queued it to continue on ${nextModelLabel} once cooldown ends. Do not dispatch it again; that does not count as a failure.`;
                yield* recordQuiet({
                  threadId: run.coordinatorThreadId,
                  dedupeKey: `worker-model-fallback-runtime:${task.id}:${task.dispatchId ?? ""}:${currentModelKey}`,
                  line,
                });
                yield* scheduleReadyTasks(task.runId);
                yield* publishSnapshot;
                return;
              }
            }
          }
        }
      }

      yield* finishWorkerTurn({
        task: liveTask,
        run,
        latestRunId: runId,
        providerCompleted: latestRun?.status === "completed",
        runtimeFailure: latestRun?.status === "failed" ? runtimeFailureText : "",
      });
    },
  );

  const queueWorkerTurnSettlement = Effect.fn("BotCollabService.queueWorkerTurnSettlement")(
    function* (input: Parameters<typeof handleTerminalWorkerRun>[0]) {
      const key = `${input.task.id}:${input.task.dispatchId}`;
      if (workerLandings.has(key)) return;
      workerLandings.add(key);
      yield* handleTerminalWorkerRun(input).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(
          Effect.sync(() => {
            workerLandings.delete(key);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    },
  );

  const workerLastMessage = Effect.fn("BotCollabService.workerLastMessage")(function* (
    threadId: string,
    runId: RunId | null,
  ) {
    if (runId === null) return "";
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(threadId), ["messages"], {
        messageRoles: ["assistant"],
        messageRunIds: [runId],
      })
      .pipe(Effect.option);
    if (Option.isNone(records)) return null;
    const last = records.value.messages.findLast((message) => message.text.trim() !== "");
    return last?.text.trim() ?? "";
  });

  /** Tool items that mean a worker is still doing something, not just thinking or silent. */
  const WORKER_TOOL_ITEM_TYPES = ["command_execution", "dynamic_tool", "subagent"] as const;

  const describeToolItem = (item: OrchestrationV2TurnItem): string | null => {
    switch (item.type) {
      case "command_execution":
        return `command \`${clipText(item.input, 120)}\` ${item.status}${item.exitCode === undefined ? "" : ` (exit ${item.exitCode})`}`;
      case "dynamic_tool":
        return `tool ${item.toolName ?? "(unnamed)"} ${item.status}`;
      case "subagent":
        return `subagent ${item.status}`;
      default:
        return null;
    }
  };

  /** Whether the worker's active turn has a command, tool call or subagent still running. */
  const hasRunningWorkerTool = Effect.fn("BotCollabService.hasRunningWorkerTool")(function* (
    workerThreadId: ThreadId,
    runId: RunId | null,
  ) {
    if (runId === null) return false;
    const records = yield* readThreadRecords(
      threadManagement.getThreadRecords(workerThreadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: [...WORKER_TOOL_ITEM_TYPES],
        turnItemStatuses: ["running"],
      }),
    );
    if (records._tag === "unread") return null;
    return records.value.turnItems.length > 0;
  });

  /** The worker's last tool and message of one turn, so the coordinator need not open the thread. */
  const workerTurnSnapshot = Effect.fn("BotCollabService.workerTurnSnapshot")(function* (
    threadId: string | null,
    runId: string | null,
  ) {
    const empty = { lastTool: "(none)", lastMessage: "(none)" };
    if (threadId === null || runId === null) return empty;
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(threadId), ["turnItems"], {
        turnItemRunId: RunId.make(runId),
        turnItemTypes: [...WORKER_TOOL_ITEM_TYPES, "assistant_message"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const items = (records?.turnItems ?? []).toSorted((a, b) => b.ordinal - a.ordinal);
    const lastTool = items.map(describeToolItem).find((line) => line !== null);
    const lastMessage = items.find(
      (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.trim().length > 0,
    );
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    return {
      lastTool: lastTool ? redact(lastTool) : "(none in that turn)",
      lastMessage: lastMessage ? `"${redact(clipText(lastMessage.text, 300))}"` : "(none)",
    };
  });

  const failDeletedWorkerTask = Effect.fn("BotCollabService.failDeletedWorkerTask")(function* (
    task: BotTaskRecord,
    now: string,
  ) {
    if (task.workerThreadId === null || !isRunningTaskStatus(task.status)) return;
    if (workerLandings.has(`${task.id}:${task.dispatchId}`)) return;
    const run = yield* store.getRun(task.runId);
    const reason = "Worker thread was deleted.";
    const failed = yield* store.failTaskFromNonTerminal({
      taskId: task.id,
      expectedStatuses: ["running", "stuck", "waiting_reply"],
      ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
      expectedWorkerThreadId: task.workerThreadId,
      summary: reason,
      errorMessage: reason,
      now,
      eventType: "task.failed",
      payload: { reason: "worker_thread_deleted" },
      outbox: run
        ? yield* makeWorkerFailureOutbox({
            task,
            run,
            reason,
            nextStep: "Check any work left by the worker and retry the task if it is still needed.",
            now,
          })
        : undefined,
    });
    if (!failed) return;
    yield* releaseItemsFromEndedTask(task, now);
    yield* scheduleRepoWaiters(task);
    yield* maybeAutoCloseItemsForTask(task.id);
    yield* flushOutbox;
    yield* publishSnapshot;
    if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
  });

  return {
    cooldownRetryTimers,
    withRunLock,
    launchWorkerTask,
    recomputeRunStatus,
    scheduleReadyTasks,
    scheduleRepoWaiters,
    scheduleCooldownRetry,
    keptNamedReason,
    dispatch,
    queueWorkerTurnSettlement,
    WORKER_TOOL_ITEM_TYPES,
    describeToolItem,
    hasRunningWorkerTool,
    workerTurnSnapshot,
    failDeletedWorkerTask,
  };
};
