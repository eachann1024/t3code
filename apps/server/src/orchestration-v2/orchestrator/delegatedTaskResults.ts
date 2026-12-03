import {
  CommandId,
  isOrchestrationV2WorkActive,
  MessageId,
  type NodeId,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../RestartBackgroundNote.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentHoldsCompletion,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@t3tools/provider-core/server/subagentProjection";
import { allowTaskTransition } from "../taskLifecycle.ts";
import {
  cancelCoversRun,
  DELEGATED_CHILD_RUN_WINDOW,
  type DelegatedChildControls,
  delegatedLifecycleState,
  delegatedTaskTerminalStatus,
  isTerminalDelegatedTaskStatus,
  parentTaskSyncRetry,
  ranSince,
  reportRunsRead,
} from "./delegatedTaskState.ts";
import { contextSourcePointForRun } from "./contextHistory.ts";
import { OrchestratorProjectionError } from "./errors.ts";
import { type OrchestratorV2Shape } from "./service.ts";
import { commandThreadId } from "./commandInputs.ts";
import { isLiveRun } from "./runState.ts";
import type { makeCommandDispatch } from "./commandDispatch.ts";
import type { makeCommandEvents } from "./commandEvents.ts";
import type { makeCommandProjection } from "./commandProjection.ts";
import type { makeDelegatedCompletion } from "./delegatedCompletion.ts";
import type { makeRunWaits } from "./runWaits.ts";
import type { makeUnreadSteers } from "./unreadSteers.ts";

export function makeDelegatedTaskResults({
  appOwnedSubagentParentThreadId,
  childAwaitsRestartContinuation,
  delegatedCompletionPlanEvents,
  delegatedTaskBackgroundWork,
  dispatchWithReceipt,
  dispatchWithReceiptEffect,
  finalizeDelegatedCompletionDelivery,
  idAllocator,
  mapDispatchError,
  offerChildTaskDeliveries,
  offerDelegatedCompletionDelivery,
  planDelegatedCompletionDelivery,
  projectionStore,
  readDelegatedCompletionPlanRecords,
  recheckDelegatedGroupNotifications,
  reconcileDelegatedCompletion,
  requeueUnreadSteers,
  threadDispatch,
  writeSystemEvents,
}: {
  readonly appOwnedSubagentParentThreadId: ReturnType<
    typeof makeCommandProjection
  >["appOwnedSubagentParentThreadId"];
  readonly childAwaitsRestartContinuation: ReturnType<
    typeof makeRunWaits
  >["childAwaitsRestartContinuation"];
  readonly delegatedCompletionPlanEvents: ReturnType<
    typeof makeDelegatedCompletion
  >["delegatedCompletionPlanEvents"];
  readonly delegatedTaskBackgroundWork: FiberSet.FiberSet<unknown, unknown>;
  readonly dispatchWithReceipt: ReturnType<typeof makeCommandDispatch>["dispatchWithReceipt"];
  readonly dispatchWithReceiptEffect: ReturnType<
    typeof makeCommandDispatch
  >["dispatchWithReceiptEffect"];
  readonly finalizeDelegatedCompletionDelivery: ReturnType<
    typeof makeDelegatedCompletion
  >["finalizeDelegatedCompletionDelivery"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly mapDispatchError: ReturnType<typeof makeCommandEvents>["mapDispatchError"];
  readonly offerChildTaskDeliveries: ReturnType<
    typeof makeDelegatedCompletion
  >["offerChildTaskDeliveries"];
  readonly offerDelegatedCompletionDelivery: ReturnType<
    typeof makeDelegatedCompletion
  >["offerDelegatedCompletionDelivery"];
  readonly planDelegatedCompletionDelivery: ReturnType<
    typeof makeDelegatedCompletion
  >["planDelegatedCompletionDelivery"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly readDelegatedCompletionPlanRecords: ReturnType<
    typeof makeDelegatedCompletion
  >["readDelegatedCompletionPlanRecords"];
  readonly recheckDelegatedGroupNotifications: ReturnType<
    typeof makeDelegatedCompletion
  >["recheckDelegatedGroupNotifications"];
  readonly reconcileDelegatedCompletion: ReturnType<
    typeof makeDelegatedCompletion
  >["reconcileDelegatedCompletion"];
  readonly requeueUnreadSteers: ReturnType<typeof makeUnreadSteers>["requeueUnreadSteers"];
  readonly threadDispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly writeSystemEvents: ReturnType<typeof makeCommandEvents>["writeSystemEvents"];
}) {
  // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
  // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
            taskId,
          ]);
          // Unawaited background tasks still allow a result but die with the process; the idle
          // timer keeps their process pinned.
          if (
            progress.state !== "result_available" ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // Shared processes unload their threads themselves; only a per-thread process lingers.
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason: "Delegated task finished.",
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads"],
      { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (
      childThreadId: ThreadId,
      taskIds: ReadonlyArray<NodeId>,
      options?: Parameters<typeof delegatedTaskProgress>[1],
    ) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      const controls: DelegatedChildControls = yield* withHeldMessages(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      );
      const progress = delegatedTaskProgress(controls, options);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all: DelegatedChildControls = yield* withHeldMessages(
          yield* readAllDelegatedChildControls(childThreadId),
        );
        return { controls: all, progress: delegatedTaskProgress(all, options) };
      }
      return { controls, progress };
    },
  );

  /**
   * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
   * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
   */
  const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: {
        readonly settledContinuationOf?: RunId;
        readonly syncRunId?: RunId;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const childRun =
        taskRuns.length === 0
          ? options.task.id === forkedFrom.nodeId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(taskRuns);
      if (childRun === undefined) return;
      let outcome = runOutcome(childRun);
      let terminalStatus = delegatedTaskTerminalStatus(outcome);
      if (terminalStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        const task = options.task;
        const status: OrchestrationV2Subagent["status"] =
          childRun.status === "queued"
            ? childRun.queueHeld === true
              ? "idle"
              : "pending"
            : childRun.status === "waiting"
              ? "waiting"
              : "running";
        if (task.result !== null || task.status === status) return;
        const from = delegatedLifecycleState(task.status);
        const to = delegatedLifecycleState(status);
        if (from !== to && !(yield* allowTaskTransition(task.id, from, to))) return;
        const parent = yield* projectionStore.getThreadRecords(
          childControls.thread.lineage.parentThreadId,
          ["nodes", "turnItems"],
          { nodeIds: [task.id], turnItemNodeIds: [task.id], turnItemTypes: ["subagent"] },
        );
        const now = yield* DateTime.now;
        const scope = {
          threadId: parent.thread.id,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
        };
        const node = parent.nodes.find((row) => row.id === task.id);
        const item = parent.turnItems.find(
          (row) => row.type === "subagent" && row.subagentId === task.id,
        );
        yield* writeSystemEvents([
          {
            ...scope,
            type: "subagent.updated",
            payload: { ...task, status, completedAt: null, updatedAt: now },
          },
          ...(node === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "node.updated" as const,
                  payload: { ...node, status, completedAt: null },
                },
              ]),
          ...(item === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: { ...item, status, completedAt: null, updatedAt: now },
                },
              ]),
        ]);
        return;
      }
      // A follow-up ends with the work it awaits, as the original task does. A cancelled task
      // does not wait for the background work its cancel is stopping.
      if (
        delegatedTaskAwaitsWork(
          taskRuns,
          options.task.cancelledRunId === undefined
            ? childControls
            : { subagents: childControls.subagents, providerThreads: [] },
        )
      )
        return;
      if (
        yield* childAwaitsRestartContinuation(
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
        )
      ) {
        return;
      }

      // A run queued behind the report can end the task without saying anything.
      const reportFrom = { ...childRun, status: outcome };
      let reportRuns = delegatedTaskReportRuns(childControls, reportFrom);
      if (!reportRunsRead(childControls, reportFrom, reportRuns)) {
        reportRuns = delegatedTaskReportRuns(
          yield* readAllDelegatedChildControls(childThreadId),
          reportFrom,
        );
      }
      const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems", "providerTurns", "attempts"],
        {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
          providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
            (run) => run.activeAttemptId ?? [],
          ),
          attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
        },
      );
      // A steered run's attempt can point at a provider turn that another attempt started.
      const attemptTurnId = childResult.attempts[0]?.providerTurnId;
      const steeredTurns =
        attemptTurnId == null ||
        childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
          ? []
          : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
              providerTurnIds: [attemptTurnId],
            })).providerTurns;
      const childProjection = {
        ...childControls,
        runs: reportRuns,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
        providerTurns: [...childResult.providerTurns, ...steeredTurns],
        attempts: childResult.attempts,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      // The task's node and turn item share its id.
      const parentTask = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "nodes", "turnItems"],
        {
          subagentIds: [options.task.id],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (task === undefined) return;
      // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
      // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
      // provider turn and interrupted nothing.
      const cancelled = cancelCoversRun(childControls, task.cancelledRunId, childRun);
      const stopped =
        task.completionDelivery?.state === "disposed" &&
        childResult.turnItems.some(
          (item) =>
            item.runId === childRun.id &&
            item.type === "run_interrupt_request" &&
            item.providerTurnId !== null,
        );
      if ((cancelled || stopped) && terminalStatus === "completed")
        outcome = terminalStatus = "interrupted";
      // Every result the child sent is among its own transfers, far fewer than the parent's.
      const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
        "contextTransfers",
      ]);
      const existingResultTransfer = childTransfers.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      if (terminalStatus === "completed" || terminalStatus === "failed") {
        const { runtimeRequests } = yield* projectionStore.getThreadRecords(
          childThreadId,
          ["runtimeRequests"],
          {
            runtimeRequestStatuses: ["pending"],
          },
        );
        if (runtimeRequests.some((request) => request.status === "pending")) return;
      }
      const report = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const output = childRun.output;
      const noOutput =
        terminalStatus === "completed" &&
        report.messageId === null &&
        report.turnItemId === null &&
        output === undefined;
      if (noOutput) terminalStatus = "failed";
      const result =
        report.messageId !== null || report.turnItemId !== null || outcome !== "completed"
          ? report
          : {
              ...report,
              text:
                output === undefined
                  ? "The delegated task's run ended without producing a result."
                  : "The delegated task returned structured output.",
            };
      const from = delegatedLifecycleState(task.status);
      const to = delegatedLifecycleState(terminalStatus);
      if (task.result !== null && isTerminalDelegatedTaskStatus(task.status)) return;
      if (from !== to && !(yield* allowTaskTransition(task.id, from, to))) return;

      const now = yield* DateTime.now;
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords({
        parentThreadId,
        parentRunId: task.runId,
      });
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        result: result.text,
        completedAt: now,
        updatedAt: now,
        // The cancelling parent gets no legacy wake, and the task records the run it settled from.
        ...(cancelled
          ? {
              cancelledRunId: childRun.id,
              completionDelivery: { state: "disposed" as const, observedByRunId: null },
            }
          : {}),
      };
      const completionPlan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        updatedTask,
        now,
      });
      const resultTransferId =
        existingResultTransfer?.id ??
        (yield* idAllocator.allocate.contextTransfer({
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          type: "subagent_result",
        }));
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      const completionEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...delegatedCompletionPlanEvents(
          parentThreadId,
          completionPlan,
          parentProjection.thread.providerInstanceId,
          now,
        ),
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: result.text,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
        ...(existingResultTransfer === undefined
          ? [
              {
                type: "context-transfer.created" as const,
                threadId: parentThreadId,
                ...(parentRun === undefined ? {} : { runId: parentRun.id }),
                providerInstanceId: childRun.providerInstanceId,
                occurredAt: now,
                payload: resultTransfer,
              },
            ]
          : []),
      ];
      yield* writeSystemEvents(completionEvents, [], { updateDelegatedCompletionOnly: true });
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
      }
    },
  );

  // A waiting run has ended its turn, so its task waits only on the work it left.
  const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
    delegatedTaskProgress({
      ...child,
      runs: child.runs.map((run) =>
        run.status === "waiting" ? { ...run, status: "completed" as const } : run,
      ),
    });

  const settleDelegatedTaskWithoutRun = Effect.fn("Orchestrator.settleDelegatedTaskWithoutRun")(
    function* (task: OrchestrationV2Subagent) {
      const now = yield* DateTime.now;
      if (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(task.updatedAt) < 30_000) return;
      if (!(yield* allowTaskTransition(task.id, delegatedLifecycleState(task.status), "failed")))
        return;
      const { nodes, turnItems } = yield* projectionStore.getThreadRecords(
        task.threadId,
        ["nodes", "turnItems"],
        {
          nodeIds: [task.id],
          turnItemNodeIds: [task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords({
        parentThreadId: task.threadId,
        parentRunId: task.runId,
      });
      const result = "The delegated task's thread has no run to complete.";
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        now,
        updatedTask: { ...task, status: "failed", result, completedAt: now, updatedAt: now },
      });
      const scope = {
        threadId: task.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
      };
      const node = nodes.find((entry) => entry.id === task.id);
      const item = turnItems.find(
        (entry) => entry.type === "subagent" && entry.subagentId === task.id,
      );
      yield* writeSystemEvents(
        [
          { ...scope, type: "subagent.updated", payload: plan.task },
          ...delegatedCompletionPlanEvents(task.threadId, plan, task.providerInstanceId, now),
          ...(node === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "node.updated" as const,
                  payload: { ...node, status: "failed" as const, completedAt: now },
                },
              ]),
          ...(item === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: {
                    ...item,
                    status: "failed" as const,
                    result,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ]),
        ],
        [],
        { updateDelegatedCompletionOnly: true },
      );
      if (plan.offer && plan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(task.threadId, plan.parentRun.id);
      }
    },
  );

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const forkedFrom = child.thread.forkedFrom;
    if (
      child.thread.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    )
      return;
    // Each task of this child names it, so the parent's other tasks stay unread.
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const resultSent = child.contextTransfers.some(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === childThreadId &&
        transfer.targetThreadId === parentThreadId,
    );
    const openTasks = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === childThreadId &&
        !(isTerminalDelegatedTaskStatus(task.status) && task.result !== null && resultSent),
    );
    const { controls: childControls, progress } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map((task) => task.id),
      {
        unsettled: openTasks.some(
          (task) => task.id === forkedFrom.nodeId && task.cancelledRunId === undefined,
        ),
      },
    );
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    const hasNoRun =
      childControls.runs.length === 0 &&
      childControls.runsFloor === undefined &&
      !childControls.subagents.some(subagentHoldsCompletion) &&
      !childControls.providerThreads.some((thread) =>
        backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
      );
    if (hasNoRun) {
      const shell = yield* projectionStore.getThreadShell(childThreadId);
      if (!shell || shell.pendingRuntimeRequest !== null || shell.activeRunId !== null) return;
      for (const task of openTasks) {
        if (isOrchestrationV2WorkActive(task.status)) yield* settleDelegatedTaskWithoutRun(task);
      }
      return;
    }
    for (const task of openTasks) {
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = task.cancelledRunId !== undefined;
      if (
        task.id === forkedFrom.nodeId &&
        (cancelled ? cancelAwaitsWork : progress.state !== "result_available")
      )
        continue;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        task,
        ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultRun !== undefined &&
      cancelCoversRun(childControls, resultTask?.cancelledRunId, resultRun);
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsRestartContinuation(
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(childThreadId, [
      "runtimeRequests",
    ]);
    const pendingQuestions = runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind === "user_input" &&
        request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"]);
    const resultRunIds = new Set<RunId>();
    let run: OrchestrationV2Run | undefined = resultRun;
    while (run !== undefined && !resultRunIds.has(run.id)) {
      resultRunIds.add(run.id);
      const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
      run =
        previousRunId === undefined
          ? undefined
          : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
            (yield* projectionStore.getRun(childThreadId, previousRunId)));
    }
    for (const request of pendingQuestions) {
      if (
        nodes.some(
          (node) =>
            node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
        )
      ) {
        yield* dispatchWithReceipt({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
          threadId: childThreadId,
          requestId: request.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to dismiss task question", {
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
    }
  });

  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // A failed attempt may have committed the result before offering its wake.
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });

  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated task update for its parent", {
          ...context,
          cause,
        }).pipe(
          Effect.andThen(
            syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
              Effect.retry({ schedule: parentTaskSyncRetry }),
              Effect.delay("1 second"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to update a delegated task for its parent", {
                  ...context,
                  cause,
                }),
              ),
              FiberSet.run(delegatedTaskBackgroundWork),
            ),
          ),
        ),
      ),
    );
  });

  const reconcileDelegatedTaskResults = Effect.fn("Orchestrator.reconcileDelegatedTaskResults")(
    function* () {
      yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
        Effect.tap((threadIds) =>
          Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
        ),
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              Effect.gen(function* () {
                const thread = yield* projectionStore.getThreadShell(threadId);
                const parentThreadId = thread?.lineage.parentThreadId;
                if (parentThreadId === undefined || parentThreadId === null) return;
                yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover terminal app-owned subagent", {
                    childThreadId: threadId,
                    cause,
                  }),
                ),
              ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
            cause,
          }),
        ),
      );
    },
  );

  const recoverDelegatedTasks = Effect.gen(function* () {
    yield* projectionStore.getRecoveryThreadIds("delegated-group-notifications").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(threadIds, (threadId) => recheckDelegatedGroupNotifications(threadId), {
          concurrency: 8,
          discard: true,
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Unable to recover delegated group notifications", { cause }),
      ),
    );
    yield* reconcileDelegatedTaskResults();
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const { runs, subagents } = yield* projectionStore.getThreadRecords(
                    threadId,
                    ["runs", "subagents"],
                    { omitSettledSubagents: true },
                  );
                  const deliveryOwners = new Map<MessageId, RunId>();
                  for (const run of runs) {
                    const delivery = run.delegatedCompletion?.delivery;
                    if (delivery != null) deliveryOwners.set(delivery.messageId, run.id);
                  }
                  const parentRunIds = new Set(deliveryOwners.values());
                  for (const task of subagents) {
                    if (
                      task.origin === "app_owned" &&
                      task.runId !== null &&
                      task.completionDelivery?.state === "pending" &&
                      isTerminalDelegatedTaskStatus(task.status)
                    )
                      parentRunIds.add(task.runId);
                  }
                  for (const run of runs) {
                    if (
                      delegatedTaskTerminalStatus(run.status) !== null &&
                      deliveryOwners.has(run.userMessageId)
                    )
                      yield* finalizeDelegatedCompletionDelivery(threadId, run.id);
                  }
                  for (const parentRunId of parentRunIds) {
                    yield* reconcileDelegatedCompletion(threadId, parentRunId);
                  }
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover delegated completion delivery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
    // Recovery leaves a steer the provider had not read pending, and no run update follows it.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to requeue an unread steer during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
  });

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      const child = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
        { messageRoles: ["user"] },
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsRestartContinuation(runs, run);
      }
      const progress = delegatedTaskProgress(child);
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsRestartContinuation(child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const message = yield* projectionStore.getRunMessage(threadId, completedRunId);
            if (message?.delegatedCompletion === undefined) return;
            // A prior attempt may have committed the next generation before offering its wake.
            yield* offerDelegatedCompletionDelivery(
              threadId,
              message.delegatedCompletion.parentRunId,
            );
            yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId);
          }),
        );
      }
      const sourceRunId = options?.sourceRunId;
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
    "Orchestrator.cancelDelegatedTask",
  )(function* (input) {
    const { command } = input;
    return yield* threadDispatch.withLock(
      input.parentThreadId,
      Effect.gen(function* () {
        const { subagents } = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
          .pipe(mapDispatchError(command));
        const task = subagents.find(
          (candidate) =>
            candidate.id === input.taskId &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === command.threadId &&
            isOrchestrationV2WorkActive(candidate.status),
        );
        const child = yield* projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads"],
            { messageRoles: ["user"] },
          )
          .pipe(mapDispatchError(command));
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const unsettled =
          followUpRun === undefined
            ? child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              progressAfterTurn(child).state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child);
        yield* threadDispatch.withLock(
          command.threadId,
          Effect.gen(function* () {
            // Hold intake closed until descendants stop and this thread's Stop commits.
            yield* input.stopDescendants((command) =>
              commandThreadId(command) === input.command.threadId
                ? dispatchWithReceiptEffect(command)
                : dispatchWithReceipt(command),
            );
            const child = yield* projectionStore
              .getThreadRecords(
                command.threadId,
                ["runs", "messages", "subagents", "providerThreads"],
                { messageRoles: ["user"] },
              )
              .pipe(mapDispatchError(command));
            const followUpRun = child.runs
              .filter((run) => run.delegatedTaskId === input.taskId)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const activeRun = child.runs
              .filter(isLiveRun)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const cancelledRun = followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun;
            const now = yield* DateTime.now;
            const cancelledTask =
              task !== undefined && unsettled && cancelledRun !== undefined
                ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                : undefined;
            // The marker, Stop receipt and interrupt outbox commit together under both locks.
            yield* dispatchWithReceiptEffect(command, [], cancelledTask);
          }),
        );
        yield* finalizeAppOwnedSubagent(command.threadId).pipe(mapDispatchError(command));
      }),
    );
  });

  return {
    cancelDelegatedTask,
    delegatedTaskResultPending,
    reconcileDelegatedTaskResults,
    recoverDelegatedTask,
    recoverDelegatedTasks,
    updateDelegatedParentTask,
  };
}
