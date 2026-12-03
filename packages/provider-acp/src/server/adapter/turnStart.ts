import {
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ProviderTurn,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderThreadId,
  type RuntimeMode,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
  parseGoalCommand,
  type ProviderTurnId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { type AcpToolCallState } from "../runtimeModel.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  acpIsAppOwnedWakeTurn,
  acpIsProviderContinuationMessage,
  acpTurnStartShouldPreserveContinuation,
} from "./continuationEvidence.ts";
import {
  ACP_LOADED_COMMANDS_WAIT,
  mergeAcpAppContext,
  sendPromptWhenIdle,
  isCompactionMessage,
  type PromptOutcomeCheck,
} from "./promptSupport.ts";
import { AcpModelSelectionError, refusedWithSessionIntact } from "./sessionErrors.ts";
import { nativeThreadId } from "./sessionIdentity.ts";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import { type AcpAdapterV2Flavor } from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";
import { type makePromptDelivery } from "./promptDelivery.ts";

export function makeTurnStart(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly readCapabilities: Effect.Effect<OrchestrationV2ProviderCapabilities>;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly sessionScope: Scope.Scope;
  readonly deriveProviderTurnId: (nativeTurnId: string) => ProviderTurnId;
  readonly useProviderThreadIdentity: (thread: OrchestrationV2ProviderThread) => void;
  latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  readonly defersFinalizeForBackgroundWork: boolean;
  agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  readonly rootForegroundWork: "idle" | "running" | undefined;
  turnAttached: Deferred.Deferred<boolean, never>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly nativeMetadataBySessionId: Ref.Ref<
    Map<string, OrchestrationV2ProviderThreadNativeMetadata>
  >;
  readonly providerThreadByNativeSessionId: Ref.Ref<Map<string, OrchestrationV2ProviderThread>>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly setActiveSessionSetup: (
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) => Effect.Effect<void>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly activeInteractionMode: Ref.Ref<ProviderInteractionMode | null>;
  readonly configuredRuntimeMode: Ref.Ref<RuntimeMode | null>;
  readonly deliveredAppContext: Ref.Ref<Map<string, ReadonlyMap<string, string>>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly advertisedCommandNames: SubscriptionRef.SubscriptionRef<
    Map<string, ReadonlySet<string>>
  >;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly runtimeCallbackPermit: Semaphore.Semaphore;
  readonly runtimeTransitionPermit: Semaphore.Semaphore;
  readonly awaitRuntimeTeardown: () => Effect.Effect<
    undefined,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly lastTurnRoute: Ref.Ref<{
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  } | null>;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly noWakeReports: { reports: Map<string, BackgroundWorkReport>; offered: Set<string> };
  readonly wakeReports: Ref.Ref<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly continuationGeneration: Ref.Ref<number>;
  readonly continuationPermit: Semaphore.Semaphore;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly suppressPostSettleMonitorPrompt: Ref.Ref<boolean>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly promptInactivityTimeoutMillis: number | undefined;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly rememberSnapshotMessage: (
    message: OrchestrationV2ConversationMessage,
  ) => Effect.Effect<void>;
  readonly syncNativeChildren: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly idleReportedSubagents: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly settleIdleWork: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly handleSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
  readonly projectDeferredCarryoverTerminals: (
    subagents: readonly ActiveAcpSubagent[],
  ) => Effect.Effect<void>;
  readonly activateSession: (
    sessionId: string,
    threadId: ThreadId | null,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntimeStartResult,
    ProviderAdapter.ProviderAdapterProtocolError | EffectAcpErrors.AcpError,
    never
  >;
  readonly validateModelSelection: (
    modelSelection: ModelSelection,
  ) => Effect.Effect<undefined, AcpModelSelectionError>;
  readonly configureSession: (
    startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    modelSelection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    unsetOptionDefaults?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError | AcpModelSelectionError>;
  readonly providerTurnPayload: (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
  ) => OrchestrationV2ProviderTurn;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
  readonly schedulePostSettleHoldExpiry: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly watchPromptInactivity: (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) => Effect.Effect<void>;
  readonly resolvePromptParts: ReturnType<typeof makePromptDelivery>["resolvePromptParts"];
  readonly restartRuntimeAfterTeardownIfRequired: (
    threadId: ThreadId | null,
  ) => Effect.Effect<boolean, EffectAcpErrors.AcpError>;
  readonly followPrompt: ReturnType<typeof makePromptDelivery>["followPrompt"];
}) {
  const {
    flavor,
    driver,
    readCapabilities,
    input,
    sessionScope,
    deriveProviderTurnId,
    useProviderThreadIdentity,
    activeTurn,
    activeSessionId,
    loadingSessionId,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    providerThreadByNativeSessionId,
    activeSessionSetup,
    setActiveSessionSetup,
    activeSelection,
    activeInteractionMode,
    configuredRuntimeMode,
    deliveredAppContext,
    compactionMarkers,
    advertisedCommandNames,
    runtimeCallbackGeneration,
    runtimeCallbackPermit,
    runtimeTransitionPermit,
    awaitRuntimeTeardown,
    lastTurnRoute,
    wakeBuffer,
    noWakeReports,
    wakeReports,
    continuationRequested,
    continuationGeneration,
    continuationPermit,
    stoppedRunQuarantine,
    carryoverSubagents,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    emitProviderEvent,
    promptInactivityTimeoutMillis,
    rememberSnapshotMessage,
    syncNativeChildren,
    hasDeferredBackgroundWork,
    idleReportedSubagents,
    rearmDeferredFinalize,
    settleIdleWork,
    handleSessionUpdate,
    projectDeferredCarryoverTerminals,
    activateSession,
    validateModelSelection,
    configureSession,
    providerTurnPayload,
    finalizeTurn,
    schedulePostSettleHoldExpiry,
    watchPromptInactivity,
    resolvePromptParts,
    restartRuntimeAfterTeardownIfRequired,
    followPrompt,
  } = deps;

  const startTurnUnlocked = Effect.fn("AcpAdapterV2.startTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      yield* awaitRuntimeTeardown();
      const existing = yield* Ref.get(activeTurn);
      if (existing !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `ACP provider turn ${existing.providerTurnId} is still active`,
          reason: "previous_turn_active",
        });
      }
      useProviderThreadIdentity(turnInput.providerThread);
      // load/resume can invoke client methods; install the incoming policy before activation.
      deps.latestRuntimePolicy = turnInput.runtimePolicy;
      const requestedSessionId = yield* nativeThreadId(driver, turnInput.providerThread);
      const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
        turnInput.threadId,
      );
      const needsSessionActivation =
        (yield* Ref.get(activeSessionId)) !== requestedSessionId || restartAfterInterrupt;
      if (needsSessionActivation) {
        const activated = yield* activateSession(requestedSessionId, turnInput.threadId);
        yield* Ref.set(activeSessionId, activated.sessionId);
        yield* Ref.set(loadingSessionId, null);
        yield* setActiveSessionSetup(activated);
        yield* configureSession(activated, turnInput.modelSelection, turnInput.runtimePolicy);
        yield* Ref.set(activeSelection, turnInput.modelSelection);
        yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
      } else {
        const configuredSelection = yield* Ref.get(activeSelection);
        const configuredInteractionMode = yield* Ref.get(activeInteractionMode);
        if (
          configuredSelection === null ||
          !modelSelectionsEqual(configuredSelection, turnInput.modelSelection) ||
          configuredInteractionMode !== turnInput.runtimePolicy.interactionMode ||
          (yield* Ref.get(configuredRuntimeMode)) !== turnInput.runtimePolicy.runtimeMode
        ) {
          const currentSessionSetup = yield* Ref.get(activeSessionSetup);
          if (currentSessionSetup === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `ACP session ${requestedSessionId} has no active setup metadata`,
            });
          }
          yield* configureSession(
            currentSessionSetup,
            turnInput.modelSelection,
            turnInput.runtimePolicy,
          );
          yield* Ref.set(activeSelection, turnInput.modelSelection);
          yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
        }
      }
      // Checked after activation: a loaded session advertises its own commands.
      const compactionSetup = yield* Ref.get(activeSessionSetup);
      const sessionCommandNames =
        flavor.compactViaAdvertisedCommand === true && isCompactionMessage(turnInput.message)
          ? yield* SubscriptionRef.changes(advertisedCommandNames).pipe(
              Stream.map((names) => names.get(requestedSessionId)),
              Stream.filter((names) => names !== undefined),
              Stream.runHead,
              Effect.timeoutOption(ACP_LOADED_COMMANDS_WAIT),
              Effect.map(Option.flatten),
            )
          : Option.none<ReadonlySet<string>>();
      if (
        isCompactionMessage(turnInput.message) &&
        ((flavor.compactViaAdvertisedCommand === true &&
          !Option.exists(sessionCommandNames, (names) => names.has("compact"))) ||
          (flavor.compactSession !== undefined &&
            (compactionSetup === null ||
              !flavor.compactSession.supported(compactionSetup.initializeResult))))
      ) {
        return yield* new ProviderAdapter.ProviderCompactionUnsupportedError({
          driver,
          providerThreadId: turnInput.providerThread.id,
        });
      }
      yield* validateModelSelection(turnInput.modelSelection);
      yield* Ref.set(lastTurnRoute, {
        threadId: turnInput.threadId,
        providerThreadId: turnInput.providerThread.id,
      });
      yield* Ref.set(suppressPostSettleMonitorPrompt, false);
      yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
      // Continuations consume existing wake traffic without re-prompting ACP.
      const isContinuationTurn =
        (deps.postSettleContinuationEnabled || deps.followsAgentWorkState) &&
        acpIsProviderContinuationMessage(turnInput.message);
      const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
      if (!isAppOwnedWakeTurn) {
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
      }
      const continuationWasRequested = yield* continuationPermit.withPermit(
        Effect.gen(function* () {
          const wasRequested = yield* Ref.get(continuationRequested);
          const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
            continuationRequested: wasRequested,
            isContinuationTurn,
            wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
          });
          if (!isContinuationTurn && !isAppOwnedWakeTurn && !preserveBufferedContinuation) {
            yield* Ref.set(wakeBuffer, []);
            yield* Ref.set(wakeReports, noWakeReports);
          }
          if (preserveBufferedContinuation) return wasRequested;
          yield* Ref.update(continuationGeneration, (value) => value + 1);
          yield* Ref.set(continuationRequested, false);
          return wasRequested;
        }),
      );
      const promptParts = isContinuationTurn
        ? null
        : yield* resolvePromptParts(turnInput, requestedSessionId);
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
      const providerTurnId = deriveProviderTurnId(nativeTurnId);
      const completed = yield* Deferred.make<void, never>();
      const promptWireSettled = yield* Deferred.make<void, never>();
      const promptDispatched = yield* Deferred.make<void, never>();
      const promptStarted = yield* Deferred.make<void, never>();
      const rememberedContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
        requestedSessionId,
      );
      const rememberedNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
        requestedSessionId,
      );
      const initialNativeMetadata =
        rememberedNativeMetadata === undefined
          ? (turnInput.providerThread.nativeMetadata ?? null)
          : {
              ...turnInput.providerThread.nativeMetadata,
              ...rememberedNativeMetadata,
            };
      if (initialNativeMetadata !== null) {
        yield* Ref.update(nativeMetadataBySessionId, (current) =>
          new Map(current).set(requestedSessionId, initialNativeMetadata),
        );
      }
      const context: ActiveAcpTurn = {
        input: turnInput,
        providerTurnId,
        nativeThreadId: requestedSessionId,
        nativeTurnId,
        startedAt,
        completed,
        itemOrdinals: new Map(),
        outgoingPrompt:
          (yield* Ref.get(activeSessionSetup))?.initializeResult.protocolVersion === 2
            ? promptParts?.prompt
            : undefined,
        appContextOffered:
          promptParts !== null &&
          promptParts.appContextEntries.length > 0 &&
          (yield* Ref.get(compactionMarkers)).get(requestedSessionId) ===
            promptParts.compactionMarker
            ? mergeAcpAppContext(
                (yield* Ref.get(deliveredAppContext)).get(requestedSessionId),
                promptParts.appContextEntries,
              )
            : undefined,
        appContextCommittedSequence: new Map(),
        appContextSequence: 0,
        user: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        closingAssistantSegments: [],
        contextUsage: rememberedContextUsage ?? turnInput.providerThread.contextUsage ?? null,
        nativeMetadata: initialNativeMetadata,
        tools: new Map(),
        claimedToolResults: new Map(),
        recoveredImageChars: 0,
        drainedToolResultKeys: new Set(),
        blockedInputRecoveryKeys: new Set(),
        attemptedInputRecoveryKeys: new Set(),
        stoppedToolCallIds: new Set(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
        subagents: new Map(),
        subagentsBySessionId: new Map(),
        pendingSubagentNotifications: new Map(),
        toolCallIdsByBackgroundTaskId: new Map(),
        backgroundCommands: new Map(),
        persistentBackgroundTaskIds: new Set(),
        unawaitedToolCallIds: new Set(),
        awaitingBackgroundHydration: new Set(),
        pendingInjectedReport: new Set(),
        earlyInjectedReportObserved: false,
        plans: new Map(),
        interrupted: false,
        finalized: false,
        finalizedStatus: null,
        promptSettled: false,
        promptSettledStatus: null,
        workAccepted: false,
        promptWireSettled,
        promptDispatched,
        foregroundIdle: yield* Deferred.make<void>(),
        promptSequence: 0,
        outcomeResumed: false,
        promptSentAt: null,
        promptStarted,
        promptUsage: undefined,
        backgroundFinalizeGeneration: 0,
        replyOpen: false,
        nativePromptId: undefined,
        lastProgressAt: 0,
        inactivityWatchdog: undefined,
      };
      const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
      let rehydratedCarryoverSubagents: ReadonlyArray<ActiveAcpSubagent> = [];
      if (carryover !== null && carryover.sessionId === requestedSessionId) {
        rehydratedCarryoverSubagents = carryover.subagents;
        for (const subagent of carryover.subagents) {
          const nativeId = subagent.task.nativeTaskRef?.nativeId ?? null;
          if (nativeId !== null) {
            context.subagents.set(nativeId, subagent);
          }
          if (subagent.childSessionId !== null) {
            context.subagentsBySessionId.set(subagent.childSessionId, subagent);
          }
        }
      }
      yield* Ref.set(activeTurn, context);
      yield* Ref.set(stoppedRunQuarantine, false);
      const runningTurn = providerTurnPayload(context, "running", null);
      yield* emitProviderEvent({
        type: "provider_turn.updated",
        driver,
        threadId: turnInput.threadId,
        providerTurn: runningTurn,
      });
      // ACP reports no goal state: a native /goal runs for as long as the prompt that set it.
      const goalCommand =
        (yield* readCapabilities).turns.supportsNativeGoals === true
          ? parseGoalCommand(turnInput.message)
          : null;
      const activeProviderThread: OrchestrationV2ProviderThread = {
        ...turnInput.providerThread,
        providerSessionId: input.providerSessionId,
        status: "active",
        contextUsage: context.contextUsage,
        nativeMetadata: context.nativeMetadata,
        ...(goalCommand?.type === "set"
          ? { goal: { objective: goalCommand.objective, status: "active" as const } }
          : turnInput.providerThread.goal == null
            ? {}
            : { goal: null }),
        updatedAt: startedAt,
      };
      yield* Ref.update(providerThreadByNativeSessionId, (current) =>
        new Map(current).set(requestedSessionId, activeProviderThread),
      );
      yield* emitProviderEvent({
        type: "provider_thread.updated",
        driver,
        providerThread: activeProviderThread,
      });
      yield* rememberSnapshotMessage({
        createdBy: turnInput.message.createdBy,
        creationSource: turnInput.message.creationSource,
        ...(turnInput.message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: turnInput.message.scheduledTaskId }),
        ...(turnInput.message.senderThreadId === undefined
          ? {}
          : { senderThreadId: turnInput.message.senderThreadId }),
        id: turnInput.message.messageId,
        threadId: turnInput.threadId,
        runId: turnInput.runId,
        nodeId: turnInput.rootNodeId,
        role: "user",
        text: turnInput.message.text,
        attachments: [...turnInput.message.attachments],
        streaming: false,
        createdAt: startedAt,
        updatedAt: startedAt,
      });
      if (deps.followsAgentWorkState)
        yield* runtimeCallbackPermit.withPermit(syncNativeChildren(context));
      const attached = deps.turnAttached;
      deps.turnAttached = yield* Deferred.make<boolean>();
      yield* Deferred.succeed(attached, true);
      // Every attach ends the deferred-terminal contract, but only the
      // queued provider continuation owns wake traffic. A user turn may
      // start before that continuation and must leave its buffer intact.
      yield* projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents);
      // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
      if (isContinuationTurn) {
        yield* Ref.set(continuationRequested, false);
        yield* Ref.update(wakeReports, ({ reports, offered }) => ({
          reports: new Map([...reports].filter(([key]) => !offered.has(key))),
          offered: noWakeReports.offered,
        }));
        const takeWakeBuffer = Ref.modify(wakeBuffer, (current) => {
          const next: Array<EffectAcpSchema.SessionNotification> = [];
          return [
            current.filter((notification) => notification.sessionId === requestedSessionId),
            next,
          ] as const;
        });
        if (deps.followsAgentWorkState) {
          yield* runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              const liveWork = deps.agentWork;
              yield* Effect.forEach(yield* takeWakeBuffer, handleSessionUpdate, {
                discard: true,
              });
              deps.agentWork = liveWork;
              context.workAccepted = true;
              yield* settleIdleWork(context);
            }),
          );
          return;
        }
        const drainedWakeCount = yield* takeWakeBuffer.pipe(
          Effect.tap((drained) =>
            Effect.forEach(drained, handleSessionUpdate, {
              concurrency: 1,
              discard: true,
            }),
          ),
          Effect.map((drained) => drained.length),
        );
        // A root woken after foreground idle ends on its next idle report.
        if (drainedWakeCount > 0 && deps.rootForegroundWork !== undefined) {
          yield* runtimeCallbackPermit.withPermit(
            Effect.suspend(() => {
              if (deps.rootForegroundWork === "idle") return finalizeTurn(context, "completed");
              context.workAccepted = true;
              return Effect.void;
            }),
          );
          return;
        }
        context.promptSettled = true;
        context.promptSettledStatus = "completed";
        // The replayed reply ended before the prompt counted as settled.
        yield* idleReportedSubagents(context);
        if (drainedWakeCount === 0) {
          if (continuationWasRequested && deps.defersFinalizeForBackgroundWork) {
            if (hasDeferredBackgroundWork(context)) {
              yield* rearmDeferredFinalize(context);
            } else {
              yield* deps.scheduleDeferredFinalize(context);
            }
          } else {
            yield* finalizeTurn(context, "completed");
          }
          return;
        }
        if (!context.finalized) {
          yield* schedulePostSettleHoldExpiry(context);
          if (hasDeferredBackgroundWork(context)) {
            yield* rearmDeferredFinalize(context);
          } else {
            yield* deps.scheduleDeferredFinalize(context);
          }
        }
        return;
      }
      const checkPromptOutcome =
        flavor.watchPromptOutcome === undefined
          ? undefined
          : yield* flavor.watchPromptOutcome(requestedSessionId);
      const promptGeneration = yield* Ref.get(runtimeCallbackGeneration);
      const promptOptions = {
        dispatched: context.promptDispatched,
        released: context.foregroundIdle,
      };
      context.promptSentAt = yield* Clock.currentTimeMillis;
      if (promptInactivityTimeoutMillis !== undefined) {
        context.inactivityWatchdog = yield* watchPromptInactivity(
          context,
          promptGeneration,
          promptInactivityTimeoutMillis,
          checkPromptOutcome,
        ).pipe(Effect.forkIn(sessionScope));
      }
      const compactSession = isCompactionMessage(turnInput.message)
        ? flavor.compactSession
        : undefined;
      const initialAppContext =
        promptParts !== null && promptParts.appContextEntries.length > 0
          ? {
              entries: promptParts.appContextEntries,
              offered: context.appContextOffered,
              before: undefined,
              compactionMarker: promptParts.compactionMarker,
              sequence: ++context.appContextSequence,
            }
          : undefined;
      yield* followPrompt(
        context,
        (superseded) =>
          compactSession === undefined
            ? sendPromptWhenIdle(
                context,
                () => deps.runtime.prompt({ prompt: promptParts!.prompt }, promptOptions),
                superseded,
              )
            : Deferred.succeed(context.promptDispatched, undefined).pipe(
                Effect.andThen(compactSession.compact(deps.runtime, requestedSessionId)),
                Effect.as({
                  stopReason: "end_turn",
                } satisfies EffectAcpSchema.PromptResponse),
              ),
        {
          generation: promptGeneration,
          checkPromptOutcome,
          promptParts,
          appContext: initialAppContext,
          compactSession,
        },
      ).pipe(Effect.forkIn(sessionScope));
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
              // The prompt is sent from a forked fiber, and its failures settle the turn
              // instead of reaching here, so no prompt was sent when this fails.
              ...(refusedWithSessionIntact(cause) ? { refusedBeforePrompt: true } : {}),
            }),
        ),
      ),
  );

  const startTurn = Effect.fn("AcpAdapterV2.startTurn.transition")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    return yield* runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
  });

  return { startTurn };
}
