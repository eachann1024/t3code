import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  CommandId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { isActiveRun } from "../CommandPolicy.ts";
import { type CommandReceiptStoreV2, type CommandReceiptV2 } from "../CommandReceiptStore.ts";
import { type EventSinkV2 } from "../EventSink.ts";
import { withoutGuestAttribution } from "../GuestShareDecider.ts";
import { withCommandMetrics } from "../../observability/Metrics.ts";
import type {
  OrchestrationEffectRequestV2,
  PendingOrchestrationEffectV2,
} from "../EffectOutbox.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { DispatchModeLimit, type RuntimeModeCeiling } from "../DispatchModeLimit.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import { planThreadDeletion } from "../ThreadDeletion.ts";
import {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorV2Error,
  runtimePolicyCeilingCause,
} from "./errors.ts";
import {
  commandThreadId,
  mayStartSubagentFollowup,
  metadataUpdateContinuation,
  threadCreateInitialMessage,
} from "./commandInputs.ts";
import {
  delegatedTasksStopEffect,
  hasRunningDelegatedTasks,
  QUEUED_TURN_START_GRACE_MS,
} from "./runState.ts";
import {
  queuedRunModelSelection,
  usageLimitHoldsQueue,
  worktreeSetupPending,
} from "./queueState.ts";
import { type OrchestratorV2DispatchResult } from "./service.ts";
import type { makeCommandEvents } from "./commandEvents.ts";
import type { makeCommandProjection } from "./commandProjection.ts";
import type { makeDelegatedCompletion } from "./delegatedCompletion.ts";
import type { makeDelegatedTaskCommands } from "./delegatedTaskCommands.ts";
import type { makeDispatchPolicy } from "./dispatchPolicy.ts";
import type { makeMessageDispatch } from "./messageDispatch.ts";
import type { makeMessageSteer } from "./messageSteer.ts";
import type { makeQueuedRunStart } from "./queuedRunStart.ts";
import type { makeQueueEdits } from "./queueEdits.ts";
import type { makeRunInterruption } from "./runInterruption.ts";
import type { makeRuntimeRequests } from "./runtimeRequests.ts";
import type { makeRunWaits } from "./runWaits.ts";
import type { makeThreadCommands } from "./threadCommands.ts";
import type { makeThreadContextCommands } from "./threadContextCommands.ts";
import type { makeUnreadSteers } from "./unreadSteers.ts";
import type { makeWorkspacePreparation } from "./workspacePreparation.ts";

export function makeCommandDispatch({
  appOwnedSubagentParentThreadId,
  awaitLatestRunCapture,
  awaitLaunchWorktree,
  cancelIdleOrphans,
  commandReceipts,
  dispatchBackgroundWorkSettle,
  dispatchCheckpointRollback,
  dispatchCheckpointRollbackFail,
  dispatchCreatedThreadRecord,
  dispatchDelegatedTaskCompletionDeliveryResolution,
  dispatchDelegatedTaskRequest,
  dispatchDelegatedTaskWakePolicy,
  dispatchFeedbackRequestRecord,
  dispatchGuestShare,
  dispatchInterruptUnresponsive,
  dispatchLinkRequestRecord,
  dispatchMessage,
  dispatchNotificationAccepted,
  dispatchPreparedRunFail,
  dispatchPreparedRunProgress,
  dispatchPreparedRunRelease,
  dispatchPreparedRunRetry,
  dispatchProviderSessionDetach,
  dispatchPullRequestWatchSync,
  dispatchQueuedMessagePromoteToSteer,
  dispatchQueuedRunCancel,
  dispatchQueuedRunEdit,
  dispatchQueuedRunReorder,
  dispatchRemoteDelegatedTaskComplete,
  dispatchRemoteDelegatedTaskRequest,
  dispatchRemoteDelegatedTaskStop,
  dispatchRunInterrupt,
  dispatchRunOutputSubmit,
  dispatchRuntimeRequestDeliveryFail,
  dispatchRuntimeRequestRespond,
  dispatchSecretRequestRecord,
  dispatchSubagentStop,
  dispatchThreadCreate,
  dispatchThreadFork,
  dispatchThreadMergeBack,
  dispatchThreadMutation,
  dispatchThreadProjectAdoptFolder,
  dispatchThreadStop,
  dispatchThreadUserInputDismiss,
  dispatchThreadVisit,
  emit,
  emitGuestMessageSent,
  eventSink,
  findThread,
  idAllocator,
  isUnobservedAcknowledgement,
  liveSideChatIds,
  loadProjectionForCommand,
  makeSystemEvent,
  mapDispatchError,
  messageIntake,
  nativeImportLocks,
  nativeImportProviderThreadId,
  offerDelegatedCompletionDeliveries,
  offerDelegatedCompletionDelivery,
  projectionStore,
  recordSubagentFollowup,
  refuseAboveDispatchModeLimit,
  refuseAboveRuntimeModeCeiling,
  refuseNativeSubagentMessage,
  requeueUnreadSteers,
  runtimeModeCeiling,
  startNextQueuedRun,
  threadDispatch,
}: {
  readonly appOwnedSubagentParentThreadId: ReturnType<
    typeof makeCommandProjection
  >["appOwnedSubagentParentThreadId"];
  readonly awaitLatestRunCapture: ReturnType<typeof makeRunWaits>["awaitLatestRunCapture"];
  readonly awaitLaunchWorktree: ReturnType<typeof makeRunWaits>["awaitLaunchWorktree"];
  readonly cancelIdleOrphans: ReturnType<typeof makeRunInterruption>["cancelIdleOrphans"];
  readonly commandReceipts: CommandReceiptStoreV2["Service"];
  readonly dispatchBackgroundWorkSettle: ReturnType<
    typeof makeRunInterruption
  >["dispatchBackgroundWorkSettle"];
  readonly dispatchCheckpointRollback: ReturnType<
    typeof makeThreadContextCommands
  >["dispatchCheckpointRollback"];
  readonly dispatchCheckpointRollbackFail: ReturnType<
    typeof makeThreadContextCommands
  >["dispatchCheckpointRollbackFail"];
  readonly dispatchCreatedThreadRecord: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchCreatedThreadRecord"];
  readonly dispatchDelegatedTaskCompletionDeliveryResolution: ReturnType<
    typeof makeDelegatedCompletion
  >["dispatchDelegatedTaskCompletionDeliveryResolution"];
  readonly dispatchDelegatedTaskRequest: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchDelegatedTaskRequest"];
  readonly dispatchDelegatedTaskWakePolicy: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchDelegatedTaskWakePolicy"];
  readonly dispatchFeedbackRequestRecord: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchFeedbackRequestRecord"];
  readonly dispatchGuestShare: ReturnType<typeof makeThreadCommands>["dispatchGuestShare"];
  readonly dispatchInterruptUnresponsive: ReturnType<
    typeof makeRunInterruption
  >["dispatchInterruptUnresponsive"];
  readonly dispatchLinkRequestRecord: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchLinkRequestRecord"];
  readonly dispatchMessage: ReturnType<typeof makeMessageDispatch>["dispatchMessage"];
  readonly dispatchNotificationAccepted: ReturnType<
    typeof makeDelegatedCompletion
  >["dispatchNotificationAccepted"];
  readonly dispatchPreparedRunFail: ReturnType<
    typeof makeWorkspacePreparation
  >["dispatchPreparedRunFail"];
  readonly dispatchPreparedRunProgress: ReturnType<
    typeof makeWorkspacePreparation
  >["dispatchPreparedRunProgress"];
  readonly dispatchPreparedRunRelease: ReturnType<
    typeof makeWorkspacePreparation
  >["dispatchPreparedRunRelease"];
  readonly dispatchPreparedRunRetry: ReturnType<
    typeof makeWorkspacePreparation
  >["dispatchPreparedRunRetry"];
  readonly dispatchProviderSessionDetach: ReturnType<
    typeof makeThreadCommands
  >["dispatchProviderSessionDetach"];
  readonly dispatchPullRequestWatchSync: ReturnType<
    typeof makeThreadCommands
  >["dispatchPullRequestWatchSync"];
  readonly dispatchQueuedMessagePromoteToSteer: ReturnType<
    typeof makeMessageSteer
  >["dispatchQueuedMessagePromoteToSteer"];
  readonly dispatchQueuedRunCancel: ReturnType<typeof makeQueueEdits>["dispatchQueuedRunCancel"];
  readonly dispatchQueuedRunEdit: ReturnType<typeof makeQueueEdits>["dispatchQueuedRunEdit"];
  readonly dispatchQueuedRunReorder: ReturnType<typeof makeQueueEdits>["dispatchQueuedRunReorder"];
  readonly dispatchRemoteDelegatedTaskComplete: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchRemoteDelegatedTaskComplete"];
  readonly dispatchRemoteDelegatedTaskRequest: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchRemoteDelegatedTaskRequest"];
  readonly dispatchRemoteDelegatedTaskStop: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchRemoteDelegatedTaskStop"];
  readonly dispatchRunInterrupt: ReturnType<typeof makeRunInterruption>["dispatchRunInterrupt"];
  readonly dispatchRunOutputSubmit: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchRunOutputSubmit"];
  readonly dispatchRuntimeRequestDeliveryFail: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchRuntimeRequestDeliveryFail"];
  readonly dispatchRuntimeRequestRespond: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchRuntimeRequestRespond"];
  readonly dispatchSecretRequestRecord: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchSecretRequestRecord"];
  readonly dispatchSubagentStop: ReturnType<
    typeof makeDelegatedTaskCommands
  >["dispatchSubagentStop"];
  readonly dispatchThreadCreate: ReturnType<typeof makeThreadCommands>["dispatchThreadCreate"];
  readonly dispatchThreadFork: ReturnType<typeof makeThreadContextCommands>["dispatchThreadFork"];
  readonly dispatchThreadMergeBack: ReturnType<
    typeof makeThreadContextCommands
  >["dispatchThreadMergeBack"];
  readonly dispatchThreadMutation: ReturnType<typeof makeThreadCommands>["dispatchThreadMutation"];
  readonly dispatchThreadProjectAdoptFolder: ReturnType<
    typeof makeThreadCommands
  >["dispatchThreadProjectAdoptFolder"];
  readonly dispatchThreadStop: ReturnType<typeof makeRunInterruption>["dispatchThreadStop"];
  readonly dispatchThreadUserInputDismiss: ReturnType<
    typeof makeRuntimeRequests
  >["dispatchThreadUserInputDismiss"];
  readonly dispatchThreadVisit: ReturnType<typeof makeThreadCommands>["dispatchThreadVisit"];
  readonly emit: ReturnType<typeof makeCommandEvents>["emit"];
  readonly emitGuestMessageSent: ReturnType<typeof makeThreadCommands>["emitGuestMessageSent"];
  readonly eventSink: EventSinkV2["Service"];
  readonly findThread: ReturnType<typeof makeCommandProjection>["findThread"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly isUnobservedAcknowledgement: ReturnType<
    typeof makeDelegatedCompletion
  >["isUnobservedAcknowledgement"];
  readonly liveSideChatIds: ReturnType<typeof makeCommandProjection>["liveSideChatIds"];
  readonly loadProjectionForCommand: ReturnType<
    typeof makeCommandProjection
  >["loadProjectionForCommand"];
  readonly makeSystemEvent: ReturnType<typeof makeCommandEvents>["makeSystemEvent"];
  readonly mapDispatchError: ReturnType<typeof makeCommandEvents>["mapDispatchError"];
  readonly messageIntake: Effect.Success<ReturnType<typeof KeyedLock.make<ThreadId>>>;
  readonly nativeImportLocks: Effect.Success<ReturnType<typeof KeyedLock.make<ProviderThreadId>>>;
  readonly nativeImportProviderThreadId: ReturnType<
    typeof makeThreadCommands
  >["nativeImportProviderThreadId"];
  readonly offerDelegatedCompletionDeliveries: ReturnType<
    typeof makeDelegatedCompletion
  >["offerDelegatedCompletionDeliveries"];
  readonly offerDelegatedCompletionDelivery: ReturnType<
    typeof makeDelegatedCompletion
  >["offerDelegatedCompletionDelivery"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly recordSubagentFollowup: ReturnType<
    typeof makeDelegatedTaskCommands
  >["recordSubagentFollowup"];
  readonly refuseAboveDispatchModeLimit: ReturnType<
    typeof makeDispatchPolicy
  >["refuseAboveDispatchModeLimit"];
  readonly refuseAboveRuntimeModeCeiling: ReturnType<
    typeof makeDispatchPolicy
  >["refuseAboveRuntimeModeCeiling"];
  readonly refuseNativeSubagentMessage: ReturnType<
    typeof makeDispatchPolicy
  >["refuseNativeSubagentMessage"];
  readonly requeueUnreadSteers: ReturnType<typeof makeUnreadSteers>["requeueUnreadSteers"];
  readonly runtimeModeCeiling: RuntimeModeCeiling | undefined;
  readonly startNextQueuedRun: ReturnType<typeof makeQueuedRunStart>["startNextQueuedRun"];
  readonly threadDispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
}) {
  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: OrchestrationV2ServerCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
        const endedAt = latestExecutedRun(runs)?.completedAt;
        if (
          endedAt != null &&
          runs.some((run) => run.status === "queued") &&
          Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
            QUEUED_TURN_START_GRACE_MS
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run that may still start.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(deletion.threadId, [
              "runs",
              "attempts",
              "nodes",
              "runtimeRequests",
              "subagents",
              "providerSessions",
            ])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // Checked under the thread lock: a message sent since the client looked keeps the thread.
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each side chat's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(sideChatIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // A continuation would hold off the purge, and a late title would bring text back.
          cancelUnsettledEffects: {
            effectTypes: ["provider-runtime.continue", "thread-title.generate"],
            reason: "Thread deleted.",
          },
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of sideChatIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          // Archive refuses a side chat still waiting on delegated tasks, so it stays active.
          if (command.type === "thread.archive") {
            const { subagents } = yield* projectionStore
              .getThreadRecords(threadId, ["subagents"])
              .pipe(mapDispatchError(command));
            if (hasRunningDelegatedTasks(subagents)) continue;
          }
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
          );
        }
        break;
      }
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.tool-overrides.set":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) yield* refuseNativeSubagentMessage(command);
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "thread.guest-share.open":
      case "thread.guest-share.redeem":
      case "thread.guest-share.close":
      case "thread.guest-message.submit":
      case "thread.guest-message.dismiss":
        yield* dispatchGuestShare(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events, effects);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        const guestSend =
          command.guestMessageId === undefined
            ? undefined
            : yield* emitGuestMessageSent(command, command.guestMessageId, thread, events);
        const dispatched =
          guestSend === undefined
            ? withoutGuestAttribution(command)
            : {
                ...command,
                text: guestSend.text,
                context: { version: 1 as const, records: [], guest: guestSend.guest },
              };
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "turnItems", "providerSessions", "messages"],
          { turnItemTypes: ["error"], messageRoles: ["user"] },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun =
          selectedRunId === undefined
            ? undefined
            : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        if (
          usageLimitHoldsQueue(
            projection,
            nextRun === undefined
              ? projection.thread.providerInstanceId
              : queuedRunModelSelection(projection, nextRun).instanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        if (worktreeSetupPending(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        for (const run of queued) {
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, queueHeld: false },
          });
        }
        if (queued.length === 0) {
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
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.group-merge-record": {
        const records = yield* loadProjectionForCommand(command, ["subagents"], {
          subagentIds: [command.taskId],
        });
        const task = records.subagents.find((task) => task.id === command.taskId);
        if (task?.group === undefined) break;
        const now = yield* DateTime.now;
        yield* emit(
          events,
          command,
        )({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          nodeId: task.id,
          occurredAt: now,
          payload: { ...task, groupMerge: command.merge, updatedAt: now },
        });
        break;
      }
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "delegated_task.remote.complete":
        updateDelegatedCompletionOnlyRunId = yield* dispatchRemoteDelegatedTaskComplete(
          command,
          events,
        );
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      case "feedback_request.record":
        yield* dispatchFeedbackRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
    };
  });

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
  ) {
    if (receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
    }
    const dispatchThreadId = commandThreadId(command);
    // Receipts only prove execution for the thread they were recorded against.
    if (receipt.threadId !== dispatchThreadId) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: receipt.threadId,
        commandThreadId: dispatchThreadId,
      });
    }
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /** `sideChatIds` are the live side chats a delete, archive, or unarchive cascades to, read under their locks. */
  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    sideChatIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
    skipQueueStart = false,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork and merge-back sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits behind it.
    // A restart continuation resumes the ended run, so it must not be overtaken by the queue.
    // A steer follow-up takes its place first and starts the queue after it commits. A send that
    // beats the run-end reaction places the ended run's unread steers before it starts anything.
    if (
      !skipQueueStart &&
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
    }

    const plan = yield* dispatchOnce(command, sideChatIds).pipe(
      Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          isUnobservedAcknowledgement(command) ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          command.type === "thread.interrupt.unresponsive" ||
          command.type === "thread.stop" ||
          command.type === "subagent.stop" ||
          // Closing a share again, or after it ended, is not an error.
          command.type === "thread.guest-share.close" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Refusals depend on modes the user can change; a recorded rejection would block the retry.
          if (
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorRuntimeModeAboveCeilingError"
          ) {
            return yield* cause;
          }
          // Resolving a turn's policy refuses the same way, from inside the decision.
          const ceiling = runtimePolicyCeilingCause(cause);
          if (ceiling !== undefined) {
            const { threadId, runtimeMode, maxRuntimeMode, organization } = ceiling;
            return yield* new OrchestratorRuntimeModeAboveCeilingError({
              commandId: command.commandId,
              threadId,
              refused: "turn",
              runtimeMode,
              maxRuntimeMode,
              organization,
            });
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error: cause instanceof Error ? cause.message : String(cause),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          if (
            command.type === "queued-run.edit" &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }),
      ),
    );

    if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since.
      const { resultSequence, inserted } = yield* Effect.gen(function* () {
        const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
        const inserted = yield* commandReceipts.insertIfAbsent({
          commandId: command.commandId,
          threadId: commandThreadId(command),
          commandType: command.type,
          acceptedAt: yield* DateTime.now,
          resultSequence: sequence,
          status: "accepted",
          error: null,
        });
        return { resultSequence: sequence, inserted };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      if (!inserted) {
        const receipt = yield* mapDispatchError(command)(
          commandReceipts.getByCommandId(command.commandId),
        );
        if (Option.isNone(receipt)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Conflicting receipt is not a thread command receipt.",
          });
        }
        return yield* replayCommandReceipt(command, receipt.value);
      }
      return {
        sequence: resultSequence,
        storedEvents: [],
      } satisfies OrchestratorV2DispatchResult;
    }
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: command.type,
        acceptedAt,
        events:
          cancelledTask === undefined
            ? plan.events
            : [
                ...plan.events,
                yield* makeSystemEvent({
                  type: "subagent.updated",
                  threadId: cancelledTask.threadId,
                  nodeId: cancelledTask.id,
                  occurredAt: cancelledTask.updatedAt,
                  payload: cancelledTask,
                }).pipe(mapDispatchError(command)),
              ],
        effects: plan.effects,
        ...(plan.cancelUnsettledEffects === undefined
          ? {}
          : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

    if (committed.receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: committed.receipt.error ?? "Previously rejected.",
      });
    }
    // A concurrent command with this id for another thread can commit first,
    // under that thread's lock; its receipt is not this command's result.
    if (committed.receipt.threadId !== commandThreadId(command)) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: committed.receipt.threadId,
        commandThreadId: commandThreadId(command),
      });
    }
    if (
      command.type === "queue.resume" ||
      command.type === "queued-run.start" ||
      (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: command.type !== "thread.runtime-mode.set",
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      plan.updateDelegatedCompletionOnlyRunId !== undefined &&
      (command.type === "delegated_task.wake-policy" ||
        command.type === "delegated_task.remote.complete" ||
        command.type === "delegated_task.completion-delivery.acknowledge" ||
        command.type === "delegated_task.completion-delivery.dispose")
    ) {
      yield* mapDispatchError(command)(
        offerDelegatedCompletionDelivery(
          command.parentThreadId,
          plan.updateDelegatedCompletionOnlyRunId,
        ),
      );
    }

    if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(committed.committed ? {} : { replayed: true as const }),
    } satisfies OrchestratorV2DispatchResult;
  }, withCommandMetrics);

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  // dispatchWithReceiptEffect owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    if (
      command.type === "message.dispatch" &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active")
    ) {
      yield* awaitLaunchWorktree(command.threadId);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    if (command.type === "thread.create" && command.importedNativeThread !== undefined) {
      // Separate app thread locks cannot serialize the check and write of a shared provider ID.
      return yield* nativeImportLocks.withLock(
        nativeImportProviderThreadId(
          command.modelSelection.instanceId,
          command.importedNativeThread.ref,
        ),
        dispatch,
      );
    }
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock =
        source === null ||
        target !== null ||
        (command.sideChat === true && source.lineage.sideChat === true);
      return yield* skipsSourceLock
        ? dispatch
        : threadDispatch.withLock(command.sourceThreadId, dispatch);
    }
    if (
      command.type === "thread.delete" ||
      command.type === "thread.archive" ||
      command.type === "thread.unarchive"
    ) {
      const cascade = threadDispatch.withLock(
        command.threadId,
        liveSideChatIds(command.threadId).pipe(
          Effect.flatMap((sideChatIds) =>
            sideChatIds.reduce(
              (locked, sideChatId) => threadDispatch.withLock(sideChatId, locked),
              dispatchWithReceiptEffect(command, sideChatIds),
            ),
          ),
        ),
      );
      return yield* command.type === "thread.delete"
        ? threadDispatch.withDeletionLock(cascade)
        : cascade;
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch")
      return yield* messageIntake.withLock(
        message.threadId,
        mayStartSubagentFollowup(message)
          ? withSubagentParentLock(message.threadId, dispatch)
          : dispatch,
      );
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  return {
    dispatchWithReceipt,
    dispatchWithReceiptEffect,
  };
}
