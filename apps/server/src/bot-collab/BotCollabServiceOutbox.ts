import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import { OUTBOX_QUEUE_NOTICE_PREFIX } from "./BotCollabStoreShared.ts";
import { workIsWithWorker } from "./types.ts";
import type { BotOutboxRecord, BotRunRecord, BotTaskRecord } from "./types.ts";
import {
  makeShortId,
  isPatrolWorkerTask,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { withTakeoverSpec } from "./BotCollabServiceTaskPolicy.ts";
import { type makeBotWorkerModels } from "./BotCollabServiceWorkerModels.ts";

const OUTBOX_QUEUE_STALL_MINUTES = 5;

export const makeBotOutbox = (
  deps: {
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly maybeRunPendingWrapUpByThread: (coordinatorThreadId: string) => Effect.Effect<void>;
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "readThreadShell" | "store" | "nowIso" | "prepareWakes"
  > &
    Pick<ReturnType<typeof makeBotWorkerModels>, "selectHomeTurnFallback">,
) => {
  const {
    random,
    readThreadShell,
    store,
    nowIso,
    prepareWakes,
    selectHomeTurnFallback,
    threadManagement,
    maybeRunPendingWrapUpByThread,
    eventSink,
  } = deps;

  const outboxSemaphore = Semaphore.makeUnsafe(1);

  const makeOutboxInput = Effect.fn("BotCollabService.makeOutboxInput")(function* (input: {
    readonly dedupeKey: string;
    readonly kind: BotOutboxRecord["kind"];
    readonly runId: string;
    readonly taskId?: string | null;
    readonly projectId: string;
    readonly targetThreadId: string;
    readonly senderThreadId?: string | null;
    readonly waitForRunId?: string | null;
    readonly text: string;
    readonly mode: "auto" | "queue";
    readonly createdAt: string;
  }) {
    const uuid = yield* random.uuidV4();
    const nowMs = yield* Clock.currentTimeMillis;
    const prefix = input.kind === "worker_reply" ? "reply" : "wake";
    return {
      id: makeShortId(uuid, "botout"),
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      runId: input.runId,
      taskId: input.taskId ?? null,
      projectId: input.projectId,
      targetThreadId: input.targetThreadId,
      senderThreadId: input.senderThreadId ?? null,
      waitForRunId: input.waitForRunId ?? null,
      text: input.text,
      commandId: CommandId.make(`bot:${prefix}:${uuid}`),
      messageId: MessageId.make(`bot-msg:${prefix}:${uuid}`),
      mode: input.mode,
      nextAttemptAtMs: nowMs,
      createdAt: input.createdAt,
    } satisfies BotCollabStore.NewOutboxInput;
  });

  const makeWorkerFailureOutbox = Effect.fn("BotCollabService.makeWorkerFailureOutbox")(
    function* (input: {
      readonly task: BotTaskRecord;
      readonly run: BotRunRecord;
      readonly reason: string;
      readonly nextStep: string;
      readonly now: string;
    }) {
      const { task, run } = input;
      return yield* makeOutboxInput({
        dedupeKey: `task-terminal:${task.id}:${task.dispatchId ?? "queued"}`,
        kind: "coordinator_wake",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: run.coordinatorThreadId,
        senderThreadId: task.workerThreadId,
        text: [
          "[Bot Worker Failed]",
          `Task: ${task.id} (${task.title})`,
          `Model: ${task.providerInstanceId ?? "?"} / ${task.model ?? "?"}`,
          `Reason: ${input.reason}`,
          input.nextStep,
        ].join("\n"),
        mode: "queue",
        createdAt: input.now,
      });
    },
  );

  const isPermanentDeliveryCause = (cause: Cause.Cause<unknown>): boolean => {
    const error = Cause.squash(cause);
    if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
    const tag = (error as { readonly _tag: unknown })._tag;
    return (
      tag === "ThreadManagementThreadNotFoundError" || tag === "ThreadManagementThreadArchivedError"
    );
  };

  const settleStoppingTakeover = Effect.fn("BotCollabService.settleStoppingTakeover")(function* (
    task: BotTaskRecord,
    now: string,
  ) {
    if (task.workerThreadId !== null) {
      const read = yield* readThreadShell(task.workerThreadId);
      if (read._tag === "unread") return "unread" as const;
      const shell = read._tag === "present" ? read.shell : null;
      if (
        shell !== null &&
        shell.deletedAt === null &&
        (shell.activeRunId !== null ||
          shell.pendingRuntimeRequest !== null ||
          (shell.pendingBackgroundTasks?.length ?? 0) > 0)
      ) {
        yield* store.clearTakeover(task.id);
        return "active" as const;
      }
    }
    if (task.dispatchId !== null) {
      const released = yield* store.releaseTakeoverForRelaunch({
        taskId: task.id,
        expectedDispatchId: task.dispatchId,
        spec: withTakeoverSpec(task.spec, "Continue the interrupted takeover in this same folder."),
        now,
      });
      return released ? ("relaunched" as const) : ("cleared" as const);
    }
    yield* store.clearTakeover(task.id);
    return "cleared" as const;
  });

  const flushOutbox = Effect.gen(function* () {
    const deadWakeThreadIds = yield* outboxSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const pending = yield* store.listPendingOutbox(nowMs);
        if (pending.length === 0) return [] as Array<string>;

        const now = yield* nowIso;
        const WORKER_DONE_BATCH_MAX_WAIT_MS = 5 * 60 * 1000;
        const wakesByRunId = new Map<string, Array<(typeof pending)[number]>>();
        for (const item of pending) {
          if (item.kind !== "coordinator_wake" || item.runId === null) continue;
          const group = wakesByRunId.get(item.runId);
          if (group) group.push(item);
          else wakesByRunId.set(item.runId, [item]);
        }
        const deferredBatchRunIds = new Set<string>();
        for (const [runId, group] of wakesByRunId) {
          let allNormalCompletions = true;
          let earliestCreatedAtMs = Number.POSITIVE_INFINITY;
          for (const wake of group) {
            if (wake.taskId === null || !/^(done|task-terminal):/.test(wake.dedupeKey)) {
              allNormalCompletions = false;
              break;
            }
            const wakeTask = yield* store.getTask(wake.taskId);
            if (
              wakeTask === null ||
              wakeTask.status !== "completed" ||
              wakeTask.needsCoordinator === true ||
              isPatrolWorkerTask(wakeTask)
            ) {
              allNormalCompletions = false;
              break;
            }
            const createdMs = Date.parse(wake.createdAt);
            if (Number.isFinite(createdMs) && createdMs < earliestCreatedAtMs) {
              earliestCreatedAtMs = createdMs;
            }
          }
          if (!allNormalCompletions) continue;
          if (
            Number.isFinite(earliestCreatedAtMs) &&
            nowMs - earliestCreatedAtMs >= WORKER_DONE_BATCH_MAX_WAIT_MS
          ) {
            continue;
          }
          const runTasks = yield* store.listTasksByRun(runId);
          if (runTasks.some((t) => t.status === "running" || t.status === "stuck")) {
            deferredBatchRunIds.add(runId);
          }
        }
        const deadThreads = new Set<string>();
        const giveUpOrRetry = Effect.fn("BotCollabService.giveUpOrRetry")(function* (
          item: (typeof pending)[number],
          errMsg: string,
          permanent: boolean,
        ) {
          if (permanent || item.attempts >= 12) {
            yield* store.markOutboxDead(item.id, errMsg);
            if (item.kind === "coordinator_wake") deadThreads.add(item.targetThreadId);
            return;
          }
          const backoffMs = Math.min(60_000, 1_500 * 2 ** Math.min(item.attempts, 5));
          yield* store.markOutboxRetry(item.id, errMsg, nowMs + backoffMs);
        });
        for (const item of pending) {
          if (
            item.kind === "coordinator_wake" &&
            item.runId !== null &&
            deferredBatchRunIds.has(item.runId)
          ) {
            continue;
          }
          if (item.kind === "worker_reply" && item.taskId !== null) {
            if (item.dedupeKey.startsWith("report-reminder:")) {
              yield* store.markOutboxDead(item.id, "Worker completion is handled by the runtime.");
              continue;
            }
            const task = yield* store.getTask(item.taskId);
            if (
              !task ||
              task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.workerThreadId !== item.targetThreadId ||
              !workIsWithWorker(task)
            ) {
              yield* store.markOutboxDead(item.id, "Worker attempt is no longer current.");
              continue;
            }
            if (task.takeoverState === "stopping") continue;
          }

          const read = yield* readThreadShell(item.targetThreadId);
          if (read._tag === "unread") {
            yield* store.markOutboxRetry(
              item.id,
              "Could not read the target thread.",
              nowMs + 60_000,
            );
            continue;
          }
          const shell = read._tag === "present" ? read.shell : null;
          if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
            yield* store.markOutboxDead(
              item.id,
              `Target thread ${item.targetThreadId} is no longer available.`,
            );
            if (item.kind === "coordinator_wake") deadThreads.add(item.targetThreadId);
            continue;
          }

          if (
            item.kind === "worker_reply" &&
            item.waitForRunId !== null &&
            shell.activeRunId === item.waitForRunId
          ) {
            continue;
          }

          if (item.kind === "coordinator_wake" && !item.sendAttempted) {
            const live = yield* prepareWakes([
              { id: MessageId.make(item.messageId), text: item.text },
            ]);
            if (live.size === 0) {
              yield* store.markOutboxDead(item.id, "Bot wake was superseded.");
              deadThreads.add(item.targetThreadId);
              continue;
            }
          }
          if (
            item.kind === "coordinator_wake" &&
            !item.sendAttempted &&
            shell.activeRunId === null &&
            (yield* selectHomeTurnFallback({
              threadId: shell.id,
              projectId: shell.projectId,
              selection: shell.modelSelection,
            })) === "unavailable"
          ) {
            yield* store.markOutboxRetry(
              item.id,
              "No Bot model is currently available.",
              nowMs + 60_000,
            );
            continue;
          }
          const text = yield* store.claimOutboxSend(item.id);
          if (text === null) continue;

          const sendExit = yield* threadManagement
            .sendToThread({
              projectId: ProjectId.make(item.projectId),
              commandId: CommandId.make(item.commandId),
              threadId: ThreadId.make(item.targetThreadId),
              ...(item.senderThreadId
                ? { senderThreadId: ThreadId.make(item.senderThreadId) }
                : {}),
              messageId: MessageId.make(item.messageId),
              text,
              attachments: [],
              mode: item.mode,
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.exit);

          if (sendExit._tag === "Success") {
            if (item.kind === "coordinator_wake" && item.taskId !== null) {
              const linkedItem = yield* store.getItemByWorkerTask(item.taskId);
              if (linkedItem && linkedItem.state !== "dropped") {
                yield* store.linkItemRun({
                  botId: linkedItem.botId,
                  itemId: linkedItem.id,
                  runId: String(sendExit.value.run.id),
                  now,
                });
              }
            }
            yield* store.markOutboxDelivered(item.id, now);
          } else {
            yield* giveUpOrRetry(
              item,
              String(sendExit.cause),
              isPermanentDeliveryCause(sendExit.cause),
            );
          }
        }
        return [...deadThreads];
      }),
    );
    for (const threadId of deadWakeThreadIds) {
      yield* maybeRunPendingWrapUpByThread(threadId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const checkOutboxQueue = Effect.fn("BotCollabService.checkOutboxQueue")(
    function* () {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      const before = DateTime.formatIso(
        DateTime.subtract(now, { minutes: OUTBOX_QUEUE_STALL_MINUTES }),
      );
      for (const check of yield* store.listStalledOutbox(before)) {
        if (check.alreadyNoticed) {
          yield* store.markOutboxQueueNoticed(check.id, checkedAt);
          continue;
        }
        const id = `${OUTBOX_QUEUE_NOTICE_PREFIX}${check.id}`;
        const noticeThreadId = ThreadId.make(check.noticeThreadId);
        const noticeRunId = check.noticeRunId === null ? null : RunId.make(check.noticeRunId);
        const taskLabel = check.taskId === null ? "" : ` for task ${check.taskId}`;
        const committed = yield* eventSink
          .writeIfRunCurrent({
            threadId: ThreadId.make(check.targetThreadId),
            runId: RunId.make(check.queuedRunId),
            activeAttemptId: RunAttemptId.make(check.activeAttemptId),
            expectedStatus: "queued",
            events: [
              {
                id: EventId.make(id),
                type: "turn-item.updated",
                threadId: noticeThreadId,
                ...(noticeRunId === null ? {} : { runId: noticeRunId }),
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(id),
                  threadId: noticeThreadId,
                  runId: noticeRunId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "completed",
                  title: "Bot message stuck in queue",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "system_notice",
                  level: "warning",
                  message: `A Bot message${taskLabel} has been queued for at least ${OUTBOX_QUEUE_STALL_MINUTES} minutes. Its turn has not started.`,
                },
              },
            ],
          })
          .pipe(
            Effect.map((result) => result.committed),
            Effect.tapError((error) =>
              Effect.logWarning("Could not record a queued Bot message notice", {
                outboxId: check.id,
                error,
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
        if (committed) yield* store.markOutboxQueueNoticed(check.id, checkedAt);
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const enqueueWake = Effect.fn("BotCollabService.enqueueWake")(function* (input: {
    readonly run: BotRunRecord;
    readonly taskId?: string | null;
    readonly text: string;
    readonly dedupeKey: string;
    readonly senderThreadId?: string | null;
  }) {
    const outbox = yield* makeOutboxInput({
      dedupeKey: input.dedupeKey,
      kind: "coordinator_wake",
      runId: input.run.id,
      taskId: input.taskId ?? null,
      projectId: input.run.projectId,
      targetThreadId: input.run.coordinatorThreadId,
      senderThreadId: input.senderThreadId ?? null,
      text: input.text,
      mode: "queue",
      createdAt: yield* nowIso,
    });
    yield* store.enqueueOutbox(outbox);
  });

  const enqueueAndFlushWake = Effect.fn("BotCollabService.enqueueAndFlushWake")(function* (
    input: Parameters<typeof enqueueWake>[0],
  ) {
    yield* enqueueWake(input);
    yield* flushOutbox;
  });

  return {
    makeOutboxInput,
    makeWorkerFailureOutbox,
    settleStoppingTakeover,
    flushOutbox,
    checkOutboxQueue,
    enqueueAndFlushWake,
  };
};
