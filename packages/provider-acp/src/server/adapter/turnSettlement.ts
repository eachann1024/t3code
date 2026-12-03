import {
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderDriverKind,
  type ProviderThreadId,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { type AcpToolCallState } from "../runtimeModel.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { acpPostSettleContinuationOfferEvidence } from "./continuationEvidence.ts";
import {
  ACP_DEFERRED_FINALIZE_DEBOUNCE,
  ACP_OPEN_REPLY_QUIET_LIMIT,
  acpPerTurnPromptUsage,
  isCompactionMessage,
  isCompactCommand,
  acpUnfinishedStopMessage,
} from "./promptSupport.ts";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import {
  acpSubagentStatusBlocksTurnSettlement,
  acpSubagentHasPendingBackgroundWork,
} from "./subagentSupport.ts";
import {
  toolStatus,
  type ProjectedToolStatus,
  acpCompletedTurnShouldTerminalizeTool,
} from "./toolProjection.ts";
import {
  type AcpAdapterV2Flavor,
  type AcpAdapterV2SubagentUpdate,
  type AcpAdapterV2Options,
} from "./types.ts";

export function makeIdleSettlement(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly pendingStopCloseTurn: ActiveAcpTurn | null;
  readonly followsAgentWorkState: boolean;
  readonly agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  readonly agentRequests: Set<object>;
  readonly terminalizeOpenForegroundTools: (
    context: ActiveAcpTurn,
    status?: "failed" | "completed" | undefined,
    options?: { readonly unstartedOnly?: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
}) {
  const { flavor, agentRequests } = deps;

  const idleErrorFailure = (error: EffectAcpSchema.PromptResponse["error"]) =>
    flavor.promptFailure?.(
      new EffectAcpErrors.AcpRequestError({
        code: error?.code ?? -32603,
        errorMessage: error?.message ?? "Provider turn failed.",
        ...(error?.data === undefined ? {} : { data: error.data }),
      }),
    ) ??
    makeProviderFailure({
      message: error?.message,
      code: error == null ? null : String(error.code),
      class: "provider_error",
    });

  const stopReasonFailure = (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
  ) => {
    if (stopReason === "error") return idleErrorFailure(error);
    const message = acpUnfinishedStopMessage(stopReason);
    return message === undefined
      ? undefined
      : makeProviderFailure({ message, code: stopReason, class: "provider_error" });
  };

  const settleIdleWork = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
  ): Effect.fn.Return<void> {
    if (
      !deps.followsAgentWorkState ||
      context.finalized ||
      (!context.workAccepted && !context.interrupted) ||
      deps.agentWork?.state !== "idle" ||
      agentRequests.size > 0
    )
      return;
    const work = deps.agentWork;
    // Native close sends cancelled idle before acknowledging the user's Stop.
    if (work.stopReason === "cancelled" && deps.pendingStopCloseTurn === context) {
      context.interrupted = true;
    }
    const failure = context.interrupted
      ? undefined
      : stopReasonFailure(work.stopReason, work.error);
    if (failure !== undefined) yield* deps.terminalizeOpenForegroundTools(context, "failed");
    yield* deps.finalizeTurn(
      context,
      failure !== undefined
        ? "failed"
        : work.stopReason === "cancelled"
          ? "cancelled"
          : "completed",
      failure,
    );
  });

  return { stopReasonFailure, settleIdleWork };
}

export function makeTurnSettlement(deps: {
  readonly options: AcpAdapterV2Options;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly sessionScope: Scope.Scope;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly steerInjections: Map<string, Deferred.Deferred<void, never>>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  readonly extractSubagentUpdate: (
    tool: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly providerThreadByNativeSessionId: Ref.Ref<Map<string, OrchestrationV2ProviderThread>>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly configuredModes: Ref.Ref<ReadonlyMap<string, string>>;
  readonly readModes: Effect.Effect<Map<string, string>>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly compactsContext: boolean;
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
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly detachedBackgroundCommands: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly detachBackgroundCommands: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly reportRuntimeGone: Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly emitProviderRetry: (
    context: ActiveAcpTurn,
    status: "running" | "completed" | "interrupted" | "cancelled",
  ) => Effect.Effect<void>;
  readonly textEmissionPermit: Semaphore.Semaphore;
  readonly markClosingAssistantSegments: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly closeTextStreams: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly flushPendingSubagentAssistant: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly terminalizeSubagentTools: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly stopSubagentTranscriptFollower: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
  readonly hasWorkingDescendant: (sessionId: string) => boolean;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
  readonly offerContinuationRun: (_sessionId: string) => Effect.Effect<boolean>;
}) {
  const {
    options,
    idAllocator,
    mcpSessions,
    flavor,
    driver,
    input,
    sessionScope,
    activeTurn,
    steerInjections,
    extractSubagentUpdate,
    activeSessionId,
    contextUsageBySessionId,
    providerThreadByNativeSessionId,
    activeSelection,
    configuredModes,
    readModes,
    markSessionCompacted,
    compactsContext,
    lastTurnRoute,
    wakeBuffer,
    noWakeReports,
    wakeReports,
    continuationRequested,
    continuationGeneration,
    continuationPermit,
    stoppedRunQuarantine,
    carryoverSubagents,
    midTurnUnreportedCompletedTaskIds,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    detachedUnawaitedTools,
    detachBackgroundCommands,
    emitProviderEvent,
    resolveItemOrdinal,
    emitProviderRetry,
    textEmissionPermit,
    markClosingAssistantSegments,
    closeTextStreams,
    flushPendingSubagentAssistant,
    terminalizeSubagentTools,
    stopSubagentTranscriptFollower,
    emitSubagent,
    hasWorkingDescendant,
    hasDeferredBackgroundWork,
    offerContinuationRun,
  } = deps;

  const providerTurnPayload = (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
  ): OrchestrationV2ProviderTurn => ({
    id: context.providerTurnId,
    providerThreadId: context.input.providerThread.id,
    nodeId: context.input.rootNodeId,
    runAttemptId: context.input.attemptId,
    nativeTurnRef:
      context.nativePromptId === undefined
        ? { driver, nativeId: context.nativeTurnId, strength: "weak" }
        : { driver, nativeId: context.nativePromptId, strength: "strong" },
    ordinal: context.input.providerTurnOrdinal,
    status,
    startedAt: context.startedAt,
    completedAt,
    ...(status === "running" || status === "pending"
      ? {}
      : {
          // The prompt tap only captures usage for flavors that declared
          // per-turn counters, so undeclared agents stay unavailable here.
          turnTokenUsage: acpPerTurnPromptUsage(
            context.promptUsage,
            context.subagents.size > 0,
            status,
            flavor.geminiPromptUsage,
          ),
        }),
  });

  const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    options: { readonly terminalizeSubagents: boolean },
  ) {
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") {
        yield* deps.emitTool(context, tool, "interrupted");
      }
    }
    if (!options.terminalizeSubagents) return;
    for (const subagent of context.subagents.values()) {
      yield* terminalizeSubagentTools(subagent);
      if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
        continue;
      }
      yield* emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: "interrupted",
        childSessionId: subagent.childSessionId,
        result: subagent.task.result,
        suppressNormalTool: true,
      });
    }
  });

  const terminalizeOpenForegroundTools = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "failed" = "completed",
    options?: { readonly unstartedOnly?: boolean },
  ) {
    for (const tool of context.tools.values()) {
      if (status === "completed" && context.unawaitedToolCallIds.has(tool.toolCallId)) {
        continue;
      }
      if (!acpCompletedTurnShouldTerminalizeTool(tool, { ...flavor, extractSubagentUpdate }))
        continue;
      if (options?.unstartedOnly === true && tool.status !== "pending") continue;
      yield* deps.emitTool(context, tool, status);
    }
  });

  /**
   * `cancelAfterPromptStarts`: waits until the agent started the prompt or the
   * bound passed since `session/prompt` (since Stop, if none was sent). False
   * when the prompt settled first, so there is nothing to cancel.
   */
  const promptStillRunsAfterHold = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    const hold = flavor.cancelAfterPromptStarts;
    if (hold === undefined) return true;
    if (yield* Deferred.isDone(context.promptStarted)) return true;
    yield* options.testHooks?.onCancelHeld?.() ?? Effect.void;
    const boundPassed = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const elapsed = now - (context.promptSentAt ?? now);
      yield* Effect.sleep(Duration.millis(Math.max(0, Duration.toMillis(hold.bound) - elapsed)));
    });
    return yield* Effect.raceFirst(
      Effect.raceFirst(Deferred.await(context.promptStarted), boundPassed).pipe(Effect.as(true)),
      Deferred.await(context.completed).pipe(Effect.as(false)),
    );
  });
  const quarantineStoppedRun = Effect.fnUntraced(function* () {
    yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(continuationGeneration, (value) => value + 1);
        yield* Ref.set(stoppedRunQuarantine, true);
        yield* Ref.set(wakeBuffer, []);
        yield* Ref.set(wakeReports, noWakeReports);
        yield* Ref.set(continuationRequested, false);
        yield* Ref.set(runningBackgroundTaskIds, new Set());
        yield* Ref.set(detachedBackgroundCommands, new Map());
        yield* Ref.set(detachedUnawaitedTools, new Map());
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
        const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
        if (previousCarryover !== null) {
          yield* Effect.forEach(previousCarryover.subagents, stopSubagentTranscriptFollower, {
            discard: true,
          });
        }
        yield* Ref.set(lastTurnRoute, null);
      }),
    );
  });

  // Re-applying the thread's mode would undo a deliberate exit, such as leaving plan mode once
  // the plan was approved. Report it instead, so picking the old mode again is a real change.
  const reportAgentModeChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
    const selection = yield* Ref.get(activeSelection);
    if (selection === null || selection.options === undefined) return;
    const configured = yield* Ref.get(configuredModes);
    const live = yield* readModes;
    const changes: Array<{ id: string; from: string; to: string }> = [];
    const options = selection.options.map((option) => {
      const value = live.get(option.id);
      if (
        value === undefined ||
        typeof option.value !== "string" ||
        value === configured.get(option.id) ||
        value === option.value
      ) {
        return option;
      }
      changes.push({ id: option.id, from: option.value, to: value });
      return { ...option, value };
    });
    if (changes.length === 0) return;
    yield* Ref.set(activeSelection, { ...selection, options });
    yield* Ref.set(configuredModes, live);
    yield* emitProviderEvent({
      type: "thread_model_selection.updated",
      driver,
      threadId,
      instanceId: selection.instanceId,
      changes,
    });
  });

  const finalizeTurn = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "interrupted" | "failed" | "cancelled",
    failure?: OrchestrationV2ProviderFailure,
    options?: {
      readonly childTurnsContinue?: boolean;
      readonly threadDisposition?: "reusable" | "broken";
    },
  ): Effect.fn.Return<void> {
    if (context.finalized) return;
    const settledStatus = context.interrupted ? "interrupted" : status;
    const threadDisposition = options?.threadDisposition ?? "reusable";
    context.finalizedStatus = settledStatus;
    context.finalized = true;
    const watchdog = context.inactivityWatchdog;
    context.inactivityWatchdog = undefined;
    if (watchdog !== undefined) {
      yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
    }
    const directStopQuarantine = yield* Ref.get(stoppedRunQuarantine);
    if (flavor.subagentsIdleOnTurnCompletion === true && options?.childTurnsContinue !== true) {
      for (const subagent of context.subagents.values()) {
        if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
        yield* emitSubagent(context, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
          prompt: subagent.task.prompt,
          title: subagent.task.title,
          model: subagent.task.model,
          status: settledStatus === "completed" ? "idle" : settledStatus,
          childSessionId: subagent.childSessionId,
          result: null,
        });
      }
    }
    if (settledStatus === "completed") {
      yield* terminalizeOpenForegroundTools(context);
    } else if (settledStatus === "interrupted") {
      yield* terminalizeOpenRunOwnedItems(context, {
        terminalizeSubagents: directStopQuarantine,
      });
    }
    yield* mcpSessions.clearToolResults(context.input.threadId);
    yield* closeTextStreams(context);
    if (settledStatus === "completed") yield* markClosingAssistantSegments(context);
    // Ingestion may stop at turn.terminal, before a delayed flush would run.
    yield* textEmissionPermit.withPermit(
      Effect.forEach(context.subagents.values(), flushPendingSubagentAssistant, {
        discard: true,
      }),
    );
    if (settledStatus !== "failed") {
      yield* emitProviderRetry(context, settledStatus);
    }
    if (
      compactsContext &&
      isCompactCommand(context.input.message) &&
      settledStatus === "completed"
    ) {
      yield* markSessionCompacted(context.nativeThreadId);
    }
    const now = yield* DateTime.now;
    if (
      compactsContext &&
      isCompactionMessage(context.input.message) &&
      settledStatus === "completed" &&
      !context.tools.keys().some((id) => id.startsWith("acp-compaction:"))
    ) {
      context.contextUsage = null;
      yield* Ref.update(contextUsageBySessionId, (current) => {
        const updated = new Map(current);
        updated.delete(context.nativeThreadId);
        return updated;
      });
      const nativeItemId = `${context.nativeTurnId}:compaction`;
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          parentItemId: null,
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
          type: "compaction",
          driver,
          status: "completed",
          title: "Context compacted",
          startedAt: context.startedAt,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
    yield* reportAgentModeChanges(context.input.threadId);
    const executedModel =
      flavor.executedModel === undefined
        ? undefined
        : yield* flavor.executedModel(context.nativeThreadId);
    const settledTurn = providerTurnPayload(context, settledStatus, now);
    const turn: OrchestrationV2ProviderTurn =
      executedModel === undefined
        ? settledTurn
        : {
            ...settledTurn,
            model: executedModel,
            ...(settledTurn.turnTokenUsage === undefined
              ? {}
              : {
                  turnTokenUsage: { ...settledTurn.turnTokenUsage, models: [executedModel] },
                }),
          };
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver,
      threadId: context.input.threadId,
      providerTurn: turn,
    });
    // A native /goal ends with the prompt that set it.
    const goalEnded =
      context.input.providerThread.goal != null ||
      (yield* Ref.get(providerThreadByNativeSessionId)).get(context.nativeThreadId)?.goal != null;
    const updatedProviderThread: OrchestrationV2ProviderThread = {
      ...context.input.providerThread,
      providerSessionId: input.providerSessionId,
      status: threadDisposition === "broken" ? "error" : "active",
      lastRunOrdinal: context.input.runOrdinal,
      firstRunOrdinal: context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
      contextUsage: context.contextUsage,
      nativeMetadata: context.nativeMetadata,
      ...(goalEnded ? { goal: null } : {}),
      updatedAt: now,
    };
    yield* Ref.update(providerThreadByNativeSessionId, (current) =>
      new Map(current).set(context.nativeThreadId, updatedProviderThread),
    );
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver,
      providerThread: updatedProviderThread,
    });
    const rootSessionId = yield* Ref.get(activeSessionId);
    const childTurnsContinue =
      (settledStatus === "failed" &&
        (options?.childTurnsContinue === true ||
          (deps.followsAgentWorkState &&
            rootSessionId !== null &&
            hasWorkingDescendant(rootSessionId)))) ||
      (settledStatus === "completed" && options?.childTurnsContinue === true);
    yield* emitProviderEvent(
      settledStatus === "failed"
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            failureItemOrdinal: yield* resolveItemOrdinal(
              context,
              `terminal-failure:${context.providerTurnId}`,
            ),
            status: settledStatus,
            ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
            failure: failure ?? makeProviderFailure({ class: "provider_error" }),
            ...(context.providerRetry === undefined
              ? {}
              : {
                  retry: context.providerRetry.retry,
                  retryStartedAt: context.providerRetry.startedAt,
                }),
            threadDisposition,
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            status: settledStatus,
            ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
            failure: null,
            threadDisposition,
          },
    );
    const subagentsRequiringCarryover = [...context.subagents.values()].filter(
      acpSubagentHasPendingBackgroundWork,
    );
    if (subagentsRequiringCarryover.length > 0 && !directStopQuarantine) {
      const sessionId = yield* Ref.get(activeSessionId);
      if (sessionId !== null) {
        yield* Ref.set(carryoverSubagents, {
          sessionId,
          projectsLateTerminals: settledStatus === "completed" || childTurnsContinue,
          subagents: subagentsRequiringCarryover,
        });
      }
    }
    yield* Ref.set(activeTurn, null);
    yield* deps.reportRuntimeGone;
    if (settledStatus === "completed" && !directStopQuarantine) {
      yield* detachBackgroundCommands(context);
    }
    steerInjections.clear();
    if (
      deps.postSettleContinuationEnabled &&
      settledStatus === "completed" &&
      !directStopQuarantine &&
      (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, flavor),
      )
    ) {
      const sessionId = yield* Ref.get(activeSessionId);
      if (sessionId !== null) {
        yield* offerContinuationRun(sessionId);
      }
    }
    if (settledStatus !== "completed") {
      yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
    }
    yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
  });

  const schedulePostSettleHoldExpiry = Effect.fn("AcpAdapterV2.schedulePostSettleHoldExpiry")(
    function* (context: ActiveAcpTurn) {
      const hold = flavor.postSettleCommandHold;
      if (hold === undefined) return;
      if (!context.promptSettled || context.finalized) return;
      const timeoutMillis = Duration.toMillis(hold.timeout);
      const isRunningCommand = (tool: AcpToolCallState) =>
        toolStatus(tool.status) === "running" && hold.isCommand(tool);
      let quietSince = yield* Clock.currentTimeMillis;
      // Armed even without a command yet: a pending reply can still start one.
      yield* Effect.gen(function* () {
        while (!context.finalized) {
          quietSince = Math.max(quietSince, context.lastProgressAt);
          const now = yield* Clock.currentTimeMillis;
          const remaining = quietSince + timeoutMillis - now;
          if (remaining > 0) {
            yield* Effect.sleep(Duration.millis(remaining));
            continue;
          }
          if (
            context.tools.values().some(isRunningCommand) &&
            !hasDeferredBackgroundWork(context, isRunningCommand)
          ) {
            yield* finalizeTurn(context, context.promptSettledStatus ?? "completed");
            return;
          }
          // Something else still holds the turn; count silence again once it clears.
          quietSince = now;
        }
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    },
  );

  return {
    providerTurnPayload,
    terminalizeOpenForegroundTools,
    promptStillRunsAfterHold,
    quarantineStoppedRun,
    finalizeTurn,
    schedulePostSettleHoldExpiry,
  };
}

export function makeDeferredFinalization(deps: {
  readonly options: AcpAdapterV2Options;
  readonly flavor: AcpAdapterV2Flavor;
  readonly sessionScope: Scope.Scope;
  readonly defersFinalizeForBackgroundWork: boolean;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
}) {
  const { options, flavor, sessionScope, hasDeferredBackgroundWork, finalizeTurn } = deps;

  const scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(function* (
    context: ActiveAcpTurn,
  ): Effect.fn.Return<void> {
    if (!deps.defersFinalizeForBackgroundWork) return;
    if (!context.promptSettled || context.finalized || context.interrupted) return;
    if (hasDeferredBackgroundWork(context)) return;
    context.backgroundFinalizeGeneration += 1;
    const generation = context.backgroundFinalizeGeneration;
    const replyOpen = context.replyOpen;
    const debounce = replyOpen ? ACP_OPEN_REPLY_QUIET_LIMIT : ACP_DEFERRED_FINALIZE_DEBOUNCE;
    yield* Effect.gen(function* () {
      yield* Effect.sleep(debounce);
      const stillCurrent = () =>
        !context.finalized &&
        !context.interrupted &&
        context.backgroundFinalizeGeneration === generation &&
        !hasDeferredBackgroundWork(context);
      if (!stillCurrent()) return;
      const pendingReply =
        !replyOpen && flavor.hasPendingReply !== undefined
          ? yield* flavor.hasPendingReply(context.nativeThreadId)
          : false;
      if (!stillCurrent()) return;
      if (pendingReply) {
        context.replyOpen = true;
        yield* scheduleDeferredFinalize(context);
        return;
      }
      const status = context.promptSettledStatus ?? "completed";
      yield* finalizeTurn(context, status);
    }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    yield* options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
  });

  return scheduleDeferredFinalize;
}
