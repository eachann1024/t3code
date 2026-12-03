import {
  CommandId,
  MessageId,
  ThreadId,
  type EnvironmentId,
  computePatrolTimesOfDay,
  normalizeBotWeekdays,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotAvatarImage from "./BotAvatarImage.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import * as BotHome from "./BotHome.ts";
import * as BotLegacyMigration from "./BotLegacyMigration.ts";
import * as BotVault from "./BotVault.ts";
import type { BotCollabSnapshot } from "./types.ts";
import * as UsageService from "../usage/UsageService.ts";
import { BotCollabService } from "./BotCollabServiceTag.ts";
import { fileFailure, type PendingNativeQuestion } from "./BotCollabServiceShared.ts";
import { EVENT_CHECKPOINT_NAME, WATCHDOG_CHECK_INTERVAL_MS } from "./BotCollabServiceTaskPolicy.ts";
import { localWeekdayOfIso } from "./BotCollabServiceRoutines.ts";
import { makeBotCollabContext } from "./BotCollabServiceShared.ts";
import { makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { makeBotActivity } from "./BotCollabServiceActivity.ts";
import { makeBotWorkerModels } from "./BotCollabServiceWorkerModels.ts";
import { makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { makeBotItems } from "./BotCollabServiceItems.ts";
import { makeBotWorkerFolders } from "./BotCollabServiceWorkerFolders.ts";
import { makeBotPostMerge } from "./BotCollabServicePostMerge.ts";
import { makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { makeBotRoutines } from "./BotCollabServiceRoutines.ts";
import { makeBotConversations } from "./BotCollabServiceConversations.ts";
import { makeBotTaskActions } from "./BotCollabServiceTaskActions.ts";
import { makeBotMemory } from "./BotCollabServiceMemory.ts";
import { makeBotDomainEvents } from "./BotCollabServiceDomainEvents.ts";
import { makeBotWatchdog } from "./BotCollabServiceWatchdog.ts";
import { makeBotPeers } from "./BotCollabServicePeers.ts";
import { makeBotProfiles } from "./BotCollabServiceProfiles.ts";
import { makeBotSettings } from "./BotCollabServiceSettings.ts";
import { makeBotTeam } from "./BotCollabServiceTeam.ts";
import { makeBotQuickAsk } from "./BotCollabServiceQuickAsk.ts";
import { makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";
import { makeBotModelRouting } from "./BotCollabServiceModelRouting.ts";

export { BotCollabService };

export interface BotCollabServiceTestOptions {
  readonly downloadAvatarImage?: (
    rawUrl: string,
    options: BotAvatarImage.DownloadAvatarOptions,
  ) => Promise<string>;
}

const make = Effect.fn("BotCollabService.make")(function* (
  serviceOptions?: BotCollabServiceTestOptions,
) {
  const downloadAvatarImage =
    serviceOptions?.downloadAvatarImage ?? BotAvatarImage.downloadAndShrinkAvatarImage;
  const rawStore = yield* BotCollabStore.BotCollabStore;
  const projects = yield* ProjectService.ProjectService;
  const managedFoldersOption = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const providersRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const ownsRepoCommandGroup = (yield* HostProcess.Platform) !== "win32";
  const workerAdmission = Semaphore.makeUnsafe(1);
  const workerLaunches = new Set<string>();
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const eventSink = yield* EventSink.EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const environmentId = yield* fs.readFileString(serverConfig.environmentIdPath).pipe(
    Effect.map((raw) => {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? (trimmed as EnvironmentId) : null;
    }),
    Effect.orElseSucceed(() => null),
  );
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const usageServiceOption = yield* Effect.serviceOption(UsageService.UsageService);
  const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const botPaths = BotHome.botPaths({
    stateDir: serverConfig.stateDir,
    secretsDir: serverConfig.secretsDir,
  });
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const pendingNativeQuestionsByRequestId = new Map<string, PendingNativeQuestion>();

  const deletedBotIds = new Set<string>();

  const updatesPubSub = yield* Effect.acquireRelease(
    PubSub.sliding<BotCollabSnapshot>(64),
    PubSub.shutdown,
  );

  const serviceScope = yield* Scope.Scope;

  const {
    readGlobalDefaults,
    store,
    prepareWakes,
    nowIso,
    workerThreadLink,
    todayYmd,
    newId,
    isBotPausedForThread,
    hasUnfinishedWork,
    readThreadShell,
    gitText,
    gitIsAncestor,
    ensureHome,
    requireBot,
  } = makeBotCollabContext({
    fs,
    pathService,
    serverConfig,
    rawStore,
    threadManagement,
    environmentId,
    random,
    gitDriver,
    botPaths,
  });

  const {
    publishSnapshot,
    subscribeWithSnapshot,
    getSnapshot,
    getSnapshotForCaller,
    isCoordinatorThread,
  } = makeBotSnapshots({
    threadManagement,
    usageServiceOption,
    scheduledTasks,
    store,
    updatesPubSub,
  });

  const {
    resolveOwningBotForThread,
    recordVaultSecretUsage,
    drainVaultLogPass,
    recordQuiet,
    reportHandoverClosed,
  } = makeBotActivity({ store, threadManagement, nowIso, newId, publishSnapshot, projects });

  BotVault.configure(
    botPaths,
    (threadId) =>
      runPromise(resolveOwningBotForThread(threadId).pipe(Effect.map((owner) => owner !== null))),
    ({ threadId, secretName }) => {
      void runPromise(
        Effect.gen(function* () {
          const owner = yield* resolveOwningBotForThread(threadId);
          if (!owner) return;
          yield* recordVaultSecretUsage(owner.bot, secretName, owner.workerTask);
        }).pipe(Effect.ignoreCause({ log: true })),
      );
    },
  );

  yield* Effect.tryPromise({
    try: () => BotHome.installVaultScripts(botPaths),
    catch: fileFailure("install"),
  }).pipe(Effect.ignoreCause({ log: true }));

  const {
    recordWorkerModelCooldown,
    activeCooldownMap,
    adapterSupportsBotCoordinator,
    resolveTargetConfiguration,
    modelUnavailableReason,
    selectBotFallback,
    selectHomeTurnFallback,
    pickWorkerDefault,
    buildWorkerModelQueue,
    orderUntriedCandidates,
    selectCandidateFromCooldowns,
    buildWorkerCandidates,
    resolveGateModelSelection,
  } = makeBotWorkerModels({
    store,
    providerAdapters,
    providersRegistry,
    threadManagement,
    readGlobalDefaults,
    rawStore,
    fs,
    pathService,
    serverConfig,
    serverSettingsOption,
  });

  yield* threadManagement.registerBotTurnPolicy({
    selectFallback: selectHomeTurnFallback,
    prepareWakes,
  });

  const {
    makeOutboxInput,
    makeWorkerFailureOutbox,
    settleStoppingTakeover,
    flushOutbox,
    checkOutboxQueue,
    enqueueAndFlushWake,
  } = makeBotOutbox({
    random,
    readThreadShell,
    store,
    nowIso,
    prepareWakes,
    selectHomeTurnFallback,
    threadManagement,
    maybeRunPendingWrapUpByThread: (coordinatorThreadId) =>
      maybeRunPendingWrapUpByThread(coordinatorThreadId),
    eventSink,
  });

  const {
    pickPrimaryWorkerTask,
    linkItemToActiveRun,
    resolveOptionalBoard,
    inferTaskItemIds,
    linkTaskToItem,
    releaseItemsFromEndedTask,
    syncItemsAfterTaskMutation,
    maybeAutoCloseItemsForTask,
    sweepStaleItemsForBot,
    itemAction,
    continueStaleItem,
    dropItem,
    markItemSeen,
  } = makeBotItems({
    store,
    threadManagement,
    nowIso,
    reportHandoverClosed,
    recordQuiet,
    maybeRunPendingWrapUp: (botId) => maybeRunPendingWrapUp(botId),
    newId,
    publishSnapshot,
    requireBot,
    random,
  });

  const {
    repoLandLocks,
    taskBaselines,
    loadTaskBaseline,
    clearTaskBaseline,
    workerStillUsingFolder,
    reclaimTaskFolder,
    reclaimSettledWorkerFolder,
  } = makeBotWorkerFolders({
    workerLaunches,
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
  });

  const {
    postMergeStartedHere,
    postMergeProgressByRepo,
    repoSettingsFor,
    maybeTriggerPostMergeForRepo,
    triggerPostMergeForRun,
    triggerPendingPostMerges,
  } = makeBotPostMerge({
    store,
    readGlobalDefaults,
    nowIso,
    newId,
    dispatch: (input) => dispatch(input),
    recordQuiet,
    publishSnapshot,
    serviceScope,
    gitText,
    gitDriver,
    makeOutboxInput,
    flushOutbox,
    maybeRunPendingWrapUpByThread: (coordinatorThreadId) =>
      maybeRunPendingWrapUpByThread(coordinatorThreadId),
    isBotPausedForThread,
    workerAdmission,
    ownsRepoCommandGroup,
    scheduleReadyTasks: (runId) => scheduleReadyTasks(runId),
  });

  const {
    lastWrapUpSkipByBotId,
    readWrapUpPayload,
    readContextUsage,
    settleWrapUpRecord,
    dispatchPendingRebuild,
    settleRebuildRun,
    pendingDispatchStartByBotId,
    maybeRunPendingWrapUp,
    maybeRunPendingWrapUpByThread,
    maybeRequestWrapUp,
    wrapUp,
    cleanupOrphanHandoffMismatchItems,
    checkLastHandoff,
    triggerDeterministicWrapUp,
  } = makeBotWrapUp({
    threadManagement,
    readThreadShell,
    store,
    gitText,
    pathService,
    projects,
    managedFoldersOption,
    nowIso,
    publishSnapshot,
    textGenerationOption,
    fs,
    serverConfig,
    buildWorkerModelQueue,
    orderUntriedCandidates,
    activeCooldownMap,
    selectCandidateFromCooldowns,
    modelUnavailableReason,
    recordWorkerModelCooldown,
    gitIsAncestor,
    gitDriver,
    reclaimTaskFolder,
    newId,
    workerStillUsingFolder,
    pendingNativeQuestionsByRequestId,
    makeOutboxInput,
    threadCommands,
    deletedBotIds,
    flushOutbox,
    random,
  });

  const {
    activePatrolTimelineByBotId,
    emptyPatrolBotIds,
    pendingUpkeepByThreadId,
    syncTidyTask,
    syncPatrolTask,
    wakePatrol,
    parkPatrolIfIdle,
    patrolCheckup,
    patrolWorkerPlaces,
    finishPatrolWorker,
    stopPatrolInFlight,
    tidyNow,
    patrolNow,
    patrolReport,
  } = makeBotRoutines({
    modelUnavailableReason,
    selectBotFallback,
    store,
    deletedBotIds,
    threadManagement,
    scheduledTasks,
    nowIso,
    publishSnapshot,
    gitText,
    recordQuiet,
    random,
    requireBot,
    ensureHome,
  });

  const {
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
  } = makeBotWorkerLifecycle({
    workerAdmission,
    workerLaunches,
    ownsRepoCommandGroup,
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
  });

  const { ask, reply, workerDone, gateCreate, gateResolve } = makeBotConversations({
    store,
    threadManagement,
    nowIso,
    newId,
    makeOutboxInput,
    publishSnapshot,
    flushOutbox,
    pendingNativeQuestionsByRequestId,
    random,
    maybeRunPendingWrapUp,
    linkItemToActiveRun,
    maybeRunPendingWrapUpByThread,
    resolveOptionalBoard,
    scheduleReadyTasks,
  });

  const {
    liveTakeoverIds,
    cancelTask,
    retryTask,
    dismissTask,
    resolveConflictWithWorker,
    taskAction,
  } = makeBotTaskActions({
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
  });

  const {
    ensureMemorySeeded,
    ensureDefaultRules,
    readBotFiles,
    writeBotFiles,
    publishMemoryLines,
    memoryAddFromBot,
    addMemoryLine,
    editMemoryLine,
    forgetMemoryLine,
    restoreMemoryLine,
    undoMemoryBatch,
  } = makeBotMemory({
    nowIso,
    store,
    newId,
    ensureHome,
    requireBot,
    threadManagement,
    todayYmd,
    publishSnapshot,
  });

  const { closePeerRequestsWhere, closeExpiredPeerRequests, peerAction } = makeBotPeers({
    nowIso,
    store,
    threadManagement,
    maybeRunPendingWrapUp,
    publishSnapshot,
    makeOutboxInput,
    flushOutbox,
    newId,
    wakePatrol,
  });

  const {
    ensureAllBotsPinnedAtTop,
    adoptExistingBots,
    listBotModelOptions,
    createBot,
    updateBot,
    reorderBots,
    updateSelfProfile,
    deleteBot,
  } = makeBotProfiles({
    store,
    deletedBotIds,
    threadManagement,
    random,
    ensureHome,
    ensureMemorySeeded,
    ensureDefaultRules,
    syncTidyTask,
    syncPatrolTask,
    projects,
    managedFoldersOption,
    providersRegistry,
    providerAdapters,
    adapterSupportsBotCoordinator,
    threadLaunch,
    newId,
    nowIso,
    botPaths,
    publishSnapshot,
    fs,
    scheduledTasks,
    recordQuiet,
    stopPatrolInFlight,
    closePeerRequestsWhere,
    triggerPendingPostMerges,
    scheduleReadyTasks,
    downloadAvatarImage,
    hasUnfinishedWork,
    pendingUpkeepByThreadId,
  });

  const { handleDomainEvent, routeEventToBot } = makeBotDomainEvents({
    pendingUpkeepByThreadId,
    store,
    deletedBotIds,
    botPaths,
    nowIso,
    publishSnapshot,
    threadManagement,
    ensureMemorySeeded,
    newId,
    publishMemoryLines,
    maybeRequestWrapUp,
    scheduledTasks,
    resolveOwningBotForThread,
    random,
    syncTidyTask,
    syncPatrolTask,
    ensureAllBotsPinnedAtTop,
    pendingNativeQuestionsByRequestId,
    maybeRunPendingWrapUp,
    wakePatrol,
    drainVaultLogPass,
    settleRebuildRun,
    readWrapUpPayload,
    readContextUsage,
    settleWrapUpRecord,
    dispatchPendingRebuild,
    activePatrolTimelineByBotId,
    parkPatrolIfIdle,
    emptyPatrolBotIds,
    failDeletedWorkerTask,
    queueWorkerTurnSettlement,
    recordQuiet,
    dispatch,
    makeOutboxInput,
    flushOutbox,
  });

  const { runWatchdogPass, reconcileOnStartup } = makeBotWatchdog({
    workerLaunches,
    serviceScope,
    withRunLock,
    postMergeStartedHere,
    maybeAutoCloseItemsForTask,
    readThreadShell,
    threadManagement,
    WORKER_TOOL_ITEM_TYPES,
    describeToolItem,
    gitDriver,
    store,
    nowIso,
    postMergeProgressByRepo,
    makeOutboxInput,
    triggerPendingPostMerges,
    random,
    failDeletedWorkerTask,
    queueWorkerTurnSettlement,
    drainVaultLogPass,
    cleanupOrphanHandoffMismatchItems,
    sweepStaleItemsForBot,
    publishSnapshot,
    liveTakeoverIds,
    settleStoppingTakeover,
    scheduleReadyTasks,
    reclaimSettledWorkerFolder,
    enqueueAndFlushWake,
    cooldownRetryTimers,
    flushOutbox,
    hasRunningWorkerTool,
    workerTurnSnapshot,
    workerThreadLink,
    maybeRunPendingWrapUp,
    launchWorkerTask,
    scheduleCooldownRetry,
  });

  const { quickAsk, escalateQuickAsk } = makeBotQuickAsk({
    threadManagement,
    newId,
    store,
    textGenerationOption,
    nowIso,
    publishSnapshot,
    ensureHome,
    selectBotFallback,
    pathService,
    serverConfig,
    fs,
    recordQuiet,
    modelUnavailableReason,
  });

  // Register live prompt resolvers on ScheduledTaskService BEFORE scheduler loop starts.
  if (scheduledTasks.registerPromptResolver) {
    yield* scheduledTasks.registerPromptResolver("bot-patrol:", (task, context) =>
      Effect.gen(function* () {
        const botId = task.id.slice("bot-patrol:".length);
        const bot = yield* store.getBot(botId);
        if (!bot || bot.deletedAt !== null || bot.paused || deletedBotIds.has(botId)) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Bot is paused or deleted.",
          };
        }
        if (context.trigger === "scheduled") {
          const patrolDays = normalizeBotWeekdays(bot.patrol.days);
          const timesOfDay = computePatrolTimesOfDay(bot.patrol);
          if (bot.patrol.parked) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol is parked until something new comes up.",
            };
          }
          if (!bot.patrol.on || patrolDays.length === 0 || timesOfDay.length === 0) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol schedule is disabled or empty.",
            };
          }
          const scheduledDay = localWeekdayOfIso(task.nextRunAt ?? context.startedAtIso);
          if (!patrolDays.includes(scheduledDay)) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol is not scheduled for this day.",
            };
          }
        }
        // One patrol at a time. A line left "running" by a crash stops counting after two hours.
        const underWay = yield* store.getLatestRunningPatrolTimeline(bot.id);
        if (
          underWay !== null &&
          Date.parse(context.startedAtIso) - Date.parse(underWay.createdAt) < 2 * 60 * 60 * 1000
        ) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "The last patrol is still running.",
          };
        }
        yield* closeExpiredPeerRequests.pipe(Effect.ignoreCause({ log: true }));
        yield* sweepStaleItemsForBot(bot);
        // A wrap-up left pending by a restart folds now that the Bot is between turns.
        yield* dispatchPendingRebuild(bot, null).pipe(Effect.ignoreCause({ log: true }));
        const cleanedOrphans = yield* cleanupOrphanHandoffMismatchItems(bot).pipe(
          Effect.orElseSucceed(() => 0),
        );
        if (cleanedOrphans > 0) yield* publishSnapshot;
        const handoffProblems = yield* checkLastHandoff(bot).pipe(Effect.orElseSucceed(() => []));
        const checkup = [...handoffProblems, ...(yield* patrolCheckup(bot))];
        if (
          context.trigger === "scheduled" &&
          checkup.length === 0 &&
          bot.patrol.focus.trim() === ""
        ) {
          // Nothing to look at and no custom focus: no AI turn. Park the schedule too when nothing is open at all.
          yield* store.recordPatrolRunCompletion({
            botId: bot.id,
            lastPatrolAt: context.startedAtIso,
            lastPatrolLookedAt: 0,
            lastPatrolFound: 0,
            updatedAt: context.startedAtIso,
          });
          emptyPatrolBotIds.add(bot.id);
          yield* parkPatrolIfIdle(bot.id).pipe(Effect.ignoreCause({ log: true }));
          emptyPatrolBotIds.delete(bot.id);
          yield* publishSnapshot;
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Checked by script: nothing needs a look.",
          };
        }
        // The look-around goes to a light worker; the coordinator's AI only wakes if it reports a problem.
        const timelineId = yield* newId("bottl");
        activePatrolTimelineByBotId.set(bot.id, timelineId);
        yield* store.insertTimelineRecord({
          id: timelineId,
          botId: bot.id,
          threadId: bot.homeThreadId,
          kind: "patrol_divider",
          anchorRunId: null,
          anchorMessageId: null,
          title: "Patrol",
          detail: null,
          secondaryDetail: null,
          status: "running",
          noActionNeeded: true,
          relatedTaskId: null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: context.startedAtIso,
          updatedAt: context.startedAtIso,
        });
        const places = yield* patrolWorkerPlaces(bot);
        const dispatched = yield* dispatch({
          coordinatorThreadId: ThreadId.make(bot.homeThreadId),
          newRun: true,
          objective: "Scheduled patrol",
          tasks: [
            {
              title: `${BotHome.PATROL_WORKER_TITLE_PREFIX}${bot.name}`,
              spec: BotHome.buildPatrolWorkerSpec({
                botName: bot.name,
                focus: bot.patrol.focus,
                startedAtIso: context.startedAtIso,
                checkup,
                repos: places.repos,
                folders: places.folders,
              }),
            },
          ],
        }).pipe(Effect.result);
        if (Result.isFailure(dispatched)) {
          yield* store.updateTimelineRecord({
            id: timelineId,
            detail: `The patrol worker did not start: ${dispatched.failure.message}`,
            lookedAt: 0,
            found: 0,
            status: "failed",
            now: yield* nowIso,
          });
          activePatrolTimelineByBotId.delete(bot.id);
        }
        yield* publishSnapshot;
        return {
          prompt: task.prompt,
          skip: true,
          skipReason: Result.isFailure(dispatched)
            ? "The patrol worker did not start."
            : "Handed to a patrol worker.",
        };
      }).pipe(
        Effect.orElseSucceed(() => ({
          prompt: task.prompt,
          skip: true,
          skipReason: "Failed to build patrol prompt.",
        })),
      ),
    );

    yield* scheduledTasks.registerPromptResolver("bot-tidy:", (task, context) =>
      Effect.gen(function* () {
        const botId = task.id.slice("bot-tidy:".length);
        const requested = yield* store.getBot(botId);
        if (
          !requested ||
          requested.deletedAt !== null ||
          requested.paused ||
          deletedBotIds.has(botId)
        ) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Bot is paused or deleted.",
          };
        }
        if (context.trigger === "scheduled") {
          const tidyDays = normalizeBotWeekdays(requested.tidy.days);
          if (!requested.tidy.on || tidyDays.length === 0) {
            yield* syncTidyTask(requested).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Memory upkeep schedule is disabled or empty.",
            };
          }
          const scheduledDay = localWeekdayOfIso(task.nextRunAt ?? context.startedAtIso);
          if (!tidyDays.includes(scheduledDay)) {
            yield* syncTidyTask(requested).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Memory upkeep is not scheduled for this day.",
            };
          }
        }
        const bot = yield* ensureHome(requested);
        const activeLines = (yield* ensureMemorySeeded(bot)).filter((l) => l.kind !== "archived");

        const homeRecords = yield* threadManagement
          .getThreadRecords(ThreadId.make(bot.homeThreadId), ["messages"])
          .pipe(Effect.orElseSucceed(() => null));
        const sinceIso = bot.tidy.lastTidyAt ?? null;
        const ownerTurns = (homeRecords?.messages ?? [])
          .filter((msg) => {
            if (msg.role !== "user") return false;
            if (msg.createdBy !== "user") return false;
            if (msg.creationSource === "server" || msg.creationSource === "mcp") return false;
            if (msg.scheduledTaskId !== undefined || msg.senderThreadId !== undefined) return false;
            const msgIso = DateTime.formatIso(msg.createdAt);
            if (sinceIso !== null && msgIso <= sinceIso) return false;
            return msg.text.trim().length > 0;
          })
          .map((msg) => ({
            id: msg.id as string,
            createdAt: DateTime.formatIso(msg.createdAt),
            text: msg.text,
          }));

        if (ownerTurns.length === 0 && activeLines.length === 0) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "No new owner messages or memory lines to tidy.",
          };
        }

        // The last run's thread was archived once it finished, and an archived thread takes no message.
        if (task.threadId !== null) {
          const threadId = ThreadId.make(task.threadId);
          const shell = yield* threadManagement.getThreadShell(threadId);
          if (shell !== null && shell.deletedAt === null && shell.archivedAt !== null) {
            yield* threadManagement.dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make(`bot:unarchive:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
            });
          }
        }

        const today = yield* todayYmd;
        const prompt = BotHome.buildUpkeepDraftPrompt({
          name: bot.name,
          today,
          ownerTurns,
          activeLines,
        });
        const resolution: ScheduledTaskService.ScheduledTaskPromptResolution = {
          prompt,
          onDispatched: Effect.fn("BotCollabService.onUpkeepDispatched")(function* ({
            threadId,
          }: {
            readonly threadId: ThreadId;
            readonly messageId: MessageId;
          }) {
            if (deletedBotIds.has(bot.id)) return;
            const now = yield* nowIso;
            const homeShell = yield* threadManagement
              .getThreadShell(ThreadId.make(bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
            // The run shows in the Bot's own conversation, not as a thread of the owner's.
            const timelineId = yield* newId("bottl");
            const inserted = yield* store
              .insertTimelineRecord({
                id: timelineId,
                botId: bot.id,
                threadId: bot.homeThreadId,
                kind: "upkeep_run",
                anchorRunId: homeShell?.activeRunId ?? null,
                anchorMessageId: null,
                title: "Memory upkeep",
                detail: null,
                secondaryDetail: null,
                status: "running",
                noActionNeeded: true,
                relatedTaskId: null,
                relatedPeerBotId: null,
                relatedPeerRequestId: null,
                relatedBatchId: null,
                relatedThreadId: threadId,
                lookedAt: null,
                found: null,
                createdAt: now,
                updatedAt: now,
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
            pendingUpkeepByThreadId.set(threadId, {
              botId: bot.id,
              timelineId: inserted ? timelineId : null,
              startedAt: context.startedAtIso,
              today,
              ownerTexts: ownerTurns.map((t) => t.text),
            });
            if (inserted) yield* publishSnapshot;
          }),
        };
        return resolution;
      }).pipe(
        Effect.orElseSucceed(() => ({
          prompt: task.prompt,
          skip: true,
          skipReason: "Failed to build memory upkeep prompt.",
        })),
      ),
    );
  }

  if (scheduledTasks.registerBotEventRouter) {
    yield* scheduledTasks.registerBotEventRouter(routeEventToBot);
  }
  if (scheduledTasks.registerGateModelResolver) {
    yield* scheduledTasks.registerGateModelResolver(resolveGateModelSelection);
  }

  yield* forkParked(
    Effect.gen(function* () {
      yield* BotLegacyMigration.migrateLegacyBehavior(store, {
        stateDir: serverConfig.stateDir,
        now: yield* nowIso,
      }).pipe(Effect.ignoreCause({ log: true }));
      yield* adoptExistingBots;
      yield* reconcileOnStartup;
      const savedCheckpoint = yield* store.getCheckpoint(EVENT_CHECKPOINT_NAME);
      const afterSequence =
        savedCheckpoint !== null
          ? savedCheckpoint
          : yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      if (savedCheckpoint === null) {
        yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, afterSequence, yield* nowIso);
      }

      yield* eventSink.stream({ afterSequence, bounded: false }).pipe(
        Stream.runForEach((stored) =>
          Effect.gen(function* () {
            yield* handleDomainEvent(stored.event);
            yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, stored.sequence, yield* nowIso);
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );

      return yield* Effect.forever(
        Effect.sleep(Duration.millis(WATCHDOG_CHECK_INTERVAL_MS)).pipe(
          Effect.andThen(flushOutbox),
          Effect.andThen(checkOutboxQueue()),
          Effect.andThen(runWatchdogPass),
        ),
      );
    }),
  );

  const globalDefaultsWriteLock = yield* Semaphore.make(1);

  const {
    getStatusExtrasForCaller,
    setRepoSettings,
    listRepoSettings,
    resetRepoSettings,
    getGlobalDefaults,
    updateGlobalDefaults,
    resetGlobalDefaults,
    resetBotOverrides,
  } = makeBotSettings({
    store,
    projects,
    gitText,
    repoSettingsFor,
    readContextUsage,
    lastWrapUpSkipByBotId,
    pathService,
    nowIso,
    maybeTriggerPostMergeForRepo,
    readGlobalDefaults,
    syncTidyTask,
    syncPatrolTask,
    publishSnapshot,
    globalDefaultsWriteLock,
    fs,
    serverConfig,
  });

  const { teamAction, undoTeamChange } = makeBotTeam({
    store,
    ensureHome,
    nowIso,
    createBot,
    newId,
    publishSnapshot,
    updateBot,
    recordQuiet,
    resetBotOverrides,
    wakePatrol,
  });

  const modelRoutingWriteLock = yield* Semaphore.make(1);

  const { getModelRouting, updateModelRouting, resetModelRouting } = makeBotModelRouting({
    fs,
    pathService,
    serverConfig,
    modelRoutingWriteLock,
  });

  return BotCollabService.of({
    getSnapshot,
    getSnapshotForCaller,
    isCoordinatorThread,
    getStatusExtrasForCaller,
    setRepoSettings,
    listRepoSettings,
    resetRepoSettings,
    getGlobalDefaults,
    updateGlobalDefaults,
    resetGlobalDefaults,
    resetBotOverrides,
    subscribeChanges: Stream.fromPubSub(updatesPubSub),
    subscribeWithSnapshot,
    dispatch,
    ask,
    reply,
    workerDone,
    gateCreate,
    gateResolve,
    cancelTask,
    retryTask,
    dismissTask,
    resolveConflictWithWorker,
    taskAction,
    wrapUp,
    createBot,
    listBotModelOptions,
    updateBot,
    reorderBots,
    updateSelfProfile,
    teamAction,
    undoTeamChange,
    deleteBot,
    readBotFiles,
    writeBotFiles,
    getModelRouting,
    updateModelRouting,
    resetModelRouting,
    quickAsk,
    escalateQuickAsk,
    triggerDeterministicWrapUp,
    tidyNow,
    patrolNow,
    patrolReport,
    itemAction,
    continueStaleItem,
    dropItem,
    markItemSeen,
    memoryAddFromBot,
    addMemoryLine,
    editMemoryLine,
    forgetMemoryLine,
    restoreMemoryLine,
    undoMemoryBatch,
    peerAction,
    routeEventToBot,
  });
});

export const layer = Layer.effect(BotCollabService, make()).pipe(
  Layer.provideMerge(BotCollabStore.layer),
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerForTest = (options?: BotCollabServiceTestOptions) =>
  Layer.effect(BotCollabService, make(options)).pipe(
    Layer.provideMerge(BotCollabStore.layer),
    Layer.provide(ThreadCommandExecutor.layer),
  );
