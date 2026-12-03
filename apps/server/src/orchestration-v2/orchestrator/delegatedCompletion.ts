import {
  CommandId,
  delegatedTaskGroupId,
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import { isUndeliveredMailboxSteer } from "../NotificationMailbox.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { OrchestratorDispatchError } from "./errors.ts";
import { isLiveRun } from "./runState.ts";
import {
  delegatedCompletionIsResolved,
  delegatedCompletionWakeDetail,
  delegatedTaskTerminalStatus,
  isTerminalDelegatedTaskStatus,
  parentTaskSyncBackoff,
  selectDelegatedCompletionTasks,
} from "./delegatedTaskState.ts";
import type { makeCommandEvents } from "./commandEvents.ts";
import type { makeCommandProjection } from "./commandProjection.ts";
import type { makeRunWaits } from "./runWaits.ts";

export function makeDelegatedCompletion({
  awaitsCheckpointCapture,
  continuationRequests,
  delegatedCompletionTimers,
  delegatedTaskBackgroundWork,
  emit,
  emitQueuedRunCancellation,
  getProjectionWithPendingEvents,
  idAllocator,
  loadProjectionForCommand,
  mapDispatchError,
  projectionStore,
  threadDispatch,
  writeSystemEvents,
}: {
  readonly awaitsCheckpointCapture: ReturnType<typeof makeRunWaits>["awaitsCheckpointCapture"];
  readonly continuationRequests: Effect.Success<
    typeof ProviderContinuationRequests.ProviderContinuationRequests
  >;
  readonly delegatedCompletionTimers: FiberMap.FiberMap<RunId, unknown, unknown>;
  readonly delegatedTaskBackgroundWork: FiberSet.FiberSet<unknown, unknown>;
  readonly emit: ReturnType<typeof makeCommandEvents>["emit"];
  readonly emitQueuedRunCancellation: ReturnType<
    typeof makeCommandEvents
  >["emitQueuedRunCancellation"];
  readonly getProjectionWithPendingEvents: ReturnType<
    typeof makeCommandProjection
  >["getProjectionWithPendingEvents"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly loadProjectionForCommand: ReturnType<
    typeof makeCommandProjection
  >["loadProjectionForCommand"];
  readonly mapDispatchError: ReturnType<typeof makeCommandEvents>["mapDispatchError"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly threadDispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly writeSystemEvents: ReturnType<typeof makeCommandEvents>["writeSystemEvents"];
}) {
  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const notifyDelegatedGroups = Effect.fn("Orchestrator.notifyDelegatedGroups")(function* (
    threadId: ThreadId,
    runId?: RunId,
  ) {
    const records = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "subagents"],
      runId === undefined ? undefined : { runIds: [runId], subagentRunIds: [runId] },
    );
    if (records.thread.deletedAt !== null || records.thread.archivedAt !== null) return;
    const finishedRuns = new Set(
      records.runs.filter((run) => !isLiveRun(run)).map((run) => run.id),
    );
    const groups = new Map<string, OrchestrationV2Subagent[]>();
    for (const task of records.subagents) {
      const id = delegatedTaskGroupId(task);
      if (id === undefined || task.runId === null || !finishedRuns.has(task.runId)) continue;
      const members = groups.get(id) ?? [];
      members.push(task);
      groups.set(id, members);
    }
    const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
    const effects: PendingOrchestrationEffectV2[] = [];
    const now = yield* DateTime.now;
    const enqueue = (
      dedupeKey: string,
      text: string,
      notification: OrchestrationV2Notification,
    ) => {
      effects.push({
        id: dedupeKey,
        commandId: CommandId.make(dedupeKey),
        threadId,
        request: { type: "delegated-group.notify", dedupeKey, text, notification },
      });
    };
    for (const [groupId, members] of groups) {
      if (members.length < 2) continue;
      members.sort(
        (a, b) =>
          DateTime.toEpochMillis(a.startedAt ?? a.updatedAt) -
            DateTime.toEpochMillis(b.startedAt ?? b.updatedAt) || a.id.localeCompare(b.id),
      );
      const groupName = members[0]?.group?.name ?? "Parallel tasks";
      const terminal = members.filter((task) => isTerminalDelegatedTaskStatus(task.status));
      const unnotified = terminal.filter((task) => task.groupTerminalNotified !== true);
      for (const task of unnotified) {
        const title = task.title ?? task.prompt.split("\n")[0]?.slice(0, 120) ?? task.id;
        const outcome =
          task.status === "completed" || task.status === "failed" ? task.status : "cancelled";
        const summary = `${groupName} (${members.indexOf(task) + 1}/${members.length}) · ${title} [${task.status}]`;
        const result = task.result?.trim();
        enqueue(
          `group-child-terminal:${groupId}:${task.id}`,
          `${summary}\n${result ? result.slice(0, 2000) : `Task ${task.status}.`}` +
            (result !== undefined && result.length > 2000
              ? "… Read the full result with task_status."
              : ""),
          {
            source: {
              kind: "delegated_task",
              taskIds: [task.id],
              ...(task.childThreadId === null ? {} : { childThreadId: task.childThreadId }),
            },
            summary,
            outcome,
          },
        );
        events.push({
          type: "subagent.updated",
          threadId,
          nodeId: task.id,
          occurredAt: now,
          payload: {
            ...task,
            groupTerminalNotified: true,
            completionDelivery: { state: "disposed", observedByRunId: null },
          },
        });
      }
      if (unnotified.length > 0 && terminal.length === members.length) {
        const summary = `${groupName} · all ${members.length} tasks finished`;
        enqueue(
          `group-done:${groupId}`,
          members.some((task) => task.group?.worktree)
            ? `${summary}. The worktrees are ready for task_group_merge (groupId ${groupId}).`
            : `${summary}.`,
          { source: { kind: "system" }, summary, outcome: "completed" },
        );
      }
    }
    if (effects.length > 0) yield* writeSystemEvents(events, effects);
  });

  const recheckDelegatedGroupNotifications = (threadId: ThreadId, runId?: RunId) =>
    threadDispatch.withLock(threadId, notifyDelegatedGroups(threadId, runId)).pipe(
      Effect.retry(Schedule.recurs(2)),
      Effect.catchCause((cause) =>
        Effect.logWarning("Unable to queue delegated group notifications", { threadId, cause }),
      ),
    );

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null;

  /** Parent run and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly parentRun: OrchestrationV2Run | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
      readonly extraTasks?: ReadonlyArray<OrchestrationV2Subagent>;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.extraTasks ?? []).map((extraTask) => ({
      type: "subagent.updated" as const,
      threadId,
      ...(extraTask.runId === null ? {} : { runId: extraTask.runId }),
      nodeId: extraTask.id,
      driver: extraTask.driver,
      providerInstanceId: extraTask.providerInstanceId,
      occurredAt,
      payload: extraTask,
    })),
    ...(plan.parentRun === undefined
      ? []
      : [
          {
            type: "run.updated" as const,
            threadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt,
            payload: plan.parentRun,
          },
        ]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
            occurredAt,
            payload: plan.message,
          },
        ]),
  ];

  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, parentRunId: RunId | null) {
      const {
        thread,
        runs: [parentRun],
      } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
        runIds: parentRunId === null ? [] : [parentRunId],
      });
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null) {
        const { subagents } =
          parentRunId === null
            ? { subagents: [] }
            : yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"]);
        return {
          thread,
          parentRun,
          runs: [],
          messages: [],
          subagents: subagents.filter((task) => task.runId === parentRunId),
        };
      }
      const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [delivery.messageId],
        messageRoles: ["user"],
      });
      const deliveryRunId = messages[0]?.runId;
      const { runs, subagents } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "subagents"],
        { runIds: deliveryRunId == null ? [] : [deliveryRunId] },
      );
      return {
        thread,
        parentRun,
        runs,
        messages,
        subagents: subagents.filter((task) => task.runId === parentRunId),
      };
    });

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        delivery.taskIds.length === 0 ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      for (const run of projection.runs) {
        if (
          run.delegatedCompletion?.delivery !== undefined &&
          run.delegatedCompletion.delivery !== null
        ) {
          yield* offerDelegatedCompletionDelivery(threadId, run.id);
        }
      }
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      for (const parentRunId of parentRunIds) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRunId);
      }
    });

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
  }) {
    const { projection, now } = input;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    const threadId = projection.thread.id;
    const pendingTaskIds =
      projection.thread.archivedAt === null && projection.thread.deletedAt === null
        ? selectDelegatedCompletionTasks(parentRun, projection.subagents, now, true).ready.map(
            (task) => task.id,
          )
        : [];
    const nextDelivery =
      pendingTaskIds.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) +
                  1,
              }),
            ),
            taskIds: pendingTaskIds,
          };
    const emitEvent = emit(input.events, input.command);
    const acceptedIds = new Set(delivery.taskIds);
    const pendingIds = new Set(pendingTaskIds);
    for (const task of projection.subagents) {
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? "delivered"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        runId: parentRun.id,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          ...cohort,
          nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
          delivery: nextDelivery,
        },
      },
    });
    return parentRun.id;
  });

  const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
    "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
  )(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.taskId],
    });
    const task = projection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    const state =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? "acknowledged"
        : "disposed";
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    if (isUnobservedAcknowledgement(command)) {
      if (
        !isTerminalDelegatedTaskStatus(task.status) ||
        task.completionDelivery?.state !== "pending"
      )
        return;
      const { parentRun, ...records } = yield* readDelegatedCompletionPlanRecords(
        command.parentThreadId,
        task.runId,
      ).pipe(mapDispatchError(command));
      if (parentRun !== undefined && isLiveRun(parentRun)) return;
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      if (plan.task.completionDelivery?.state !== "pending") {
        yield* emitEvent({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: plan.task,
        });
      }
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return plan.parentRun?.id;
    }
    // task_status and t3_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      task.completionDelivery?.state === state ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        task.completionDelivery?.state === "disposed")
    ) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: task,
      });
      return;
    }
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionDelivery: {
        state,
        observedByRunId:
          command.type === "delegated_task.completion-delivery.acknowledge"
            ? command.observedByRunId
            : null,
      },
      updatedAt: now,
    };
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: updatedTask,
    });

    const {
      runs: [parentRun],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: task.runId === null ? [] : [task.runId],
    });
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined
    ) {
      return;
    }
    if (!delivery.taskIds.includes(task.id)) {
      return;
    }

    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    const clearDelivery =
      remainingTaskIds.length === 0 &&
      (deliveryRun === undefined || deliveryRun.status === "queued");
    const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
      ...cohort,
      delivery: clearDelivery
        ? null
        : {
            ...delivery,
            taskIds: remainingTaskIds,
          },
    };
    yield* emitEvent({
      type: "run.updated",
      threadId: command.parentThreadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: updatedCohort,
      },
    });

    if (deliveryRun?.status === "queued") {
      if (remainingTaskIds.length === 0) {
        const rootNodeFilter = {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        };
        yield* emitQueuedRunCancellation({
          command,
          events,
          // Attempts have no id filter; a wake that never started has no attempt to cancel.
          projection:
            deliveryRun.activeAttemptId === null
              ? {
                  attempts: [],
                  ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                }
              : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return parentRun.id;
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* loadProjectionForCommand(
          command,
          ["subagents"],
          { subagentIds: remainingTaskIds },
        );
        yield* emitEvent({
          type: "message.updated",
          threadId: command.parentThreadId,
          runId: deliveryRun.id,
          ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
          providerInstanceId: deliveryRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...message,
            text: delegatedCompletionWakeDetail(remainingTaskIds, remainingTasks),
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery.generation,
              taskIds: remainingTaskIds,
            },
            updatedAt: now,
          },
        });
      }
    }
    return parentRun.id;
  });

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly parentRunId: RunId;
    readonly disposition: "stopped" | "disposed";
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
    // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
    readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
  }) {
    const parentRun = input.projection.runs.find((candidate) => candidate.id === input.parentRunId);
    if (parentRun === undefined) {
      return;
    }
    const cohort = parentRun.delegatedCompletion;
    const tasks = input.projection.subagents.filter(
      (candidate) => candidate.origin === "app_owned" && candidate.runId === input.parentRunId,
    );
    if (cohort === undefined && tasks.length === 0) {
      return;
    }
    const emitEvent = emit(input.events, input.command);
    const wakeTaskIds = input.interruptedWakeTaskIds;
    const keptTaskIds = new Set(
      wakeTaskIds !== undefined && cohort?.disposition === "open"
        ? tasks
            .filter(
              (task) =>
                !wakeTaskIds.includes(task.id) &&
                task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed",
            )
            .map((task) => task.id)
        : [],
    );
    const nextCohort =
      keptTaskIds.size > 0
        ? cohort!
        : ({
            disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
            nextGeneration: cohort?.nextGeneration ?? 1,
            delivery: null,
          } as const);
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...parentRun,
        delegatedCompletion: nextCohort,
      },
    });
    for (const task of tasks) {
      if (
        keptTaskIds.has(task.id) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...task,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
          },
          updatedAt: input.now,
        },
      });
    }
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery ?? null);
    if (
      keptTaskIds.size === 0 &&
      input.cancelQueuedDelivery !== false &&
      deliveryRun?.status === "queued"
    ) {
      yield* emitQueuedRunCancellation({
        command: input.command,
        events: input.events,
        projection: input.projection,
        run: deliveryRun,
        now: input.now,
      });
    }
  });

  const disposeAllDelegatedCompletionCohorts = (input: {
    readonly command: OrchestrationV2Command;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
  }) =>
    Effect.forEach(
      Array.from(
        new Set([
          ...input.projection.runs
            .filter((run) => run.delegatedCompletion !== undefined)
            .map((run) => run.id),
          ...input.projection.subagents
            .filter((task) => task.origin === "app_owned" && task.runId !== null)
            .map((task) => task.runId!),
        ]),
      ),
      (parentRunId) =>
        disposeDelegatedCompletionCohort({
          ...input,
          parentRunId,
          disposition: "disposed",
        }),
      { concurrency: 1, discard: true },
    );

  type DelegatedCompletionProjection = Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "messages" | "runs" | "subagents"
  >;

  const delegatedCompletionIsOpen = (
    thread: OrchestrationV2AppThread,
    parentRun: OrchestrationV2Run | undefined,
  ): parentRun is OrchestrationV2Run =>
    parentRun !== undefined &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    (parentRun.delegatedCompletion === undefined ||
      parentRun.delegatedCompletion.disposition === "open");

  const emptyDelegatedCompletionPlan = {
    extraTasks: [] as ReadonlyArray<OrchestrationV2Subagent>,
    parentRun: undefined,
    message: undefined,
    offer: false,
    nextDeadline: undefined,
  };

  const planPendingDelegatedCompletion = Effect.fn("Orchestrator.planPendingDelegatedCompletion")(
    function* (
      projection: DelegatedCompletionProjection,
      parentRun: OrchestrationV2Run | undefined,
      now: DateTime.Utc,
    ) {
      if (!delegatedCompletionIsOpen(projection.thread, parentRun)) {
        return {
          ...emptyDelegatedCompletionPlan,
          extraTasks: projection.subagents
            .filter(
              (task) => task.origin === "app_owned" && task.completionDelivery?.state === "pending",
            )
            .map((task) => ({
              ...task,
              completionDelivery: { state: "disposed" as const, observedByRunId: null },
              updatedAt: now,
            })),
        };
      }

      const cohort = parentRun.delegatedCompletion;
      const delivery = cohort?.delivery ?? null;
      const deliveryRun = completionDeliveryRun(projection, delivery);
      const canMergeQueued =
        deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery?.messageId;
      const { ready, nextDeadline } = selectDelegatedCompletionTasks(
        parentRun,
        projection.subagents,
        now,
        canMergeQueued,
      );
      // Acceptance or termination of an in-flight wake reserves its successor.
      if (ready.length === 0 || (deliveryRun !== undefined && !canMergeQueued)) {
        return { ...emptyDelegatedCompletionPlan, nextDeadline };
      }

      const extraTasks = ready.map((task) => ({
        ...task,
        completionDelivery: { state: "claimed" as const, observedByRunId: null },
        updatedAt: now,
      }));
      const generation = delivery?.generation ?? cohort?.nextGeneration ?? 1;
      const messageId =
        delivery?.messageId ??
        (yield* mapDelegatedCompletionError(
          idAllocator.allocate.message({
            threadId: parentRun.threadId,
            ordinal:
              (yield* mapDelegatedCompletionError(
                projectionStore.getMessageCount(parentRun.threadId),
              )) + 1,
          }),
        ));
      const taskIds = Array.from(
        new Set([...(delivery?.taskIds ?? []), ...ready.map((task) => task.id)]),
      );
      const queuedMessage = canMergeQueued
        ? completionDeliveryMessage(projection, delivery)
        : undefined;
      return {
        parentRun: {
          ...parentRun,
          delegatedCompletion: {
            ...cohort,
            disposition: "open" as const,
            nextGeneration: delivery === null ? generation + 1 : cohort!.nextGeneration,
            delivery: { generation, messageId, taskIds },
          },
        },
        message:
          queuedMessage === undefined
            ? undefined
            : {
                ...queuedMessage,
                text: delegatedCompletionWakeDetail(taskIds, projection.subagents),
                delegatedCompletion: { parentRunId: parentRun.id, generation, taskIds },
                updatedAt: now,
              },
        extraTasks,
        offer: deliveryRun === undefined,
        nextDeadline,
      };
    },
  );

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: DelegatedCompletionProjection;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) {
    const { parentProjection, parentRun, updatedTask, now } = input;
    const open = delegatedCompletionIsOpen(parentProjection.thread, parentRun);
    const task: OrchestrationV2Subagent =
      delegatedCompletionIsResolved(updatedTask) ||
      (open && updatedTask.completionDelivery !== undefined)
        ? updatedTask
        : {
            ...updatedTask,
            completionDelivery: { state: open ? "pending" : "disposed", observedByRunId: null },
          };
    const { extraTasks, ...plan } = yield* planPendingDelegatedCompletion(
      {
        ...parentProjection,
        subagents: [
          ...parentProjection.subagents.filter((sibling) => sibling.id !== task.id),
          task,
        ],
      },
      parentRun,
      now,
    );
    return {
      ...plan,
      task: extraTasks.find((sibling) => sibling.id === task.id) ?? task,
      extraTasks: extraTasks.filter((sibling) => sibling.id !== task.id),
    };
  });

  const setDelegatedCompletionTimer = Effect.fn("Orchestrator.setDelegatedCompletionTimer")(
    function* (threadId: ThreadId, parentRunId: RunId, deadline: number | undefined) {
      if (deadline === undefined) {
        yield* FiberMap.remove(delegatedCompletionTimers, parentRunId);
        return;
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* FiberMap.run(
        delegatedCompletionTimers,
        parentRunId,
        Effect.sleep(Duration.millis(Math.max(0, deadline - nowMs))).pipe(
          Effect.andThen(requestDelegatedCompletionRecheck(threadId, parentRunId)),
        ),
      );
    },
  );

  const reconcileDelegatedCompletion = Effect.fn("Orchestrator.reconcileDelegatedCompletion")(
    function* (threadId: ThreadId, parentRunId: RunId) {
      const { parentRun, ...projection } = yield* readDelegatedCompletionPlanRecords(
        threadId,
        parentRunId,
      );
      const delivery = parentRun?.delegatedCompletion?.delivery;
      const deliveryRun = completionDeliveryRun(projection, delivery);
      if (
        deliveryRun !== undefined &&
        deliveryRun.userMessageId === delivery?.messageId &&
        delegatedTaskTerminalStatus(deliveryRun.status) !== null &&
        !(yield* awaitsCheckpointCapture(deliveryRun))
      ) {
        yield* finalizeDelegatedCompletionDelivery(threadId, deliveryRun.id);
        return;
      }
      const now = yield* DateTime.now;
      const plan = yield* planPendingDelegatedCompletion(projection, parentRun, now);
      const events = delegatedCompletionPlanEvents(
        threadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      );
      if (events.length > 0) {
        yield* writeSystemEvents(events, [], { updateDelegatedCompletionOnly: true });
      }
      yield* setDelegatedCompletionTimer(threadId, parentRunId, plan.nextDeadline);
      if (plan.offer || (plan.parentRun === undefined && delivery != null)) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
      }
    },
  );

  // Deadline fibers hand the recheck to a separate worker so it can replace its timer.
  const requestDelegatedCompletionRecheck = (
    threadId: ThreadId,
    parentRunId: RunId,
  ): Effect.Effect<void> =>
    FiberSet.run(
      delegatedTaskBackgroundWork,
      threadDispatch.withLock(threadId, reconcileDelegatedCompletion(threadId, parentRunId)).pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
        Effect.retry({ schedule: parentTaskSyncBackoff }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile delegated completions", {
            threadId,
            parentRunId,
            cause,
          }),
        ),
      ),
      { startImmediately: false },
    ).pipe(Effect.asVoid);

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (threadId: ThreadId, runId: RunId) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message = yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    const deliveryMessage =
      deliveryRun === undefined
        ? undefined
        : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
    const messageOwnership = deliveryMessage?.delegatedCompletion;
    if (
      deliveryRun === undefined ||
      messageOwnership === undefined ||
      delegatedTaskTerminalStatus(deliveryRun.status) === null
    )
      return;
    const parentRun = projection.runs.find(
      (candidate) => candidate.id === messageOwnership.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined ||
      delivery.messageId !== deliveryRun.userMessageId ||
      delivery.generation !== messageOwnership.generation
    ) {
      return;
    }

    const now = yield* DateTime.now;
    const canReserveFollowUp = delegatedCompletionIsOpen(projection.thread, parentRun);
    const deliveryTaskIds = new Set(delivery.taskIds);
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      NonNullable<OrchestrationV2Subagent["completionDelivery"]>
    >();
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        !deliveryTaskIds.has(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      nextTaskStates.set(task.id, {
        state:
          deliveryRun.status !== "cancelled"
            ? "delivered"
            : canReserveFollowUp
              ? "pending"
              : "disposed",
        observedByRunId: null,
      });
    }
    const selection = canReserveFollowUp
      ? selectDelegatedCompletionTasks(
          parentRun,
          projection.subagents.map((task) => ({
            ...task,
            completionDelivery: nextTaskStates.get(task.id) ?? task.completionDelivery,
          })),
          now,
          true,
        )
      : undefined;
    const nextDelivery =
      selection !== undefined && selection.ready.length > 0
        ? {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) +
                  1,
              }),
            ),
            taskIds: selection.ready.map((task) => task.id),
          }
        : null;
    if (nextDelivery !== null) {
      for (const taskId of nextDelivery.taskIds) {
        nextTaskStates.set(taskId, {
          state: "claimed",
          observedByRunId: null,
        });
      }
    }
    const updatedParentRun: OrchestrationV2Run = {
      ...parentRun,
      delegatedCompletion: {
        ...cohort,
        nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
        delivery: nextDelivery,
      },
    };
    const taskEvents = projection.subagents.flatMap((task) => {
      const completionDelivery = nextTaskStates.get(task.id);
      if (completionDelivery === undefined) {
        return [];
      }
      return [
        {
          type: "subagent.updated" as const,
          threadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: {
            ...task,
            completionDelivery,
            updatedAt: now,
          },
        },
      ];
    });
    yield* writeSystemEvents(
      [
        ...taskEvents,
        {
          type: "run.updated",
          threadId,
          runId: updatedParentRun.id,
          ...(updatedParentRun.rootNodeId === null ? {} : { nodeId: updatedParentRun.rootNodeId }),
          providerInstanceId: updatedParentRun.providerInstanceId,
          occurredAt: now,
          payload: updatedParentRun,
        },
      ],
      [],
      { updateDelegatedCompletionOnly: true },
    );
    yield* setDelegatedCompletionTimer(threadId, parentRun.id, selection?.nextDeadline);
    if (nextDelivery !== null) {
      yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
    }
  });

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    const now = yield* DateTime.now;
    const parentRunId = yield* acceptDelegatedCompletionDelivery({
      command,
      events,
      projection,
      messageId: command.messageId,
      now,
    });
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
    return parentRunId;
  });

  return {
    acceptDelegatedCompletionDelivery,
    delegatedCompletionPlanEvents,
    dispatchDelegatedTaskCompletionDeliveryResolution,
    dispatchNotificationAccepted,
    disposeAllDelegatedCompletionCohorts,
    disposeDelegatedCompletionCohort,
    finalizeDelegatedCompletionDelivery,
    isUnobservedAcknowledgement,
    offerChildTaskDeliveries,
    offerDelegatedCompletionDeliveries,
    offerDelegatedCompletionDelivery,
    planDelegatedCompletionDelivery,
    readDelegatedCompletionPlanRecords,
    recheckDelegatedGroupNotifications,
    reconcileDelegatedCompletion,
    requestDelegatedCompletionRecheck,
  };
}
