import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import * as BotVault from "./BotVault.ts";
import type { BotRunRecord, BotTaskRecord } from "./types.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  makeBotCollabError,
  BOT_RUNTIME_MODE,
  ACTIVE_TASK_STATUSES,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import {
  detectCycleInDag,
  withTakeoverSpec,
  takeoverLeftAsIs,
} from "./BotCollabServiceTaskPolicy.ts";
import {
  minRuntimeMode,
  minInteractionMode,
  type makeBotWorkerModels,
} from "./BotCollabServiceWorkerModels.ts";
import { type makeBotWorkerFolders } from "./BotCollabServiceWorkerFolders.ts";
import { type makeBotItems } from "./BotCollabServiceItems.ts";
import { type makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";

export const makeBotTaskActions = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso"> &
    Pick<ReturnType<typeof makeBotWorkerFolders>, "taskBaselines"> &
    Pick<
      ReturnType<typeof makeBotItems>,
      "syncItemsAfterTaskMutation" | "maybeAutoCloseItemsForTask" | "linkTaskToItem"
    > &
    Pick<
      ReturnType<typeof makeBotWorkerLifecycle>,
      | "scheduleRepoWaiters"
      | "recomputeRunStatus"
      | "scheduleReadyTasks"
      | "withRunLock"
      | "keptNamedReason"
      | "launchWorkerTask"
      | "scheduleCooldownRetry"
    > &
    Pick<ReturnType<typeof makeBotOutbox>, "flushOutbox" | "makeOutboxInput"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotWrapUp>, "maybeRunPendingWrapUpByThread"> &
    Pick<
      ReturnType<typeof makeBotWorkerModels>,
      "pickWorkerDefault" | "resolveTargetConfiguration"
    >,
) => {
  const {
    store,
    nowIso,
    threadManagement,
    syncItemsAfterTaskMutation,
    scheduleRepoWaiters,
    maybeAutoCloseItemsForTask,
    flushOutbox,
    publishSnapshot,
    maybeRunPendingWrapUpByThread,
    taskBaselines,
    recomputeRunStatus,
    scheduleReadyTasks,
    makeOutboxInput,
    random,
    withRunLock,
    pickWorkerDefault,
    resolveTargetConfiguration,
    keptNamedReason,
    linkTaskToItem,
    launchWorkerTask,
    scheduleCooldownRetry,
  } = deps;

  /** Takeovers a coordinator is running now. Only that call settles them. */
  const liveTakeoverIds = new Set<string>();

  const cancelTask: BotCollabService["Service"]["cancelTask"] = Effect.fn(
    "BotCollabService.cancelTask",
  )(function* (input) {
    const task = yield* store.getTask(input.taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${input.taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    if (
      input.callerThreadId !== undefined &&
      (!run || run.coordinatorThreadId !== input.callerThreadId)
    ) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread may cancel task ${input.taskId}.`,
      );
    }
    const now = yield* nowIso;
    const cancelled = yield* store.cancelTaskAtomically({ taskId: input.taskId, now });
    if (!cancelled.updated || !cancelled.task) {
      return yield* makeBotCollabError(
        "already_settled",
        `Task ${input.taskId} cannot be cancelled while landing or after it has settled.`,
      );
    }
    if (cancelled.task.workerThreadId) {
      yield* threadManagement
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`bot:cancel:${input.taskId}:${now}`),
          threadId: ThreadId.make(cancelled.task.workerThreadId),
          reason: "Cancelled by user from Bot panel.",
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    if (run) {
      yield* syncItemsAfterTaskMutation({
        coordinatorThreadId: run.coordinatorThreadId,
        affectedTaskId: input.taskId,
        now,
      });
    }
    yield* scheduleRepoWaiters(cancelled.task);
    yield* maybeAutoCloseItemsForTask(input.taskId);
    yield* flushOutbox;
    yield* publishSnapshot;
    if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
    return (yield* store.getTask(input.taskId)) ?? cancelled.task;
  });

  /** The owner's panel acts on tasks of a live Bot only. */
  const requireLiveBotTask = Effect.fn("BotCollabService.requireLiveBotTask")(function* (
    taskId: string,
  ) {
    const task = yield* store.getTask(taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    const bot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
    if (!run || !bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("bot_not_found", `Task ${taskId} belongs to no live Bot.`);
    }
    return { task, run };
  });

  const retryTask: BotCollabService["Service"]["retryTask"] = Effect.fn(
    "BotCollabService.retryTask",
  )(function* (input) {
    const { task } = yield* requireLiveBotTask(input.taskId);
    const now = yield* nowIso;
    const reset = yield* store.retryFailedTask({ taskId: input.taskId, now });
    if (!reset) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${input.taskId} did not fail, so it cannot be retried.`,
      );
    }
    taskBaselines.delete(input.taskId);
    const run = yield* store.getRun(task.runId);
    if (run) {
      yield* syncItemsAfterTaskMutation({
        coordinatorThreadId: run.coordinatorThreadId,
        affectedTaskId: input.taskId,
        now,
      });
    }
    yield* recomputeRunStatus(task.runId);
    yield* scheduleReadyTasks(task.runId);
    yield* publishSnapshot;
    return (yield* store.getTask(input.taskId)) ?? reset;
  });

  const dismissTask: BotCollabService["Service"]["dismissTask"] = Effect.fn(
    "BotCollabService.dismissTask",
  )(function* (input) {
    yield* requireLiveBotTask(input.taskId);
    const dismissed = yield* store.dismissFailedTask({
      taskId: input.taskId,
      now: yield* nowIso,
    });
    if (!dismissed) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${input.taskId} did not fail, so there is nothing to give up on.`,
      );
    }
    yield* publishSnapshot;
    return dismissed;
  });

  const resolveConflictWithWorker: BotCollabService["Service"]["resolveConflictWithWorker"] =
    Effect.fn("BotCollabService.resolveConflictWithWorker")(function* (input) {
      const { task, run } = yield* requireLiveBotTask(input.taskId);
      if (task.workerThreadId === null || task.worktreePath === null) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${input.taskId} has no worker to hand the conflict to.`,
        );
      }
      const now = yield* nowIso;
      const resumed = yield* store.resumeConflictedTask({ taskId: input.taskId, now });
      if (!resumed) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${input.taskId} is not waiting on a merge conflict.`,
        );
      }
      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(task.workerThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      const target = task.targetBranch ?? "main";
      const outbox = yield* makeOutboxInput({
        dedupeKey: `merge-owner:${task.id}:${now}`,
        kind: "worker_reply",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: task.workerThreadId,
        senderThreadId: run.coordinatorThreadId,
        waitForRunId: shell?.activeRunId ?? null,
        text: [
          `[Bot Merge Returned]`,
          `Task: ${task.id} (${task.title})`,
          task.mergeNote ?? "The merge did not land.",
          `Your owner asked you to fix it. In your worktree ${task.worktreePath}: run \`git rebase ${target}\`, resolve any conflicts, make sure the pre-commit hook passes (install dependencies first if they are missing), then commit. You can use \`bot_worker_done\` to attach an updated report.`,
        ].join("\n"),
        mode: "queue",
        createdAt: now,
      });
      yield* store.enqueueOutbox(outbox);
      yield* flushOutbox;
      yield* publishSnapshot;
      return resumed;
    });

  const isUnstartedQueuedTask = (task: BotTaskRecord): boolean =>
    task.status === "queued" &&
    task.dispatchId === null &&
    task.workerThreadId === null &&
    task.worktreePath === null;

  const runTaskAction: BotCollabService["Service"]["taskAction"] = Effect.fn(
    "BotCollabService.taskAction",
  )(function* (input) {
    const now = yield* nowIso;

    const requireOwnedTask = Effect.fn("BotCollabService.requireOwnedTask")(function* (
      taskId: string,
    ) {
      const task = yield* store.getTask(taskId);
      if (!task) {
        return yield* makeBotCollabError("task_not_found", `Task ${taskId} was not found.`);
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${task.runId} was not found.`);
      }
      if (run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Task ${taskId} belongs to a different coordinator thread.`,
        );
      }
      return { task, run };
    });

    const forwardAmendToRunningTask = Effect.fn("BotCollabService.forwardAmendToRunningTask")(
      function* (run: BotRunRecord, task: BotTaskRecord) {
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is already ${task.status} and cannot be amended. Dispatch a new task with \`bot_dispatch\` instead.`,
          );
        }
        if (task.status === "waiting_gate") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is waiting on a decision gate and cannot be amended directly.`,
          );
        }
        if (!task.workerThreadId) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is starting up and does not have a worker thread yet; retry shortly.`,
          );
        }
        const parts: Array<string> = [];
        if (input.title?.trim()) {
          parts.push(`Updated title: ${input.title.trim()}`);
        }
        if (input.appendSpec?.trim()) {
          parts.push(input.appendSpec.trim());
        } else if (input.spec?.trim()) {
          parts.push(input.spec.trim());
        }
        if (input.note?.trim()) {
          parts.push(`Note: ${input.note.trim()}`);
        }
        if (parts.length === 0) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is already ${task.status}, so queue fields (scope/dependsOn/target) cannot be changed. Pass \`appendSpec\` or \`spec\` to forward updated instructions to its running worker thread.`,
          );
        }
        const steerText = `[Coordinator Follow-up for ${task.id}]\n${parts.join("\n\n")}`;
        const uuid = yield* random.uuidV4();
        yield* threadManagement
          .sendToThread({
            projectId: ProjectId.make(run.projectId),
            commandId: CommandId.make(`bot:steer:${task.id}:${uuid}`),
            threadId: ThreadId.make(task.workerThreadId),
            senderThreadId: input.callerThreadId,
            messageId: MessageId.make(`bot-msg:steer:${uuid}`),
            text: steerText,
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.mapError((error) =>
              makeBotCollabError(
                "orchestration_error",
                `Failed to forward update to worker thread ${task.workerThreadId}: ${String(error)}`,
              ),
            ),
          );
        yield* store.appendEvent({
          runId: run.id,
          taskId: task.id,
          eventType: "task.steered",
          payload: {
            workerThreadId: task.workerThreadId,
            previousStatus: task.status,
            message: steerText,
            note: input.note?.trim() ?? null,
          },
          createdAt: now,
        });
        yield* publishSnapshot;
        return {
          outcome: "forwarded" as const,
          message: `Task ${task.id} is already ${task.status}; forwarded the updated instructions as a steer message to worker thread ${task.workerThreadId}.`,
          task,
          forwardedToThreadId: task.workerThreadId,
        };
      },
    );

    if (input.action === "amend") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `amend`.");
      }
      if (input.spec !== undefined && input.appendSpec !== undefined) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Pass either `spec` (replace) or `appendSpec` (append), not both.",
        );
      }
      const hasMutation =
        input.title !== undefined ||
        input.spec !== undefined ||
        input.appendSpec !== undefined ||
        input.scope !== undefined ||
        input.dependsOn !== undefined ||
        input.target !== undefined ||
        input.itemId !== undefined;
      if (!hasMutation) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Provide at least one field to amend (`title`, `spec`, `appendSpec`, `scope`, `dependsOn`, `target`, or `itemId`).",
        );
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);

      const lockOutcome = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          if (!current) {
            return yield* makeBotCollabError(
              "task_not_found",
              `Task ${initialTask.id} was not found.`,
            );
          }
          if (!isUnstartedQueuedTask(current)) {
            return { kind: "forward" as const, task: current };
          }

          const allTasks = yield* store.listTasksByRun(run.id);
          const taskById = new Map(allTasks.map((t) => [t.id, t]));
          const nextTitle = input.title?.trim() || current.title;
          const nextSpec =
            input.spec !== undefined
              ? input.spec.trim()
              : input.appendSpec !== undefined
                ? `${current.spec}\n\n${input.appendSpec.trim()}`
                : current.spec;
          const nextScope =
            input.scope !== undefined
              ? BotRepoWorkspace.normalizeScope(input.scope, current.repoPath)
              : current.scope;

          let nextDependsOn = current.dependsOn;
          if (input.dependsOn !== undefined) {
            const deduped = [...new Set(input.dependsOn)];
            for (const depId of deduped) {
              if (depId === current.id) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Task ${current.id} cannot depend on itself.`,
                );
              }
              const dep = taskById.get(depId);
              if (!dep) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Dependency "${depId}" was not found in run ${run.id}.`,
                );
              }
              if (dep.status === "failed" || dep.status === "cancelled") {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Dependency "${depId}" is already ${dep.status} and cannot satisfy ${current.id}.`,
                );
              }
            }
            const adjacency = new Map<string, ReadonlyArray<string>>();
            for (const t of allTasks) {
              adjacency.set(t.id, t.id === current.id ? deduped : t.dependsOn);
            }
            const cycle = detectCycleInDag(adjacency);
            if (cycle !== null) {
              return yield* makeBotCollabError(
                "invalid_request",
                `Cyclic dependency detected in task graph: ${cycle}`,
              );
            }
            nextDependsOn = deduped;
          }

          let nextTarget = current.target;
          let nextTargetReason = current.targetReason ?? null;
          let nextRuntimeMode = current.runtimeMode;
          let nextInteractionMode = current.interactionMode;
          if (input.target !== undefined) {
            const shell = yield* threadManagement
              .getThreadShell(input.callerThreadId)
              .pipe(
                Effect.mapError((error) =>
                  makeBotCollabError("orchestration_error", String(error)),
                ),
              );
            if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
              return yield* makeBotCollabError(
                "thread_not_found",
                `Coordinator thread ${input.callerThreadId} was not found.`,
              );
            }
            const coordinatorBot = yield* store.getBotByHomeThread(input.callerThreadId);
            const coordinatorIsBot = coordinatorBot !== null && coordinatorBot.deletedAt === null;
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
            const workerDefault = yield* pickWorkerDefault({
              projectId: shell.projectId,
              saved: coordinatorIsBot ? coordinatorBot.workerModelSelection : null,
              session: shell.modelSelection,
            });
            const resolvedConfig = yield* resolveTargetConfiguration({
              projectId: shell.projectId,
              coordinatorSelection: workerDefault.selection,
              parentRuntimeMode: effectiveParentRuntime,
              parentInteractionMode: effectiveParentInteraction,
              target: coordinatorIsBot ? { ...input.target, runtimeMode: undefined } : input.target,
            });
            nextTarget = input.target;
            nextTargetReason = coordinatorIsBot
              ? keptNamedReason(
                  coordinatorBot.workerModelSelection,
                  input.target,
                  input.targetReason,
                )
              : input.targetReason?.trim() || null;
            nextRuntimeMode = coordinatorIsBot ? BOT_RUNTIME_MODE : resolvedConfig.runtimeMode;
            nextInteractionMode = resolvedConfig.interactionMode;
          }

          const coordinatorBot = yield* store.getBotByHomeThread(input.callerThreadId);
          if (input.itemId !== undefined) {
            if (!coordinatorBot || coordinatorBot.deletedAt !== null) {
              return yield* makeBotCollabError(
                "invalid_request",
                "`itemId` can only be linked from a Bot coordinator thread.",
              );
            }
            const item = yield* store.getItem(input.itemId);
            if (!item || item.botId !== coordinatorBot.id) {
              return yield* makeBotCollabError(
                "item_not_found",
                `Item ${input.itemId} was not found for this Bot.`,
              );
            }
            if (item.state === "done" || item.state === "dropped") {
              return yield* makeBotCollabError(
                "invalid_state",
                `Item #${item.number} is already ${item.state} and cannot take a new worker.`,
              );
            }
          }

          const amended = yield* store.amendQueuedTaskAtomically({
            taskId: current.id,
            runId: run.id,
            title: nextTitle,
            spec: nextSpec,
            scope: nextScope,
            dependsOn: nextDependsOn,
            target: nextTarget,
            targetReason: nextTargetReason,
            runtimeMode: nextRuntimeMode,
            interactionMode: nextInteractionMode,
            now,
            eventPayload: {
              mode: input.appendSpec !== undefined ? "append" : "replace",
              note: input.note?.trim() ?? null,
              before: {
                title: current.title,
                spec: current.spec,
                scope: current.scope,
                dependsOn: current.dependsOn,
                target: current.target,
              },
              after: {
                title: nextTitle,
                spec: nextSpec,
                scope: nextScope,
                dependsOn: nextDependsOn,
                target: nextTarget,
              },
              itemId: input.itemId ?? null,
            },
          });
          if (!amended.updated || !amended.task) {
            const latest = amended.task ?? (yield* store.getTask(current.id));
            if (!latest) {
              return yield* makeBotCollabError(
                "task_not_found",
                `Task ${current.id} was not found.`,
              );
            }
            return { kind: "forward" as const, task: latest };
          }

          if (coordinatorBot && coordinatorBot.deletedAt === null) {
            if (input.itemId !== undefined) {
              yield* linkTaskToItem({
                botId: coordinatorBot.id,
                itemId: input.itemId,
                taskId: current.id,
                taskTitle: nextTitle,
                now,
              });
            } else if (nextTitle !== current.title) {
              yield* syncItemsAfterTaskMutation({
                coordinatorThreadId: run.coordinatorThreadId,
                affectedTaskId: current.id,
                now,
              });
            }
          }

          return { kind: "amended" as const, task: amended.task };
        }),
      );

      if (lockOutcome.kind === "forward") {
        return yield* forwardAmendToRunningTask(run, lockOutcome.task);
      }
      yield* scheduleReadyTasks(run.id);
      const latest = (yield* store.getTask(lockOutcome.task.id)) ?? lockOutcome.task;
      return {
        outcome: "amended" as const,
        message: `Amended queued task ${latest.id} (${latest.title}).`,
        task: latest,
      };
    }

    if (input.action === "cancel") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `cancel`.");
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);
      const note = input.note?.trim() || "Cancelled by coordinator.";

      const cancelOutcome = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          if (!current) {
            return yield* makeBotCollabError(
              "task_not_found",
              `Task ${initialTask.id} was not found.`,
            );
          }
          if (!isUnstartedQueuedTask(current)) {
            return yield* makeBotCollabError(
              "invalid_state",
              `Only unstarted queued tasks can be cancelled with \`bot_task\`. Task ${current.id} is currently ${current.status}.`,
            );
          }

          const allTasks = yield* store.listTasksByRun(run.id);
          const taskById = new Map(allTasks.map((t) => [t.id, t]));
          const dependents = allTasks.filter(
            (t) =>
              t.id !== current.id &&
              ACTIVE_TASK_STATUSES.has(t.status) &&
              t.dependsOn.includes(current.id),
          );

          const dependentUpdates: Array<{
            readonly taskId: string;
            readonly dependsOn: ReadonlyArray<string>;
          }> = [];

          if (dependents.length > 0) {
            if (input.dependentAction === undefined) {
              const list = dependents.map((t) => `${t.id} (${t.title})`).join(", ");
              return yield* makeBotCollabError(
                "invalid_request",
                `Cannot cancel ${current.id} because downstream tasks depend on it: ${list}. Pass \`dependentAction: "remove"\` or \`dependentAction: "repoint"\` with \`replaceWithTaskId\` in the same call.`,
              );
            }
            if (input.dependentAction === "repoint") {
              const replacementId = input.replaceWithTaskId?.trim();
              if (!replacementId) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  "`replaceWithTaskId` is required when `dependentAction` is `repoint`.",
                );
              }
              if (replacementId === current.id) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  "`replaceWithTaskId` cannot be the task being cancelled.",
                );
              }
              const replacement = taskById.get(replacementId);
              if (!replacement) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Replacement task ${replacementId} was not found in run ${run.id}.`,
                );
              }
              if (replacement.status === "failed" || replacement.status === "cancelled") {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Replacement task ${replacementId} is already ${replacement.status}.`,
                );
              }
              const updatedById = new Map<string, ReadonlyArray<string>>();
              for (const depTask of dependents) {
                if (depTask.id === replacementId) {
                  return yield* makeBotCollabError(
                    "invalid_request",
                    `Repointing ${depTask.id} to ${replacementId} would create a self-dependency.`,
                  );
                }
                const nextDeps = [
                  ...new Set(
                    depTask.dependsOn.map((id) => (id === current.id ? replacementId : id)),
                  ),
                ];
                updatedById.set(depTask.id, nextDeps);
                dependentUpdates.push({ taskId: depTask.id, dependsOn: nextDeps });
              }
              const adjacency = new Map<string, ReadonlyArray<string>>();
              for (const t of allTasks) {
                if (t.id === current.id) continue;
                adjacency.set(t.id, updatedById.get(t.id) ?? t.dependsOn);
              }
              const cycle = detectCycleInDag(adjacency);
              if (cycle !== null) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Repointing dependents to ${replacementId} would create a dependency cycle: ${cycle}`,
                );
              }
            } else {
              for (const depTask of dependents) {
                const nextDeps = depTask.dependsOn.filter((id) => id !== current.id);
                dependentUpdates.push({ taskId: depTask.id, dependsOn: nextDeps });
              }
            }
          }

          const cancelled = yield* store.cancelQueuedTaskAtomically({
            taskId: current.id,
            runId: run.id,
            note,
            dependentUpdates,
            now,
            eventPayload: {
              note,
              dependentAction: input.dependentAction ?? null,
              replaceWithTaskId: input.replaceWithTaskId ?? null,
              updatedDependentTaskIds: dependentUpdates.map((d) => d.taskId),
            },
          });
          if (!cancelled.updated || !cancelled.task) {
            return yield* makeBotCollabError(
              "invalid_state",
              `Task ${current.id} was already started or settled before it could be cancelled.`,
            );
          }

          yield* syncItemsAfterTaskMutation({
            coordinatorThreadId: run.coordinatorThreadId,
            affectedTaskId: current.id,
            now,
          });
          yield* maybeAutoCloseItemsForTask(current.id);
          return {
            task: cancelled.task,
            updatedDependentTaskIds: dependentUpdates.map((d) => d.taskId),
          };
        }),
      );

      yield* scheduleReadyTasks(run.id);
      yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
      const latest = (yield* store.getTask(cancelOutcome.task.id)) ?? cancelOutcome.task;
      return {
        outcome: "cancelled" as const,
        message: `Cancelled queued task ${latest.id} (${latest.title}).`,
        task: latest,
        updatedDependentTaskIds: cancelOutcome.updatedDependentTaskIds,
      };
    }

    if (input.action === "takeover") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `takeover`.");
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);
      if (
        initialTask.status !== "running" &&
        initialTask.status !== "stuck" &&
        initialTask.status !== "waiting_reply" &&
        initialTask.takeoverState !== "stopping"
      ) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} is ${initialTask.status}. Takeover only replaces a worker that is running, stuck, or waiting for a reply.`,
        );
      }
      const workerThreadId = initialTask.workerThreadId;
      if (workerThreadId === null && initialTask.takeoverState !== "stopping") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} has no worker thread yet, so there is nothing to stop.`,
        );
      }
      const began =
        initialTask.takeoverState === "stopping"
          ? initialTask
          : yield* store.beginTakeover({ taskId: initialTask.id, now });
      if (!began) {
        const current = yield* store.getTask(initialTask.id);
        if (current?.takeoverState !== "stopping") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${initialTask.id} changed before takeover could start. No new worker was started.`,
          );
        }
      }
      const stoppingThreadId = (began ?? initialTask).workerThreadId ?? workerThreadId;
      if (stoppingThreadId === null) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} has no worker thread to stop. No new worker was started.`,
        );
      }

      const projectId = ProjectId.make(run.projectId);
      const threadId = ThreadId.make(stoppingThreadId);
      const readBusy = threadManagement.getThreadShell(threadId).pipe(
        Effect.map(
          (shell) =>
            shell !== null &&
            shell.deletedAt === null &&
            (shell.activeRunId !== null ||
              shell.pendingRuntimeRequest !== null ||
              (shell.pendingBackgroundTasks?.length ?? 0) > 0),
        ),
        Effect.orElseSucceed(() => null as boolean | null),
      );
      const waitIdle = function* () {
        const deadline = (yield* Clock.currentTimeMillis) + 12_000;
        while ((yield* Clock.currentTimeMillis) < deadline) {
          const busy = yield* readBusy;
          if (busy === false) return "idle" as const;
          yield* Effect.sleep(Duration.millis(400));
        }
        const busy = yield* readBusy;
        if (busy === false) return "idle" as const;
        if (busy === null) return "unknown" as const;
        return "busy" as const;
      };

      const uuid = yield* random.uuidV4();
      const interrupted = yield* threadManagement
        .interruptThread({
          projectId,
          commandId: CommandId.make(`bot:takeover-stop:${initialTask.id}:${uuid}`),
          threadId,
          reason: "Coordinator takeover is replacing this worker.",
        })
        .pipe(Effect.result);
      let settled = yield* Effect.gen(waitIdle);
      if (settled !== "idle") {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        yield* threadManagement
          .forceStopThread({
            threadId,
            ...(shell?.activeRunId ? { runId: shell.activeRunId } : {}),
          })
          .pipe(Effect.ignoreCause({ log: true }));
        settled = yield* Effect.gen(waitIdle);
      }
      if (settled !== "idle") {
        if (settled === "busy") yield* store.clearTakeover(initialTask.id);
        const why =
          settled === "unknown"
            ? "The worker thread could not be read."
            : interrupted._tag === "Failure"
              ? `Interrupt failed (${String(interrupted.failure)}).`
              : "The old run was still active after interrupt and force-stop.";
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} was not taken over. ${why} No new worker was started, and the folder was not reset, cleaned, or deleted.`,
        );
      }

      const note = [input.appendSpec?.trim(), input.note?.trim()]
        .filter((part): part is string => part !== undefined && part.length > 0)
        .join("\n\n");
      const launched = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          const stoppedDispatchId = (began ?? initialTask).dispatchId;
          if (!current || current.takeoverState !== "stopping" || stoppedDispatchId === null) {
            if (current?.takeoverState === "stopping") yield* store.clearTakeover(current.id);
            const latest = current ? ((yield* store.getTask(current.id)) ?? current) : null;
            return { kind: "unchanged" as const, task: latest };
          }
          const released = yield* store.releaseTakeoverForRelaunch({
            taskId: current.id,
            expectedDispatchId: stoppedDispatchId,
            spec: withTakeoverSpec(current.spec, note || undefined),
            now: yield* nowIso,
          });
          if (!released) {
            const latest = (yield* store.getTask(current.id)) ?? current;
            return { kind: "unchanged" as const, task: latest };
          }
          return yield* launchWorkerTask(run, released);
        }),
      );

      if (launched.kind === "launched" && launched.task) {
        yield* publishSnapshot;
        const folder = launched.task.worktreePath ?? "the same folder";
        return {
          outcome: "taken_over" as const,
          message: `Stopped the previous worker on task ${launched.task.id} and started a new one in ${folder}. Uncommitted changes and commits were kept.`,
          task: launched.task,
        };
      }
      if (launched.kind === "cooldown_wait") {
        yield* scheduleCooldownRetry(run.id, launched.wakeAtMs);
        yield* publishSnapshot;
        return {
          outcome: "taken_over" as const,
          message: `Stopped the previous worker on task ${initialTask.id}. The replacement waits for a model cooldown, then continues in the same folder. Nothing in the folder was reset or deleted.`,
          ...(launched.task ? { task: launched.task } : {}),
        };
      }
      if (launched.kind === "skipped" && launched.task?.status === "queued") {
        yield* publishSnapshot;
        return {
          outcome: "taken_over" as const,
          message: `Stopped the previous worker on task ${initialTask.id}. Its replacement is queued for the same folder.`,
          task: launched.task,
        };
      }
      if (launched.kind === "unchanged") {
        return yield* makeBotCollabError(
          "invalid_state",
          takeoverLeftAsIs(initialTask.id, launched.task),
        );
      }
      if (launched.kind === "failed" && launched.task !== null) yield* flushOutbox;
      const detail =
        launched.kind === "failed"
          ? (launched.task?.errorMessage ?? "The replacement failed to start.")
          : "A replacement was not started.";
      return yield* makeBotCollabError(
        "invalid_state",
        `The previous worker on task ${initialTask.id} was stopped, but ${detail} The folder was not reset, cleaned, or deleted.`,
      );
    }

    // action === "reorder"
    const hasExplicitList = input.taskIds !== undefined && input.taskIds.length > 0;
    const hasRelativeMove =
      input.taskId !== undefined &&
      (input.beforeTaskId !== undefined || input.afterTaskId !== undefined);
    if (!hasExplicitList && !hasRelativeMove) {
      return yield* makeBotCollabError(
        "invalid_request",
        "For `reorder`, pass either `taskIds` (desired order) or `taskId` with `beforeTaskId`/`afterTaskId`.",
      );
    }
    if (hasExplicitList && hasRelativeMove) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Pass either `taskIds` or `taskId` with `beforeTaskId`/`afterTaskId`, not both.",
      );
    }
    if (input.beforeTaskId !== undefined && input.afterTaskId !== undefined) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Pass either `beforeTaskId` or `afterTaskId`, not both.",
      );
    }

    const referencedIds = hasExplicitList
      ? [...new Set(input.taskIds!)]
      : [input.taskId!, (input.beforeTaskId ?? input.afterTaskId)!];
    if (hasExplicitList && referencedIds.length !== input.taskIds!.length) {
      return yield* makeBotCollabError("invalid_request", "`taskIds` contains duplicate task IDs.");
    }
    if (hasRelativeMove && referencedIds[0] === referencedIds[1]) {
      return yield* makeBotCollabError(
        "invalid_request",
        "`taskId` cannot match `beforeTaskId` or `afterTaskId`.",
      );
    }

    const firstOwned = yield* requireOwnedTask(referencedIds[0]!);
    const run = firstOwned.run;
    for (const id of referencedIds.slice(1)) {
      const owned = yield* requireOwnedTask(id);
      if (owned.run.id !== run.id) {
        return yield* makeBotCollabError(
          "invalid_request",
          `All reordered tasks must belong to the same run (${run.id}).`,
        );
      }
    }

    const reorderOutcome = yield* withRunLock(
      run.id,
      Effect.gen(function* () {
        const allTasks = yield* store.listTasksByRun(run.id);
        const queuedTasks = allTasks.filter(isUnstartedQueuedTask);
        const queuedById = new Map(queuedTasks.map((t) => [t.id, t]));
        for (const id of referencedIds) {
          if (!queuedById.has(id)) {
            const current = allTasks.find((t) => t.id === id);
            return yield* makeBotCollabError(
              "invalid_state",
              `Task ${id} is not an unstarted queued task (current status: ${current?.status ?? "unknown"}).`,
            );
          }
        }

        let orderedIds: Array<string>;
        if (hasExplicitList) {
          const explicitSet = new Set(referencedIds);
          const rest = queuedTasks.map((t) => t.id).filter((id) => !explicitSet.has(id));
          orderedIds = [...referencedIds, ...rest];
        } else {
          const movingId = input.taskId!;
          const anchorId = (input.beforeTaskId ?? input.afterTaskId)!;
          const remaining = queuedTasks.map((t) => t.id).filter((id) => id !== movingId);
          const anchorIndex = remaining.indexOf(anchorId);
          const insertAt = input.beforeTaskId !== undefined ? anchorIndex : anchorIndex + 1;
          remaining.splice(insertAt, 0, movingId);
          orderedIds = remaining;
        }

        const positionById = new Map(orderedIds.map((id, idx) => [id, idx]));
        for (const id of orderedIds) {
          const task = queuedById.get(id)!;
          const pos = positionById.get(id)!;
          for (const depId of task.dependsOn) {
            const depPos = positionById.get(depId);
            if (depPos !== undefined && pos < depPos) {
              return yield* makeBotCollabError(
                "invalid_request",
                `Cannot place ${id} before its dependency ${depId}.`,
              );
            }
          }
        }

        const reordered = yield* store.reorderQueuedTasksAtomically({
          runId: run.id,
          orderedTaskIds: orderedIds,
          now,
          eventPayload: {
            taskIds: orderedIds,
            note: input.note?.trim() ?? null,
          },
        });
        if (!reordered.updated) {
          return yield* makeBotCollabError(
            "invalid_state",
            "Queue changed concurrently (a task started running) before reordering completed.",
          );
        }
        return reordered.tasks;
      }),
    );

    yield* scheduleReadyTasks(run.id);
    const refreshed: Array<BotTaskRecord> = [];
    for (const t of reorderOutcome) {
      refreshed.push((yield* store.getTask(t.id)) ?? t);
    }
    return {
      outcome: "reordered" as const,
      message: `Reordered ${refreshed.length} queued task(s) in run ${run.id}.`,
      tasks: refreshed,
    };
  });

  /** While a takeover call runs, the watchdog leaves that task to it. */
  const taskAction: BotCollabService["Service"]["taskAction"] = Effect.fn(
    "BotCollabService.guardTaskAction",
  )(function* (input) {
    const text = [input.title, input.spec, input.appendSpec, input.note, input.targetReason]
      .filter((part) => part !== undefined)
      .join("\n");
    if (text && (yield* Effect.promise(() => BotVault.containsAnySecret(text)))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Use the vault to share credentials with workers.",
      );
    }
    const taskId = input.action === "takeover" ? input.taskId : undefined;
    if (!taskId) return yield* runTaskAction(input);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        if (liveTakeoverIds.has(taskId)) return false;
        liveTakeoverIds.add(taskId);
        return true;
      }),
      (claimed) =>
        claimed
          ? runTaskAction(input)
          : Effect.fail(
              makeBotCollabError(
                "invalid_state",
                `Task ${taskId} already has a takeover in progress.`,
              ),
            ),
      (claimed) =>
        Effect.sync(() => {
          if (claimed) liveTakeoverIds.delete(taskId);
        }),
    );
  });

  return {
    liveTakeoverIds,
    cancelTask,
    retryTask,
    dismissTask,
    resolveConflictWithWorker,
    taskAction,
  };
};
