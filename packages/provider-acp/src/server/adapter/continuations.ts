import { type ProviderDriverKind, type ProviderThreadId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import { parseSessionUpdateEvent, type AcpToolCallState } from "../runtimeModel.ts";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
  acpPostSettleWakeShouldBuffer,
  acpPostSettleMonitorPromptShouldSuppress,
} from "./continuationEvidence.ts";
import { type ActiveAcpTurn } from "./sessionState.ts";
import { toolStatus, type ProjectedToolStatus } from "./toolProjection.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2Options } from "./types.ts";

export function makeContinuations(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly continuationRequests: AcpAdapterV2Options["continuationRequests"];
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly postSettleContinuationEnabled: boolean;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly lastTurnRoute: Ref.Ref<{
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  } | null>;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly wakeReports: Ref.Ref<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly continuationGeneration: Ref.Ref<number>;
  readonly continuationPermit: Semaphore.Semaphore;
  readonly continuationClosed: Ref.Ref<boolean>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly suppressPostSettleMonitorPrompt: Ref.Ref<boolean>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly detachedBackgroundCommands: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly backgroundCommandTurn: (taskId: string) => Effect.Effect<ActiveAcpTurn | undefined>;
  readonly endedBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly applyBackgroundTaskMutationRunning: (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) => Effect.Effect<void>;
  readonly trackRunningBackgroundTools: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
}) {
  const {
    flavor,
    driver,
    continuationRequests,
    input,
    activeTurn,
    activeSessionId,
    lastTurnRoute,
    wakeBuffer,
    wakeReports,
    continuationRequested,
    continuationGeneration,
    continuationPermit,
    continuationClosed,
    stoppedRunQuarantine,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    detachedUnawaitedTools,
    backgroundCommandTurn,
    endedBackgroundTaskIds,
    applyBackgroundTaskMutationRunning,
    trackRunningBackgroundTools,
    captureProposedPlan,
    setToolOutputText,
    rearmDeferredFinalize,
  } = deps;

  const offerContinuationRun = Effect.fnUntraced(function* (_sessionId: string) {
    if (continuationRequests === undefined) {
      return false;
    }
    const pending = yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        if (yield* Ref.get(continuationClosed)) return Option.none();
        if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
        if (yield* Ref.get(continuationRequested)) return Option.none();
        const route = yield* Ref.get(lastTurnRoute);
        if (route === null) return Option.none();
        yield* Ref.set(continuationRequested, true);
        const generation = yield* Ref.updateAndGet(continuationGeneration, (value) => value + 1);
        const reports = yield* Ref.modify(wakeReports, ({ reports }) => [
          reports,
          { reports, offered: new Set(reports.keys()) },
        ]);
        return Option.some({ route, generation, reports });
      }),
    );
    if (Option.isNone(pending)) return false;
    const { route, generation, reports } = pending.value;
    const notification = backgroundWorkNotification([...reports.values()]);
    yield* Effect.logInfo("orchestration-v2.acp-wake-turn-detected", {
      driver,
      providerSessionId: input.providerSessionId,
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
    });
    yield* continuationRequests.offer({
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
      driver,
      detail: null,
      ...(notification === null ? {} : { notification }),
      clearIfCurrent: () =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(continuationGeneration)) === generation) {
              yield* Ref.set(continuationRequested, false);
            }
          }),
        ),
      dispatchIfCurrent: (effect) =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            const clearIfOwner = Effect.gen(function* () {
              if ((yield* Ref.get(continuationGeneration)) === generation) {
                yield* Ref.set(continuationRequested, false);
              }
            });
            if (yield* Ref.get(stoppedRunQuarantine)) {
              yield* clearIfOwner;
              return Option.none();
            }
            if ((yield* Ref.get(continuationGeneration)) !== generation) {
              return Option.none();
            }
            if (!(yield* Ref.get(continuationRequested))) return Option.none();
            // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
            const exit = yield* Effect.exit(effect);
            if (Exit.isFailure(exit)) {
              yield* clearIfOwner;
              return yield* Effect.failCause(exit.cause);
            }
            return Option.some(exit.value);
          }),
        ),
    });
    return true;
  });

  const applyLateBackgroundMutation = Effect.fnUntraced(function* (
    sessionId: string,
    mutation: {
      readonly taskId: string;
      readonly status: "running" | "completed" | "failed";
    },
  ) {
    const taskAlreadyEnded = (yield* Ref.get(endedBackgroundTaskIds)).has(mutation.taskId);
    yield* applyBackgroundTaskMutationRunning(mutation);
    if (mutation.status === "running") {
      if (taskAlreadyEnded && acpPostSettleMonitorPromptShouldSuppress(mutation)) {
        yield* Ref.set(suppressPostSettleMonitorPrompt, true);
      }
      return;
    }
    // Only a new terminal may un-suppress output; re-delivery must not revive monitor ACK chatter.
    if (!taskAlreadyEnded) {
      yield* Ref.set(suppressPostSettleMonitorPrompt, false);
    }
    const activeContext = yield* Ref.get(activeTurn);
    if (activeContext !== null && !activeContext.finalized) {
      const handled = yield* Ref.get(handledBackgroundTaskIdsInActiveTurn);
      if (
        !activeContext.promptSettled &&
        !handled.has(mutation.taskId) &&
        activeContext.toolCallIdsByBackgroundTaskId.has(mutation.taskId)
      ) {
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) =>
          new Set(current).add(mutation.taskId),
        );
      }
      return;
    }
    if (
      deps.postSettleContinuationEnabled &&
      (yield* Ref.get(activeSessionId)) === sessionId &&
      (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, flavor),
      )
    ) {
      yield* offerContinuationRun(sessionId);
    }
  });

  // Structured task ends are authoritative, but emitting before prompt
  // settlement marks the result handled and suppresses its continuation.
  const finishRegisteredBackgroundTool = Effect.fnUntraced(function* (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) {
    const context = yield* backgroundCommandTurn(mutation.taskId);
    if (context === undefined || !context.promptSettled) return;
    const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
    const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
    if (tool === undefined) return;
    const status = toolStatus(tool.status);
    if (
      status !== "pending" &&
      status !== "running" &&
      !context.backgroundCommands.has(mutation.taskId)
    ) {
      return;
    }
    context.awaitingBackgroundHydration.delete(mutation.taskId);
    const finished = { ...tool, status: mutation.status };
    yield* deps.emitTool(
      context,
      mutation.output === undefined ? finished : setToolOutputText(finished, mutation.output),
      mutation.status,
    );
    yield* rearmDeferredFinalize(context);
  });

  // Output and replays for a detached command land on its row, not in the wake buffer.
  const projectDetachedBackgroundCommand = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
    if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
    const owner = [...(yield* Ref.get(detachedBackgroundCommands)).values()].find(
      (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
    );
    if (owner === undefined) return false;
    for (const event of parseSessionUpdateEvent(notification).events) {
      if (event._tag === "ToolCallUpdated") yield* deps.emitTool(owner, event.toolCall);
    }
    return true;
  });

  // A released outliving tool keeps its original row updated when its real completion arrives.
  const projectDetachedUnawaitedTool = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
    if (yield* Ref.get(stoppedRunQuarantine)) return false;
    if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
    const owner =
      (active?.finalized === true &&
      active.finalizedStatus === "completed" &&
      active.unawaitedToolCallIds.has(update.toolCallId) &&
      active.tools.has(update.toolCallId)
        ? active
        : undefined) ?? (yield* Ref.get(detachedUnawaitedTools)).get(update.toolCallId);
    if (owner === undefined) return false;
    for (const event of parseSessionUpdateEvent(notification).events) {
      if (event._tag === "ToolCallUpdated") yield* deps.emitTool(owner, event.toolCall);
    }
    return true;
  });

  const bufferPostSettleWake = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (!deps.postSettleContinuationEnabled || continuationRequests === undefined) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    if (yield* Ref.get(stoppedRunQuarantine)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    const rootSessionId = yield* Ref.get(activeSessionId);
    if (rootSessionId === null || notification.sessionId !== rootSessionId) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    const projectedDetachedUnawaitedTool = yield* projectDetachedUnawaitedTool(notification, null);
    if (!acpPostSettleWakeEvidence(notification, flavor)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: projectedDetachedUnawaitedTool,
      };
    }
    const update = notification.update;
    let alreadyHandledToolUpdate = false;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      yield* trackRunningBackgroundTools(notification);
      // Long-timeout get_command_or_subagent_output consumption ends with TaskOutput alone.
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const proposedPlanMarkdown = flavor.extractProposedPlanMarkdown?.(toolCall);
        if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
          yield* captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
        }
        const toolTaskId = flavor.extractBackgroundTaskId?.(toolCall);
        if (
          toolTaskId !== undefined &&
          (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(toolTaskId)
        ) {
          alreadyHandledToolUpdate = true;
        }
        if (flavor.extractBackgroundTaskCompletion !== undefined) {
          for (const completion of flavor.extractBackgroundTaskCompletion(toolCall)) {
            alreadyHandledToolUpdate =
              alreadyHandledToolUpdate ||
              (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(completion.taskId);
            yield* applyBackgroundTaskMutationRunning(completion);
          }
        }
      }
    }
    const backgroundWorkRunning = (yield* Ref.get(runningBackgroundTaskIds)).size > 0;
    const handledInTurnCount = (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size;
    // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
    const isInTurnHandledAgentChatter =
      handledInTurnCount > 0 &&
      (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk");
    // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
    let buffered = false;
    if (
      !alreadyHandledToolUpdate &&
      !projectedDetachedUnawaitedTool &&
      !isInTurnHandledAgentChatter &&
      acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
    ) {
      yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
      buffered = true;
    }
    if (!acpPostSettleContinuationOfferEvidence(notification, flavor)) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (backgroundWorkRunning) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (alreadyHandledToolUpdate) {
      if (!(yield* Ref.get(continuationRequested))) {
        yield* Ref.set(wakeBuffer, []);
      }
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    // Preserve wake frames for other tasks until their completion offers.
    if (isInTurnHandledAgentChatter) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    return {
      buffered,
      offerContinuation: true,
      stopProcessing: true,
    };
  });

  return {
    offerContinuationRun,
    applyLateBackgroundMutation,
    finishRegisteredBackgroundTool,
    projectDetachedBackgroundCommand,
    projectDetachedUnawaitedTool,
    bufferPostSettleWake,
  };
}
