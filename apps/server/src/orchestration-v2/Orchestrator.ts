import { type ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { CommandPolicyV2 } from "./CommandPolicy.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
} from "@t3tools/provider-core/server/handoffBudget";
import { BotCollabStore } from "../bot-collab/BotCollabStore.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import { type RuntimeModeCeiling } from "./DispatchModeLimit.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { type BotTurnPolicy } from "./BotTurnPolicy.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { ThreadForkServiceV2 } from "./ThreadForkService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type OrchestratorV2Shape } from "./orchestrator/service.ts";
import {
  OrchestratorDomainEventStreamError,
  OrchestratorProjectionError,
} from "./orchestrator/errors.ts";
import { isTerminalDelegatedTaskStatus } from "./orchestrator/delegatedTaskState.ts";
import { makeCommandEvents } from "./orchestrator/commandEvents.ts";
import { makeCommandProjection } from "./orchestrator/commandProjection.ts";
import { makeRunWaits } from "./orchestrator/runWaits.ts";
import { makeRunLaunch } from "./orchestrator/runLaunch.ts";
import { makeDelegatedCompletion } from "./orchestrator/delegatedCompletion.ts";
import { makeQueuedRunStart } from "./orchestrator/queuedRunStart.ts";
import { makeUnreadSteers } from "./orchestrator/unreadSteers.ts";
import { makeDispatchPolicy } from "./orchestrator/dispatchPolicy.ts";
import { makeThreadContextCommands } from "./orchestrator/threadContextCommands.ts";
import { makeMessageSteer } from "./orchestrator/messageSteer.ts";
import { makeQueueEdits } from "./orchestrator/queueEdits.ts";
import { makeRunInterruption } from "./orchestrator/runInterruption.ts";
import { makeMessageDispatch } from "./orchestrator/messageDispatch.ts";
import { makeNewMessageRun } from "./orchestrator/newMessageRun.ts";
import { makeDelegatedTaskCommands } from "./orchestrator/delegatedTaskCommands.ts";
import { makeRuntimeRequests } from "./orchestrator/runtimeRequests.ts";
import { makeThreadCommands } from "./orchestrator/threadCommands.ts";
import { makeWorkspacePreparation } from "./orchestrator/workspacePreparation.ts";
import { makeCommandDispatch } from "./orchestrator/commandDispatch.ts";
import { makeDelegatedTaskResults } from "./orchestrator/delegatedTaskResults.ts";
import { makeBotStartup } from "./orchestrator/botStartup.ts";
import { makeEventReactions } from "./orchestrator/eventReactions.ts";

export {
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorV2Error,
} from "./orchestrator/errors.ts";
export {
  type OrchestratorV2DispatchResult,
  type OrchestratorV2Shape,
} from "./orchestrator/service.ts";
export { threadHasUnfinishedWork, QUEUED_TURN_START_GRACE_MS } from "./orchestrator/runState.ts";
export {
  providerTurnForRun,
  shouldPrepareLegacyImportHandoff,
} from "./orchestrator/contextHistory.ts";

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "t3/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const checkpointService = yield* CheckpointServiceV2;
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const botStore = yield* Effect.serviceOption(BotCollabStore);
  const handoffTokenCap = yield* handoffTokenCapConfig.pipe(
    Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
  );
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  let botTurnPolicy: BotTurnPolicy | undefined;
  const selectBotFallback: BotTurnPolicy["selectFallback"] = (input) =>
    botTurnPolicy?.selectFallback(input) ?? Effect.succeed(null);
  const runtimePolicy = yield* RuntimePolicyV2;
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  const nativeImportLocks = yield* KeyedLock.make<ProviderThreadId>();
  const delegatedTaskBackgroundWork = yield* FiberSet.make();
  const delegatedCompletionTimers = yield* FiberMap.make<RunId>();

  // Read once: the policy is fixed for the server's life, and dispatch takes it as an input.
  const { managedPolicy } = serverSettings;

  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };

  const { emit, emitQueuedRunCancellation, makeSystemEvent, mapDispatchError, writeSystemEvents } =
    makeCommandEvents({
      eventSink,
      idAllocator,
    });

  const {
    awaitLatestRunCapture,
    awaitLaunchWorktree,
    awaitsCheckpointCapture,
    awaitsRestartContinuation,
    childAwaitsRestartContinuation,
    sessionHasBackgroundWork,
  } = makeRunWaits({
    effectOutbox,
    projectionStore,
    providerSessions,
    worktreeSetupTracker,
  });

  const {
    appOwnedSubagentParentThreadId,
    closePendingLinkRequests,
    findThread,
    getProjectionWithPendingEvents,
    liveSideChatIds,
    loadProjectionForCommand,
    nextTurnItemOrdinal,
    notificationTasks,
    readCommandProjection,
    readHandoffItems,
    readInheritedItems,
    stopReachedRun,
    subagentCount,
  } = makeCommandProjection({
    awaitsCheckpointCapture,
    emit,
    mapDispatchError,
    projectionStore,
  });

  const {
    botFallbackNotice,
    ensureGoalCommandSupported,
    goalDriverFor,
    prepareBotWrapUpHandoff,
    providerSessionIdFor,
  } = makeRunLaunch({
    botStore,
    handoffTokenCap,
    idAllocator,
    mapDispatchError,
    projectionStore,
    providerAdapters,
    providerSessions,
    readInheritedItems,
    sessionHasBackgroundWork,
  });

  const {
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
  } = makeDelegatedCompletion({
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
  });

  const {
    isStaleQuestionWake,
    releaseUnattendedHolds,
    resumeQueuedRuns,
    retryContinuationStart,
    startNextQueuedRun,
  } = makeQueuedRunStart({
    botFallbackNotice,
    checkpointService,
    commandPolicy,
    contextHandoffService,
    effectOutbox,
    emitQueuedRunCancellation,
    ensureGoalCommandSupported,
    getBotTurnPolicy: () => botTurnPolicy,
    idAllocator,
    nextTurnItemOrdinal,
    notificationTasks,
    prepareBotWrapUpHandoff,
    projectionStore,
    providerAdapters,
    providerSessionIdFor,
    providerSwitchService,
    readCommandProjection,
    readHandoffItems,
    readInheritedItems,
    runtimeModeCeiling,
    runtimePolicy,
    selectBotFallback,
    serverSettings,
    sessionHasBackgroundWork,
    threadDispatch,
    writeSystemEvents,
  });

  const { requeueUnreadSteers } = makeUnreadSteers({
    awaitsCheckpointCapture,
    dispatchWithReceiptEffect: (...args) => dispatchWithReceiptEffect(...args),
    effectOutbox,
    idAllocator,
    projectionStore,
    writeSystemEvents,
  });

  const {
    limitForbidsParkedSteer,
    refuseAboveDispatchModeLimit,
    refuseAboveRuntimeModeCeiling,
    refuseNativeSubagentMessage,
    turnStartedModes,
  } = makeDispatchPolicy({
    findThread,
    projectionStore,
    runtimeModeCeiling,
  });

  const {
    dispatchCheckpointRollback,
    dispatchCheckpointRollbackFail,
    dispatchThreadFork,
    dispatchThreadMergeBack,
  } = makeThreadContextCommands({
    commandPolicy,
    emit,
    fileSystem,
    findThread,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    path,
    projectionStore,
    projects,
    providerAdapters,
    refuseAboveDispatchModeLimit,
    taskFolderStore,
    threadForkService,
    worktreeSetupTracker,
  });

  const { dispatchQueuedRunCancel, dispatchQueuedRunEdit, dispatchQueuedRunReorder } =
    makeQueueEdits({
      disposeDelegatedCompletionCohort,
      emit,
      emitQueuedRunCancellation,
      ensureGoalCommandSupported,
      limitForbidsParkedSteer,
      loadProjectionForCommand,
    });

  const {
    cancelIdleOrphans,
    dispatchBackgroundWorkSettle,
    dispatchInterruptUnresponsive,
    dispatchRunInterrupt,
    dispatchThreadStop,
    stopRunForQueuedCommand,
    writeAppOwnedTask,
  } = makeRunInterruption({
    cascadeTerminalizeRunOwnedSubagents: RunExecutionService.cascadeTerminalizeRunOwnedSubagents,
    awaitsRestartContinuation,
    closePendingLinkRequests,
    commandPolicy,
    dispatchQueuedRunCancel,
    disposeDelegatedCompletionCohort,
    emit,
    getProjectionWithPendingEvents,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    nextTurnItemOrdinal,
    projectionStore,
    providerSessions,
    stopReachedRun,
  });

  const { dispatchQueuedMessagePromoteToSteer, dispatchSteerIntoRun, ensureSteeringMessage } =
    makeMessageSteer({
      acceptDelegatedCompletionDelivery,
      checkpointService,
      commandPolicy,
      contextHandoffService,
      emit,
      ensureGoalCommandSupported,
      goalDriverFor,
      idAllocator,
      limitForbidsParkedSteer,
      loadProjectionForCommand,
      mapDispatchError,
      nextTurnItemOrdinal,
      notificationTasks,
      providerAdapters,
      providerSessionIdFor,
      providerSessions,
      providerSwitchService,
      readHandoffItems,
      refuseAboveDispatchModeLimit,
      runtimePolicy,
      stopReachedRun,
      stopRunForQueuedCommand,
      turnStartedModes,
    });

  const { startNewMessageRun } = makeNewMessageRun({
    botFallbackNotice,
    checkpointService,
    commandPolicy,
    contextHandoffService,
    emit,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    notificationTasks,
    prepareBotWrapUpHandoff,
    projectionStore,
    providerAdapters,
    providerSessionIdFor,
    providerSwitchService,
    readHandoffItems,
    readInheritedItems,
    runtimePolicy,
    sessionHasBackgroundWork,
  });

  const { dispatchMessage } = makeMessageDispatch({
    checkpointService,
    commandPolicy,
    dispatchSteerIntoRun,
    emit,
    ensureGoalCommandSupported,
    ensureSteeringMessage,
    getProjectionWithPendingEvents,
    goalDriverFor,
    idAllocator,
    isStaleQuestionWake,
    limitForbidsParkedSteer,
    mapDispatchError,
    projectionStore,
    providerAdapters,
    providerSessions,
    runtimePolicy,
    selectBotFallback,
    startNewMessageRun,
    stopReachedRun,
    stopRunForQueuedCommand,
    worktreeSetupTracker,
  });

  const {
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskWakePolicy,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskRequest,
    dispatchRemoteDelegatedTaskStop,
    dispatchSubagentStop,
    recordSubagentFollowup,
  } = makeDelegatedTaskCommands({
    delegatedCompletionPlanEvents,
    dispatchMessage,
    emit,
    getProjectionWithPendingEvents,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    nextTurnItemOrdinal,
    planDelegatedCompletionDelivery,
    projectionStore,
    providerAdapters,
    readDelegatedCompletionPlanRecords,
    stopReachedRun,
    subagentCount,
    writeAppOwnedTask,
  });

  const {
    dispatchCreatedThreadRecord,
    dispatchFeedbackRequestRecord,
    dispatchLinkRequestRecord,
    dispatchRunOutputSubmit,
    dispatchRuntimeRequestDeliveryFail,
    dispatchRuntimeRequestRespond,
    dispatchSecretRequestRecord,
    dispatchThreadUserInputDismiss,
  } = makeRuntimeRequests({
    dispatchMessage,
    emit,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    projectionStore,
    providerSessions,
    recordSubagentFollowup,
    refuseAboveDispatchModeLimit,
    serverSettings,
    stopReachedRun,
    turnStartedModes,
  });

  const {
    dispatchGuestShare,
    dispatchProviderSessionDetach,
    dispatchPullRequestWatchSync,
    dispatchThreadCreate,
    dispatchThreadMutation,
    dispatchThreadProjectAdoptFolder,
    dispatchThreadVisit,
    emitGuestMessageSent,
    nativeImportProviderThreadId,
  } = makeThreadCommands({
    closePendingLinkRequests,
    dispatchMessage,
    dispatchQueuedRunCancel,
    dispatchRuntimeRequestRespond,
    disposeAllDelegatedCompletionCohorts,
    emit,
    eventSink,
    findThread,
    getProjectionWithPendingEvents,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    projectionStore,
    projects,
    providerAdapters,
    providerSessions,
    providerSwitchService,
    sessionHasBackgroundWork,
    stopReachedRun,
  });

  const {
    dispatchPreparedRunFail,
    dispatchPreparedRunProgress,
    dispatchPreparedRunRelease,
    dispatchPreparedRunRetry,
  } = makeWorkspacePreparation({
    checkpointService,
    emit,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    nextTurnItemOrdinal,
    runtimePolicy,
  });

  const { dispatchWithReceipt, dispatchWithReceiptEffect } = makeCommandDispatch({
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
  });

  const {
    cancelDelegatedTask,
    delegatedTaskResultPending,
    reconcileDelegatedTaskResults,
    recoverDelegatedTask,
    recoverDelegatedTasks,
    updateDelegatedParentTask,
  } = makeDelegatedTaskResults({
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
  });

  const { recoverBotStartup, retryBotStartup } = makeBotStartup({
    dispatchWithReceiptEffect,
    getBotTurnPolicy: () => botTurnPolicy,
    projectionStore,
    selectBotFallback,
    threadDispatch,
  });

  const { startReactions } = makeEventReactions({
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
  });

  yield* startReactions;

  yield* Effect.forever(
    Effect.sleep("30 seconds").pipe(Effect.andThen(reconcileDelegatedTaskResults())),
  ).pipe(Effect.forkScoped);

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  return OrchestratorV2.of({
    registerBotTurnPolicy: Effect.fn("OrchestratorV2.registerBotTurnPolicy")(function* (policy) {
      yield* Effect.sync(() => {
        botTurnPolicy = policy;
      });
    }),
    selectBotFallback,
    recoverBotStartup,
    resumeQueuedRuns,
    recoverDelegatedTasks,
    delegatedTaskTerminals: (input) =>
      eventSink
        .stream({ ...input, eventType: "subagent.updated", bounded: false })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.origin === "app_owned" &&
              isTerminalDelegatedTaskStatus(event.payload.status) &&
              event.payload.result !== null &&
              event.payload.groupTerminalNotified !== true &&
              event.payload.completedAt !== null &&
              DateTime.toEpochMillis(event.payload.completedAt) ===
                DateTime.toEpochMillis(event.occurredAt),
          ),
        ),
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore);
    }),
    dispatch: dispatchWithReceipt,
    autoArmLimitRecovery: Effect.fn("OrchestratorV2.autoArmLimitRecovery")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            thread.limitRecovery?.runId === input.limitRecovery.runId &&
            thread.limitRecovery.resetAt === input.limitRecovery.resetAt
          )
            return;
          const command = { type: "thread.metadata.update", ...input } as const;
          // A Stop that reached the run before its limit failure landed had nothing to disarm.
          const stopped = yield* stopReachedRun(command, input.threadId, input.limitRecovery.runId);
          yield* dispatchWithReceiptEffect(
            stopped
              ? {
                  ...command,
                  limitRecovery: { ...input.limitRecovery, autoResume: false, snooze: false },
                }
              : command,
          );
        }),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(function (projectId) {
      return projectionStore
        .listActiveThreads(projectId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    findGuestShareThreadId: Effect.fn("OrchestratorV2.findGuestShareThreadId")(function (shareId) {
      return projectionStore
        .findGuestShareThreadId(shareId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(Effect.map((latest) => eventSink.stream({ afterSequence: latest }))),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | TaskFolderStore.TaskFolderStore
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // Layers memoize by reference, so this is the tracker ThreadLaunchService holds workspaces in.
  Layer.provide(Layer.merge(ThreadCommandExecutor.layer, WorktreeSetupTracker.layer)),
);
