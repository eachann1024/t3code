import {
  type OrchestrationV2ProviderThreadNativeMetadata,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  applyAcpAgentTerminalUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  acpContentBlockDisplayText,
  embeddedTerminalIdsFromSessionUpdate,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  type AcpPlanUpdate,
  type AcpAgentTerminalState,
  type AcpToolCallState,
} from "../runtimeModel.ts";
import { acpChangedPathsOfToolCall, mergeAcpChangedPaths } from "../clientPolicy.ts";
import { resolveEmbeddedTerminalContent, type AcpClientTerminals } from "../clientTerminals.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  acpRootSessionUpdateIngestsOutput,
  acpPostSettleContinuationOfferEvidence,
  acpIsProviderContinuationMessage,
  acpCarryoverTerminalShouldClearContinuation,
} from "./continuationEvidence.ts";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import { acpSubagentStatusIsTerminal } from "./subagentSupport.ts";
import {
  appendToolContentText,
  textFromUnknown,
  type ProjectedToolStatus,
} from "./toolProjection.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2SubagentUpdate } from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";

export function makeAgentTerminalProjection(deps: {
  readonly sessionScopedId: (sessionId: string, nativeId: string) => string;
  readonly toolCallIdsByAgentTerminalId: Map<string, Set<string>>;
  readonly agentTerminalsById: Map<string, AcpAgentTerminalState>;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
}) {
  const { sessionScopedId, toolCallIdsByAgentTerminalId, agentTerminalsById, setToolOutputText } =
    deps;

  const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (
      update.sessionUpdate !== "terminal_update" &&
      update.sessionUpdate !== "terminal_output_chunk"
    ) {
      return false;
    }
    const terminalKey = sessionScopedId(notification.sessionId, update.terminalId);
    const next = applyAcpAgentTerminalUpdate(agentTerminalsById.get(terminalKey), update);
    agentTerminalsById.set(terminalKey, next);
    if (context === null || notification.sessionId !== context.nativeThreadId) return true;
    const status =
      next.exitStatus === undefined
        ? ("inProgress" as const)
        : next.exitStatus.exitCode === 0
          ? ("completed" as const)
          : ("failed" as const);
    const embeddedToolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
    const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
    const projectedToolCallIds = linked
      ? [...embeddedToolCallIds]
      : [`acp-agent-terminal:${update.terminalId}`];
    const output = next.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
    for (const toolCallId of projectedToolCallIds) {
      const existing = context.tools.get(toolCallId);
      const seeded: AcpToolCallState =
        existing ??
        ({
          toolCallId,
          kind: "execute",
          title: next.command ?? "Terminal",
          status,
          ...(next.command === undefined ? {} : { command: next.command }),
          data: { toolCallId },
        } satisfies AcpToolCallState);
      yield* deps.emitTool(
        context,
        setToolOutputText(
          {
            ...seeded,
            // An agent-reported tool owns its status; terminal state only drives the synthetic one.
            status: (linked ? existing?.status : undefined) ?? status,
            ...(next.command === undefined ? {} : { command: next.command }),
          },
          output,
        ),
      );
    }
    return true;
  });

  return { projectAgentTerminalUpdate };
}

export function makeSessionUpdates(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  readonly extractSubagentUpdate: (
    tool: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly nativeMetadataBySessionId: Ref.Ref<
    Map<string, OrchestrationV2ProviderThreadNativeMetadata>
  >;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly suppressPostSettleMonitorPrompt: Ref.Ref<boolean>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly applyBackgroundTaskMutationRunning: (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) => Effect.Effect<void>;
  readonly publishProviderThreadState: (
    sessionId: string,
    context: ActiveAcpTurn | null,
  ) => Effect.Effect<void>;
  readonly projectExtractedContextUsage: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly emitProviderRetry: (
    context: ActiveAcpTurn,
    status: "running" | "completed" | "interrupted" | "cancelled",
  ) => Effect.Effect<void>;
  readonly appendText: (
    context: ActiveAcpTurn,
    kind: "user" | "reasoning" | "assistant",
    text: string,
    messageId?: string | null | undefined,
  ) => Effect.Effect<void>;
  readonly replaceText: (
    context: ActiveAcpTurn,
    kind: "user" | "reasoning" | "assistant",
    text: string,
    messageId: string,
  ) => Effect.Effect<void>;
  readonly projectSubagentNotification: (
    subagent: ActiveAcpSubagent,
    notification: EffectAcpSchema.SessionNotification,
    owner: ActiveAcpTurn,
  ) => Effect.Effect<void>;
  readonly projectSubagentTool: (
    subagent: ActiveAcpSubagent,
    sessionId: string,
    toolCall:
      | AcpToolCallState
      | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
    projectedStatus?: ProjectedToolStatus,
    owner?: ActiveAcpTurn,
  ) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
  readonly followNativeChild: (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly appendToolOutputText: (
    toolCall: AcpToolCallState,
    appendOutput: string,
  ) => AcpToolCallState;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly idleReportedSubagents: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
  readonly markAwaitingBackgroundHydration: (
    context: ActiveAcpTurn,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly markPendingInjectedReport: (
    context: ActiveAcpTurn,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly clearMidTurnUnreportedTaskIds: (taskIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly emitNotice: (
    context: ActiveAcpTurn,
    notice: { readonly severity: string; readonly title: string; readonly description?: string },
  ) => Effect.Effect<void>;
  readonly emitPlan: (
    context: ActiveAcpTurn,
    update: AcpPlanUpdate,
    sessionScoped: boolean,
  ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
  readonly offerContinuationRun: (_sessionId: string) => Effect.Effect<boolean>;
  readonly applyLateBackgroundMutation: (
    sessionId: string,
    mutation: { readonly taskId: string; readonly status: "running" | "completed" | "failed" },
  ) => Effect.Effect<void>;
  readonly projectDetachedBackgroundCommand: (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly projectDetachedUnawaitedTool: (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly bufferPostSettleWake: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<{ buffered: boolean; offerContinuation: boolean; stopProcessing: boolean }>;
  readonly applyFinalizedActiveTurnSubagentTerminal: (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<boolean>;
  readonly projectAgentTerminalUpdate: (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly settleIdleWork: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly recordLoadedHistory: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly updateCarryoverSubagentStatus: (
    nativeIdOrChildSessionId: string,
    status:
      | "idle"
      | "pending"
      | "failed"
      | "running"
      | "waiting"
      | "completed"
      | "interrupted"
      | "cancelled",
    result?: string | null | undefined,
    options?: { readonly project?: boolean } | undefined,
  ) => Effect.Effect<boolean>;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
}) {
  const {
    flavor,
    activeTurn,
    extractSubagentUpdate,
    activeSessionId,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    wakeBuffer,
    continuationRequested,
    stoppedRunQuarantine,
    carryoverSubagents,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    runningBackgroundTaskIds,
    applyBackgroundTaskMutationRunning,
    publishProviderThreadState,
    projectExtractedContextUsage,
    emitProviderRetry,
    appendText,
    replaceText,
    projectSubagentNotification,
    projectSubagentTool,
    emitSubagent,
    followNativeChild,
    setToolOutputText,
    appendToolOutputText,
    hasDeferredBackgroundWork,
    idleReportedSubagents,
    rearmDeferredFinalize,
    markAwaitingBackgroundHydration,
    markPendingInjectedReport,
    clearMidTurnUnreportedTaskIds,
    emitNotice,
    emitPlan,
    offerContinuationRun,
    applyLateBackgroundMutation,
    projectDetachedBackgroundCommand,
    projectDetachedUnawaitedTool,
    bufferPostSettleWake,
    projectAgentTerminalUpdate,
    settleIdleWork,
    recordLoadedHistory,
  } = deps;

  const handleSessionUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const context = yield* Ref.get(activeTurn);
    const update = notification.update;
    if (
      deps.followsAgentWorkState &&
      flavor.extractSubagentSessionEvent !== undefined &&
      notification.sessionId !== (yield* Ref.get(activeSessionId)) &&
      (yield* Ref.get(stoppedRunQuarantine))
    )
      return;
    yield* projectExtractedContextUsage(notification, true);
    if (yield* projectAgentTerminalUpdate(notification, context)) return;
    if (yield* projectDetachedBackgroundCommand(notification, context)) return;
    if (context !== null && (yield* projectDetachedUnawaitedTool(notification, context))) {
      // Mid-finalize, bufferPostSettleWake cannot see this completion; offer its wake here.
      if (
        context.finalized &&
        context.finalizedStatus === "completed" &&
        deps.postSettleContinuationEnabled &&
        (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
        acpPostSettleContinuationOfferEvidence(notification, flavor)
      ) {
        yield* offerContinuationRun(notification.sessionId);
      }
      return;
    }
    if (flavor.replyEndsWithUsageUpdate === true) {
      if (context === null) {
        // A reply can end before its continuation run starts; replay its end with its output.
        if (update.sessionUpdate === "usage_update" && (yield* Ref.get(wakeBuffer)).length > 0) {
          yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        }
      } else if (context.nativeThreadId === notification.sessionId) {
        if (update.sessionUpdate === "usage_update") {
          context.replyOpen = false;
          yield* idleReportedSubagents(context);
          yield* rearmDeferredFinalize(context);
        } else if (acpRootSessionUpdateIngestsOutput(notification)) {
          context.replyOpen = true;
        }
      }
    }
    if (update.sessionUpdate === "usage_update" || update.sessionUpdate === "session_info_update") {
      const stateEvent = parseSessionUpdateEvent(notification).events.find(
        (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
      );
      if (stateEvent === undefined) return;
      if (stateEvent._tag === "UsageUpdated") {
        yield* Ref.update(contextUsageBySessionId, (current) =>
          new Map(current).set(notification.sessionId, stateEvent.usage),
        );
        if (context?.nativeThreadId === notification.sessionId) {
          context.contextUsage = stateEvent.usage;
        }
      } else {
        const metadata = yield* Ref.modify(nativeMetadataBySessionId, (current) => {
          const merged = {
            ...current.get(notification.sessionId),
            ...stateEvent.metadata,
          };
          return [merged, new Map(current).set(notification.sessionId, merged)] as const;
        });
        if (context?.nativeThreadId === notification.sessionId) {
          context.nativeMetadata = metadata;
        }
      }
      yield* publishProviderThreadState(notification.sessionId, context);
      return;
    }
    if (yield* followNativeChild(notification, context)) return;
    if (
      deps.followsAgentWorkState &&
      !(yield* Ref.get(stoppedRunQuarantine)) &&
      notification.sessionId === (yield* Ref.get(activeSessionId))
    ) {
      if (update.sessionUpdate === "state_update") deps.agentWork = update;
      if (
        update.sessionUpdate === "user_message" ||
        update.sessionUpdate === "user_message_chunk"
      ) {
        deps.agentWork = { sessionUpdate: "state_update", state: "running" };
        if (context !== null) {
          context.workAccepted = true;
          if (!context.finalized) return;
        }
      }
      if (context !== null && update.sessionUpdate === "state_update" && update.state === "idle") {
        yield* settleIdleWork(context);
      } else if (
        context === null &&
        !(yield* Ref.get(stoppedRunQuarantine)) &&
        (acpRootSessionUpdateIngestsOutput(notification) ||
          update.sessionUpdate === "user_message" ||
          update.sessionUpdate === "user_message_chunk" ||
          (update.sessionUpdate === "state_update" && update.state === "running"))
      ) {
        yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        yield* offerContinuationRun(notification.sessionId);
        return;
      }
    }
    if (
      context?.finalized === true &&
      (yield* deps.applyFinalizedActiveTurnSubagentTerminal(context, notification))
    ) {
      return;
    }
    if (
      context !== null &&
      context.finalized &&
      (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size > 0 &&
      (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      yield* Ref.set(suppressPostSettleMonitorPrompt, true);
      return;
    }
    if (
      context !== null &&
      (yield* Ref.get(suppressPostSettleMonitorPrompt)) &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      return;
    }
    if (
      context?.finalized === true &&
      update.sessionUpdate === "user_message_chunk" &&
      update.content.type === "text"
    ) {
      const mutations = flavor.extractBackgroundToolMutation?.(update.content.text) ?? [];
      for (const mutation of mutations) {
        yield* applyLateBackgroundMutation(notification.sessionId, mutation);
      }
      return;
    }
    if (context === null) {
      if (yield* Ref.get(stoppedRunQuarantine)) {
        return;
      }
      const bufferOutcome = yield* bufferPostSettleWake(notification);
      // Completed roots retain subscribers and can project terminals now; interrupted roots may lack runId ownership.
      const carryover = yield* Ref.get(carryoverSubagents);
      const rootTerminalCanStillProject =
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
        carryover.projectsLateTerminals;
      const projectCarryover = rootTerminalCanStillProject;
      let carryoverTerminalized = false;
      if (
        flavor.extractSubagentUpdate !== undefined &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = extractSubagentUpdate(toolCall);
          if (subagentUpdate === undefined) continue;
          if (!acpSubagentStatusIsTerminal(subagentUpdate.status)) {
            continue;
          }
          if (
            yield* deps.updateCarryoverSubagentStatus(
              subagentUpdate.nativeTaskId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            )
          ) {
            carryoverTerminalized = true;
          }
          if (
            subagentUpdate.childSessionId !== null &&
            (yield* deps.updateCarryoverSubagentStatus(
              subagentUpdate.childSessionId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            ))
          ) {
            carryoverTerminalized = true;
          }
        }
      }
      if (
        update.sessionUpdate === "user_message_chunk" &&
        update.content.type === "text" &&
        flavor.extractSubagentEndNotice !== undefined
      ) {
        const notice = flavor.extractSubagentEndNotice(update.content.text);
        if (
          notice !== undefined &&
          (yield* deps.updateCarryoverSubagentStatus(
            notice.childSessionId,
            notice.status,
            undefined,
            {
              project: projectCarryover,
            },
          ))
        ) {
          carryoverTerminalized = true;
        }
      }
      const continuationOffered = bufferOutcome.offerContinuation
        ? yield* offerContinuationRun(notification.sessionId)
        : false;
      const wakeOutcome = { ...bufferOutcome, continuationOffered };
      if (carryoverTerminalized && !wakeOutcome.buffered) {
        if (
          acpCarryoverTerminalShouldClearContinuation({
            continuationOffered: wakeOutcome.continuationOffered,
            wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
          })
        ) {
          yield* Ref.set(continuationRequested, false);
        }
        return;
      }
      if (wakeOutcome.stopProcessing) {
        return;
      }
      yield* recordLoadedHistory(notification, true);
      return;
    }
    if (context.finalized) return;
    const rootSessionId = yield* Ref.get(activeSessionId);
    if (notification.sessionId !== rootSessionId) {
      if (context.finalized) return;
      if (flavor.extractSubagentUpdate === undefined) return;
      const subagent = context.subagentsBySessionId.get(notification.sessionId);
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (subagent === undefined) return;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = extractSubagentUpdate(toolCall);
          if (subagentUpdate !== undefined) {
            if (
              subagentUpdate.nativeTaskId === nativeTaskId ||
              subagentUpdate.childSessionId === notification.sessionId
            ) {
              yield* emitSubagent(context, subagentUpdate);
            }
            continue;
          }
          yield* projectSubagentTool(
            subagent,
            notification.sessionId,
            toolCall,
            undefined,
            context,
          );
        }
        return;
      }
      if (update.sessionUpdate === "tool_call_content_chunk") {
        if (subagent !== undefined)
          yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, context);
        return;
      }
      const isDisplayableAssistantUpdate =
        (update.sessionUpdate === "agent_message_chunk" &&
          acpContentBlockDisplayText(update.content) !== undefined) ||
        (update.sessionUpdate === "agent_message" && update.content !== undefined);
      if (!isDisplayableAssistantUpdate) {
        return;
      }
      if (subagent !== undefined) {
        yield* projectSubagentNotification(subagent, notification, context);
        return;
      }
      const buffered = context.pendingSubagentNotifications.get(notification.sessionId) ?? [];
      buffered.push(notification);
      context.pendingSubagentNotifications.set(notification.sessionId, buffered);
      return;
    }
    // The activeSessionId yield may let idle/prompt settlement finalize this context.
    if (context.finalized) return;
    if (
      context.promptSettled &&
      !acpIsProviderContinuationMessage(context.input.message) &&
      flavor.isProviderWakeNotification?.(notification) === true
    ) {
      if (hasDeferredBackgroundWork(context)) {
        yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        return;
      }
      yield* deps.finalizeTurn(context, context.promptSettledStatus ?? "completed");
      const wake = yield* bufferPostSettleWake(notification);
      if (wake.offerContinuation) {
        yield* offerContinuationRun(notification.sessionId);
      }
      return;
    }
    if (
      update.sessionUpdate !== "tool_call_update" &&
      update.sessionUpdate !== "plan" &&
      update.sessionUpdate !== "plan_update" &&
      update.sessionUpdate !== "plan_removed" &&
      acpRootSessionUpdateIngestsOutput(notification)
    ) {
      yield* emitProviderRetry(context, "completed");
    }
    if (
      context.outgoingPrompt !== undefined &&
      (update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk")
    ) {
      // ACP v2 prompt acknowledgments lack a messageId; correlate one full echo by content.
      if (
        context.consumedPromptMessageId === undefined &&
        update.sessionUpdate === "user_message" &&
        Equal.equals(update.content, context.outgoingPrompt)
      ) {
        context.consumedPromptMessageId = update.messageId;
      }
      if (
        context.consumedPromptMessageId !== undefined &&
        context.consumedPromptMessageId === update.messageId
      )
        return;
    }
    switch (update.sessionUpdate) {
      case "state_update": {
        const toolCallId = `${context.nativeTurnId}:requires-action`;
        const existing = context.tools.get(toolCallId);
        if (update.state === "requires_action") {
          yield* deps.emitTool(context, {
            toolCallId,
            kind: "other",
            title: "Action required",
            status: "requiresAction",
            data: { state: "requires_action" },
          });
        } else if (existing?.status === "requiresAction") {
          yield* deps.emitTool(context, {
            ...existing,
            status: "completed",
            data: { ...existing.data, state: update.state },
          });
        }
        break;
      }
      case "agent_message_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          const startsNewAssistantSegment = context.assistant.current === null;
          if (context.pendingInjectedReport.size > 0) {
            const reportedTaskIds = [...context.pendingInjectedReport];
            context.pendingInjectedReport.clear();
            yield* clearMidTurnUnreportedTaskIds(reportedTaskIds);
          } else if (
            startsNewAssistantSegment &&
            context.promptSettled &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0
          ) {
            context.earlyInjectedReportObserved = true;
          }
          yield* appendText(context, "assistant", text, update.messageId);
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          yield* appendText(context, "reasoning", text, update.messageId);
        }
        break;
      }
      case "user_message":
      case "agent_message":
      case "agent_thought": {
        if (update.content === undefined) break;
        const text = (update.content ?? [])
          .flatMap((content) => {
            const display = acpContentBlockDisplayText(content);
            return display === undefined ? [] : [display];
          })
          .join("\n");
        yield* replaceText(
          context,
          update.sessionUpdate === "user_message"
            ? "user"
            : update.sessionUpdate === "agent_message"
              ? "assistant"
              : "reasoning",
          text,
          update.messageId,
        );
        break;
      }
      case "tool_call_content_chunk": {
        const text =
          update.content.type === "content"
            ? acpContentBlockDisplayText(update.content.content)
            : update.content.type === "diff"
              ? "changes" in update.content
                ? update.content.patch?.text
                : update.content.newText
              : undefined;
        // A diff chunk names files the call changes; the tracked call keeps them for policy.
        const chunkPaths = acpChangedPathsOfToolCall({ content: [update.content] });
        const namesPaths = chunkPaths === "unknown" || chunkPaths.length > 0;
        if (text !== undefined || namesPaths) {
          const stored: AcpToolCallState = context.tools.get(update.toolCallId) ?? {
            toolCallId: update.toolCallId,
            status: "inProgress" as const,
            data: { toolCallId: update.toolCallId },
          };
          const previous = namesPaths
            ? {
                ...stored,
                changedPaths: mergeAcpChangedPaths(stored.changedPaths, chunkPaths),
              }
            : stored;
          // Text chunks extend the content list so a later content replacement still shows.
          yield* deps.emitTool(
            context,
            text === undefined
              ? previous
              : update.content.type === "content" && previous.data.rawOutput === undefined
                ? {
                    ...previous,
                    data: {
                      ...previous.data,
                      content: appendToolContentText(previous.data.content, text),
                    },
                  }
                : previous.data.rawOutput === undefined
                  ? setToolOutputText(
                      previous,
                      `${textFromUnknown(previous.data.content) ?? ""}${text}`,
                    )
                  : appendToolOutputText(previous, text),
          );
        }
        break;
      }
      case "compaction_summary_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          const toolCallId = `acp-compaction:${update.compactionId}`;
          const previous = context.tools.get(toolCallId) ?? {
            toolCallId,
            kind: "think",
            title: "Compact context",
            status: "inProgress" as const,
            data: { toolCallId },
          };
          yield* deps.emitTool(context, appendToolOutputText(previous, text));
        }
        break;
      }
      case "user_message_chunk": {
        if (update.content.type === "text" && flavor.extractBackgroundToolMutation) {
          const mutations = flavor.extractBackgroundToolMutation(update.content.text);
          const terminalTaskIds = mutations
            .filter((mutation) => mutation.status !== "running")
            .map((mutation) => mutation.taskId);
          const reportArrivedBeforeNotice =
            context.earlyInjectedReportObserved && terminalTaskIds.length > 0;
          if (reportArrivedBeforeNotice) {
            context.earlyInjectedReportObserved = false;
            yield* clearMidTurnUnreportedTaskIds(terminalTaskIds);
          }
          for (const mutation of mutations) {
            const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
            const previous = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
            if (previous !== undefined) {
              let nextStatus =
                mutation.status === "running"
                  ? ("inProgress" as const)
                  : mutation.status === "failed"
                    ? ("failed" as const)
                    : ("completed" as const);
              if (nextStatus !== "inProgress") {
                yield* markAwaitingBackgroundHydration(context, mutation.taskId);
                nextStatus = "inProgress";
              }
              yield* deps.emitTool(
                context,
                appendToolOutputText({ ...previous, status: nextStatus }, mutation.appendOutput),
              );
            }
            yield* applyBackgroundTaskMutationRunning(mutation);
            if (mutation.status !== "running" && !reportArrivedBeforeNotice) {
              yield* markPendingInjectedReport(context, mutation.taskId);
            }
          }
        }
        if (update.content.type === "text" && flavor.extractSubagentEndNotice) {
          const notice = flavor.extractSubagentEndNotice(update.content.text);
          const subagent =
            notice !== undefined
              ? context.subagentsBySessionId.get(notice.childSessionId)
              : undefined;
          if (
            notice !== undefined &&
            subagent !== undefined &&
            (subagent.task.status === "running" || subagent.task.status === "pending")
          ) {
            // Agents may answer without hydrating output; finish the subagent so deferred finalize can close.
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: notice.status,
              childSessionId: notice.childSessionId,
              result: null,
              suppressNormalTool: true,
            });
          }
        }
        break;
      }
      default: {
        const parsed = parseSessionUpdateEvent(notification);
        for (const event of parsed.events) {
          if (event._tag === "ToolCallUpdated") {
            yield* deps.emitTool(context, event.toolCall, undefined, event.rawPayload);
          } else if (event._tag === "PlanUpdated") {
            yield* emitPlan(context, event.payload, update.sessionUpdate !== "plan");
          } else if (event._tag === "NoticeReceived") {
            yield* emitNotice(context, event);
          } else if (event._tag === "UnknownUpdate") {
            yield* deps.emitTool(context, {
              toolCallId: `${context.nativeTurnId}:unsupported:${event.updateType}`,
              kind: "other",
              title: `Unsupported ACP update: ${event.updateType}`,
              status: "completed",
              data: { updateType: event.updateType },
            });
          }
        }
      }
    }
    yield* rearmDeferredFinalize(context);
  });

  return { handleSessionUpdate };
}

export function makeRuntimeNotificationHandlers(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly clientTerminals: AcpClientTerminals | undefined;
  readonly rememberEmbeddedTerminals: (input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly terminalIds: ReadonlyArray<string>;
  }) => void;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly steerInjection: (steerId: string) => Deferred.Deferred<void, never>;
  readonly publishSessionConfiguration: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<void>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly advertisedCommandNames: SubscriptionRef.SubscriptionRef<
    Map<string, ReadonlySet<string>>
  >;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly projectExtractedContextUsage: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly notePromptProgress: (
    notification?: EffectAcpSchema.SessionNotification | undefined,
  ) => Effect.Effect<void>;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly recordLoadedHistory: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly handleSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
}) {
  const {
    flavor,
    clientTerminals,
    rememberEmbeddedTerminals,
    activeTurn,
    steerInjection,
    publishSessionConfiguration,
    markSessionCompacted,
    advertisedCommandNames,
    runRuntimeCallbackAtGeneration,
    projectExtractedContextUsage,
    notePromptProgress,
    recordLoadedHistory,
    handleSessionUpdate,
  } = deps;

  // Only the flavor's own start marker counts: agents also send late
  // updates for the previous prompt (Kiro's context usage) and echoes
  // that arrive before they would honor a cancel.
  const markPromptStarted = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const promptStarts = flavor.cancelAfterPromptStarts?.isStart;
    if (promptStarts === undefined) return;
    const context = yield* Ref.get(activeTurn);
    if (context === null || context.nativeThreadId !== notification.sessionId) return;
    if (!(yield* Deferred.isDone(context.promptDispatched))) return;
    if (!promptStarts(notification.update)) return;
    yield* Deferred.succeed(context.promptStarted, undefined);
  });
  const projectAcpRuntimeSessionUpdateEffect =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(
      function* (rawNotification: EffectAcpSchema.SessionNotification) {
        if (flavor.ignoreSessionUpdate?.(rawNotification) === true) return;
        // Replayed history feeds snapshots only; it must not drive live turn or wake state.
        if (sessionUpdateIsReplay(rawNotification)) {
          const normalized = flavor.normalizeSessionUpdate?.(rawNotification) ?? rawNotification;
          yield* projectExtractedContextUsage(normalized, false);
          yield* recordLoadedHistory(normalized, false);
          return;
        }
        yield* notePromptProgress(rawNotification);
        const nativePromptId = flavor.forkFromTurn?.nativeTurnId(rawNotification);
        if (nativePromptId !== undefined) {
          const context = yield* Ref.get(activeTurn);
          if (context !== null && context.nativeThreadId === rawNotification.sessionId) {
            context.nativePromptId ??= nativePromptId;
          }
        }
        const injectedSteerId = flavor.steering?.injectedSteerId?.(rawNotification);
        if (injectedSteerId !== undefined) {
          yield* Deferred.succeed(steerInjection(injectedSteerId), undefined);
        }
        yield* markPromptStarted(rawNotification);
        const embedded = embeddedTerminalIdsFromSessionUpdate(rawNotification);
        if (embedded !== undefined) {
          rememberEmbeddedTerminals({
            ...embedded,
            sessionId: rawNotification.sessionId,
          });
        }
        const notification =
          clientTerminals === undefined
            ? rawNotification
            : resolveEmbeddedTerminalContent(rawNotification, clientTerminals.readOutputSnapshot);
        if (notification.update.sessionUpdate === "available_commands_update") {
          const sessionId = rawNotification.sessionId;
          const advertisedCommands = notification.update.availableCommands;
          yield* SubscriptionRef.update(advertisedCommandNames, (current) => {
            const updated = new Map(current);
            updated.set(
              sessionId,
              new Set(advertisedCommands.map((command) => command.name.trim().toLowerCase())),
            );
            return updated;
          });
          yield* flavor.onAvailableCommandsUpdate?.(advertisedCommands) ?? Effect.void;
        }
        if (
          notification.update.sessionUpdate === "config_option_update" ||
          notification.update.sessionUpdate === "current_mode_update"
        ) {
          yield* publishSessionConfiguration(deps.runtime);
        }
        const normalized = flavor.normalizeSessionUpdate?.(notification) ?? notification;
        // Turn projection misses compactions that finish while idle or after settlement.
        if (
          normalized.update.sessionUpdate === "compaction_update" &&
          normalized.update.status === "completed"
        ) {
          yield* markSessionCompacted(normalized.sessionId, normalized.update.compactionId);
        }
        yield* handleSessionUpdate(normalized);
      },
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to project an ACP session update",
            cause,
          }),
      ),
    );
  const projectAcpRuntimeSessionUpdate = (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) =>
    runRuntimeCallbackAtGeneration(
      handlerGeneration,
      projectAcpRuntimeSessionUpdateEffect(rawNotification),
    ).pipe(Effect.asVoid);

  return { projectAcpRuntimeSessionUpdateEffect, projectAcpRuntimeSessionUpdate };
}
