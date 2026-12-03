import {
  CommandId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2StoredEvent,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";
import { type EventSinkV2 } from "../EventSink.ts";
import type * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import {
  delegatedTaskTerminalStatus,
  isTerminalDelegatedTaskStatus,
} from "./delegatedTaskState.ts";
import { isLiveRun } from "./runState.ts";
import type { makeBotStartup } from "./botStartup.ts";
import type { makeCommandDispatch } from "./commandDispatch.ts";
import type { makeDelegatedCompletion } from "./delegatedCompletion.ts";
import type { makeDelegatedTaskResults } from "./delegatedTaskResults.ts";
import type { makeQueuedRunStart } from "./queuedRunStart.ts";
import type { makeRunWaits } from "./runWaits.ts";
import type { makeUnreadSteers } from "./unreadSteers.ts";

export function makeEventReactions({
  awaitsCheckpointCapture,
  delegatedCompletionTimers,
  dispatchWithReceiptEffect,
  eventSink,
  finalizeDelegatedCompletionDelivery,
  projectionStore,
  recheckDelegatedGroupNotifications,
  releaseUnattendedHolds,
  requestDelegatedCompletionRecheck,
  requeueUnreadSteers,
  retryBotStartup,
  retryContinuationStart,
  startNextQueuedRun,
  threadDispatch,
  updateDelegatedParentTask,
}: {
  readonly awaitsCheckpointCapture: ReturnType<typeof makeRunWaits>["awaitsCheckpointCapture"];
  readonly delegatedCompletionTimers: FiberMap.FiberMap<RunId, unknown, unknown>;
  readonly dispatchWithReceiptEffect: ReturnType<
    typeof makeCommandDispatch
  >["dispatchWithReceiptEffect"];
  readonly eventSink: EventSinkV2["Service"];
  readonly finalizeDelegatedCompletionDelivery: ReturnType<
    typeof makeDelegatedCompletion
  >["finalizeDelegatedCompletionDelivery"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly recheckDelegatedGroupNotifications: ReturnType<
    typeof makeDelegatedCompletion
  >["recheckDelegatedGroupNotifications"];
  readonly releaseUnattendedHolds: ReturnType<typeof makeQueuedRunStart>["releaseUnattendedHolds"];
  readonly requestDelegatedCompletionRecheck: ReturnType<
    typeof makeDelegatedCompletion
  >["requestDelegatedCompletionRecheck"];
  readonly requeueUnreadSteers: ReturnType<typeof makeUnreadSteers>["requeueUnreadSteers"];
  readonly retryBotStartup: ReturnType<typeof makeBotStartup>["retryBotStartup"];
  readonly retryContinuationStart: ReturnType<typeof makeQueuedRunStart>["retryContinuationStart"];
  readonly startNextQueuedRun: ReturnType<typeof makeQueuedRunStart>["startNextQueuedRun"];
  readonly threadDispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly updateDelegatedParentTask: ReturnType<
    typeof makeDelegatedTaskResults
  >["updateDelegatedParentTask"];
}) {
  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      if (
        delegatedTaskTerminalStatus(run.status) !== null &&
        !(yield* awaitsCheckpointCapture(run))
      ) {
        // Before the parent hears of the failure: a pending continuation keeps the task open.
        if (run.status === "failed" && run.restartContinuationOfRunId !== undefined) {
          yield* threadDispatch.withLock(threadId, retryContinuationStart(threadId, run.id)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to schedule a restart continuation retry", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        }
        yield* threadDispatch
          .withLock(threadId, finalizeDelegatedCompletionDelivery(threadId, run.id))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a delegated completion delivery", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? releaseUnattendedHolds(threadId, run.id)
              : Effect.void
            ).pipe(
              Effect.andThen(
                run.status === "failed"
                  ? retryBotStartup(run).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Bot startup retry could not be dispatched", {
                          threadId,
                          runId: run.id,
                          cause,
                        }),
                      ),
                    )
                  : Effect.void,
              ),
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                startNextQueuedRun(threadId, {
                  endedRunId: run.id,
                  ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
      }
      if (!isLiveRun(run) && FiberMap.hasUnsafe(delegatedCompletionTimers, run.id)) {
        yield* requestDelegatedCompletionRecheck(threadId, run.id);
      }
      yield* updateDelegatedParentTask(threadId, run.id);
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId: stored.event.threadId,
            sequence: stored.sequence,
            cause,
          }),
        ),
      ),
  );

  const startReactions = Effect.gen(function* () {
    // One thread's reactions run in event order; a reaction waiting on one thread's lock must
    // not hold up another thread's.
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

    // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
    const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);

    // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
    yield* eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            (!String(stored.commandId).startsWith("command:runtime-reconcile:") ||
              (stored.event.payload.delegatedTaskId !== undefined &&
                stored.event.payload.status === "queued" &&
                stored.event.payload.queueHeld === true)) &&
            ((stored.event.payload.delegatedTaskId !== undefined &&
              (stored.event.payload.status === "queued" ||
                stored.event.payload.status === "starting" ||
                stored.event.payload.status === "waiting")) ||
              stored.event.payload.status === "completed" ||
              stored.event.payload.status === "interrupted" ||
              stored.event.payload.status === "failed" ||
              stored.event.payload.status === "cancelled" ||
              stored.event.payload.status === "rolled_back"),
        ),
        Stream.runForEach((stored) =>
          threadReactions.run(
            stored.event.threadId,
            handleRunUpdate(stored).pipe(
              Effect.andThen(
                stored.event.type === "run.updated" && !isLiveRun(stored.event.payload)
                  ? recheckDelegatedGroupNotifications(
                      stored.event.threadId,
                      stored.event.payload.id,
                    )
                  : Effect.void,
              ),
            ),
          ),
        ),
        Effect.forkScoped,
      );

    yield* eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "running",
        ),
        Stream.runForEach(
          Effect.fn("Orchestrator.deliverDeferredSteers")(
            function* (stored) {
              if (stored.event.type !== "provider-turn.updated") return;
              const threadId = stored.event.threadId;
              const turn = stored.event.payload;
              const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                runStatuses: ["queued", "running"],
              });
              const run = projection.runs.find(
                (candidate) =>
                  candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
              );
              if (run === undefined) return;
              const pending = projection.runs
                .filter(
                  (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
                )
                .toSorted(
                  (left, right) =>
                    (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
                );
              for (const queued of pending) {
                yield* dispatchWithReceiptEffect({
                  type: "queued-message.promote-to-steer",
                  commandId: CommandId.make(
                    `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
                  ),
                  threadId,
                  queuedRunId: queued.id,
                  targetRunId: run.id,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to deliver a deferred steer", {
                      threadId,
                      runId: queued.id,
                      cause,
                    }),
                  ),
                );
              }
            },
            (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to deliver deferred steering", { cause }),
            ),
            (effect, stored) => threadReactions.run(stored.event.threadId, effect),
          ),
        ),
        Effect.forkScoped,
      );

    // A child can end its run while still waiting for work or an answer. Those can settle
    // without another run update. A background roster counts when a previously awaited task leaves.
    const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();

    const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
      const { event } = stored;
      if (event.type === "subagent.updated")
        return !isOrchestrationV2WorkActive(event.payload.status);
      if (event.type === "runtime-request.updated") return event.payload.status !== "pending";
      if (event.type !== "provider-thread.updated") return false;
      const holding = new Set(
        (event.payload.pendingBackgroundTasks ?? [])
          .filter((task) => backgroundWorkHoldsCompletion([task]))
          .map((task) => task.taskId),
      );
      const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
      if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
      else holdingTaskIdsByProviderThread.delete(event.payload.id);
      return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
    };

    const childWorkEventTypes = [
      "provider-thread.updated",
      "subagent.updated",
      "runtime-request.updated",
    ] as const;
    yield* Stream.mergeAll(
      childWorkEventTypes.map((eventType) =>
        eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType }),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.runForEach((stored) => {
        const { event } = stored;
        const task = event.type === "subagent.updated" ? event.payload : undefined;
        const state = task?.completionDelivery?.state;
        const notifyGroup =
          task?.group !== undefined &&
          task.groupTerminalNotified !== true &&
          isTerminalDelegatedTaskStatus(task.status) &&
          task.runId !== null
            ? threadReactions.run(
                event.threadId,
                recheckDelegatedGroupNotifications(event.threadId, task.runId),
              )
            : Effect.void;
        const recheck =
          task?.origin === "app_owned" &&
          task.runId !== null &&
          ((state === "pending" && isTerminalDelegatedTaskStatus(task.status)) ||
            state === "acknowledged" ||
            state === "disposed" ||
            task.cancelledRunId !== undefined)
            ? requestDelegatedCompletionRecheck(task.threadId, task.runId)
            : Effect.void;
        return settlesChildWork(stored)
          ? recheck.pipe(
              Effect.andThen(notifyGroup),
              Effect.andThen(
                threadReactions.run(event.threadId, updateDelegatedParentTask(event.threadId)),
              ),
            )
          : recheck.pipe(Effect.andThen(notifyGroup));
      }),
      Effect.forkScoped,
    );
  });

  return {
    startReactions,
  };
}
