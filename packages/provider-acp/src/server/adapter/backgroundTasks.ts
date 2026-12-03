import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/compat";
import { parseSessionUpdateEvent, type AcpToolCallState } from "../runtimeModel.ts";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import {
  acpSubagentStatusBlocksTurnSettlement,
  acpSubagentHasPendingBackgroundWork,
} from "./subagentSupport.ts";
import { toolStatus, type ProjectedToolStatus } from "./toolProjection.ts";
import {
  type AcpAdapterV2Flavor,
  type AcpAdapterV2SubagentUpdate,
  type AcpAdapterV2Options,
} from "./types.ts";

export function makeBackgroundTaskTracking(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly wakeReports: Ref.Ref<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly detachedBackgroundCommands: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly endedBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
}) {
  const { flavor, activeTurn, wakeReports } = deps;

  const recordWakeReport = Effect.fnUntraced(function* (key: string, report: BackgroundWorkReport) {
    const context = yield* Ref.get(activeTurn);
    if (context !== null && !context.promptSettled && !context.finalized) return;
    yield* Ref.update(wakeReports, ({ reports, offered }) => ({
      reports: new Map(reports).set(key, report),
      offered,
    }));
  });

  const endedDetachedBackgroundCommandLimit = 16;
  const detachedBackgroundCommandTurn = (taskId: string) =>
    Ref.get(deps.detachedBackgroundCommands).pipe(Effect.map((turns) => turns.get(taskId)));
  /** The turn a background task's terminal belongs to: its detached turn, else the live one. */
  const backgroundCommandTurn = Effect.fnUntraced(function* (taskId: string) {
    const detached = yield* detachedBackgroundCommandTurn(taskId);
    if (detached !== undefined) return detached;
    const active = yield* Ref.get(activeTurn);
    return active?.finalized === false ? active : undefined;
  });
  const detachBackgroundCommands = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    yield* Ref.update(deps.detachedBackgroundCommands, (current) => {
      const next = new Map(current);
      for (const taskId of context.backgroundCommands.keys()) next.set(taskId, context);
      const ended = [...next].filter(([taskId, turn]) => {
        const toolCallId = turn.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId === undefined ? undefined : turn.tools.get(toolCallId);
        const status = tool === undefined ? "completed" : toolStatus(tool.status);
        return status !== "pending" && status !== "running";
      });
      for (const [taskId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
        next.delete(taskId);
      }
      return next;
    });
    if (context.unawaitedToolCallIds.size > 0) {
      yield* Ref.update(deps.detachedUnawaitedTools, (current) => {
        const next = new Map(current);
        for (const toolCallId of context.unawaitedToolCallIds) {
          if (context.tools.has(toolCallId)) next.set(toolCallId, context);
        }
        const ended = [...next].filter(([toolCallId, turn]) => {
          const tool = turn.tools.get(toolCallId);
          const status = tool === undefined ? "completed" : toolStatus(tool.status);
          return status !== "pending" && status !== "running";
        });
        for (const [toolCallId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
          next.delete(toolCallId);
        }
        return next;
      });
    }
  });

  const endedBackgroundTaskIdLimit = 128;

  const setBackgroundTaskRunning =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (taskId: string, running: boolean) {
      if (running && (yield* Ref.get(deps.endedBackgroundTaskIds)).has(taskId)) {
        return;
      }
      yield* Ref.update(deps.runningBackgroundTaskIds, (current) => {
        if (current.has(taskId) === running) return current;
        const next = new Set(current);
        if (running) {
          next.add(taskId);
        } else {
          next.delete(taskId);
        }
        return next;
      });
    });

  const markBackgroundTaskEnded = (taskId: string) =>
    Ref.update(deps.endedBackgroundTaskIds, (current) => {
      if (current.has(taskId)) return current;
      const next = new Set(current).add(taskId);
      for (const oldest of next) {
        if (next.size <= endedBackgroundTaskIdLimit) break;
        next.delete(oldest);
      }
      return next;
    }).pipe(Effect.andThen(setBackgroundTaskRunning(taskId, false)));

  const applyBackgroundTaskMutationRunning = (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) =>
    mutation.status === "running"
      ? setBackgroundTaskRunning(mutation.taskId, true)
      : markBackgroundTaskEnded(mutation.taskId);

  const trackRunningBackgroundTools =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
    ): Effect.fn.Return<void> {
      if (flavor.extractBackgroundTaskId === undefined) return;
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const taskId = flavor.extractBackgroundTaskId(toolCall);
        if (taskId === undefined) continue;
        const status = toolStatus(toolCall.status);
        yield* setBackgroundTaskRunning(taskId, status === "pending" || status === "running");
      }
    });

  return {
    recordWakeReport,
    detachedBackgroundCommandTurn,
    backgroundCommandTurn,
    detachBackgroundCommands,
    setBackgroundTaskRunning,
    applyBackgroundTaskMutationRunning,
    trackRunningBackgroundTools,
  };
}

export function makeBackgroundWorkChecks(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly defersFinalizeForBackgroundWork: boolean;
  readonly agentRequests: Set<object>;
  readonly scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
}) {
  const { flavor, agentRequests, emitSubagent } = deps;

  const isMonitorEndNoticeText = (text: string): boolean =>
    /Monitor\s+["']?[0-9a-f-]{8,}/i.test(text) && /ended/i.test(text);

  const hasDeferredBackgroundWork = (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ): boolean => {
    if (flavor.wakeOnDetachedRequest && agentRequests.size > 0) return true;
    if (flavor.toolOutlivesPrompt !== undefined) {
      // A tool that never started has nothing to report later.
      for (const tool of context.tools.values()) {
        if (ignoreTool?.(tool) === true) continue;
        if (
          toolStatus(tool.status) === "running" &&
          !context.unawaitedToolCallIds.has(tool.toolCallId) &&
          flavor.toolOutlivesPrompt(tool)
        )
          return true;
      }
    }
    if (context.awaitingBackgroundHydration.size > 0) return true;
    if (context.pendingInjectedReport.size > 0) return true;
    for (const [taskId, toolCallId] of context.toolCallIdsByBackgroundTaskId) {
      if (context.persistentBackgroundTaskIds.has(taskId)) continue;
      // Commands are as often a dev server as a wait; only their wake follows up.
      if (context.backgroundCommands.has(taskId)) continue;
      const tool = context.tools.get(toolCallId);
      if (tool === undefined) continue;
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running") return true;
    }
    // finalizeTurn idles these subagents, so waiting on them would never settle.
    if (
      flavor.subagentsIdleOnTurnCompletion === true &&
      flavor.subagentsOutlivingPrompt === undefined
    )
      return false;
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
        return true;
      }
    }
    return false;
  };

  const idleReportedSubagents = Effect.fn("AcpAdapterV2.idleReportedSubagents")(function* (
    context: ActiveAcpTurn,
  ) {
    if (flavor.subagentsOutlivingPrompt === undefined) return;
    const nativeTaskId = (subagent: ActiveAcpSubagent) =>
      subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const running = [...context.subagents.values()].filter((subagent) =>
      acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
    );
    if (running.length === 0) return;
    const atWork = yield* flavor.subagentsOutlivingPrompt({
      sessionId: context.nativeThreadId,
      nativeTaskIds: running.map(nativeTaskId),
    });
    if (context.finalized) return;
    for (const subagent of running) {
      if (
        atWork.includes(nativeTaskId(subagent)) ||
        !acpSubagentStatusBlocksTurnSettlement(subagent.task.status)
      )
        continue;
      yield* emitSubagent(context, {
        nativeTaskId: nativeTaskId(subagent),
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: "idle",
        childSessionId: subagent.childSessionId,
        result: null,
      });
    }
  });

  const hasSurvivingBackgroundWork = (context: ActiveAcpTurn): boolean =>
    [...context.toolCallIdsByBackgroundTaskId.values()].some((toolCallId) => {
      const tool = context.tools.get(toolCallId);
      const status = tool === undefined ? undefined : toolStatus(tool.status);
      return status === "pending" || status === "running";
    }) ||
    [...context.subagents.values()].some((subagent) =>
      acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
    );

  const rearmDeferredFinalize =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn) {
      if (!deps.defersFinalizeForBackgroundWork) return;
      if (!context.promptSettled || context.finalized) return;
      if (hasDeferredBackgroundWork(context)) return;
      yield* deps.scheduleDeferredFinalize(context);
    });

  return {
    isMonitorEndNoticeText,
    hasDeferredBackgroundWork,
    idleReportedSubagents,
    hasSurvivingBackgroundWork,
    rearmDeferredFinalize,
  };
}

export function makeBackgroundHydration(deps: {
  readonly sessionScope: Scope.Scope;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
}) {
  const { sessionScope, midTurnUnreportedCompletedTaskIds, rearmDeferredFinalize } = deps;

  const markAwaitingBackgroundHydration =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (context.awaitingBackgroundHydration.has(taskId)) return;
      context.awaitingBackgroundHydration.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("60000 millis");
        if (context.finalized || !context.awaitingBackgroundHydration.has(taskId)) return;
        context.awaitingBackgroundHydration.delete(taskId);
        const toolCallId = context.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
        if (tool !== undefined) {
          const status = toolStatus(tool.status);
          if (status === "pending" || status === "running") {
            yield* deps.emitTool(context, { ...tool, status: "completed" });
          }
        }
        yield* rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    });

  const markPendingInjectedReport =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (!context.promptSettled) return;
      if (context.pendingInjectedReport.has(taskId)) return;
      context.pendingInjectedReport.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("25000 millis");
        if (context.finalized || !context.pendingInjectedReport.has(taskId)) return;
        context.pendingInjectedReport.delete(taskId);
        yield* rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
    });

  const clearMidTurnUnreportedTaskIds = (taskIds: ReadonlyArray<string>) =>
    Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
      let next: Set<string> | null = null;
      for (const taskId of taskIds) {
        if (!current.has(taskId)) continue;
        if (next === null) next = new Set(current);
        next.delete(taskId);
      }
      return next ?? current;
    });

  return {
    markAwaitingBackgroundHydration,
    markPendingInjectedReport,
    clearMidTurnUnreportedTaskIds,
  };
}

export function makePendingBackgroundWork(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly continuationRequests: AcpAdapterV2Options["continuationRequests"];
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  readonly agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  readonly agentRequests: Set<object>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly hasWorkingDescendant: (sessionId: string) => boolean;
}) {
  const {
    flavor,
    continuationRequests,
    activeTurn,
    agentRequests,
    activeSessionId,
    wakeBuffer,
    continuationRequested,
    carryoverSubagents,
    midTurnUnreportedCompletedTaskIds,
    runningBackgroundTaskIds,
    hasWorkingDescendant,
  } = deps;

  // A replacement agent can negotiate capabilities the initial agent did not have.
  const canReportBackgroundWork =
    continuationRequests !== undefined &&
    (flavor.followAgentWorkState === true || Boolean(flavor.enablePostSettleContinuation));
  const sessionHasPendingBackgroundWork = Effect.gen(function* () {
    if (!deps.postSettleContinuationEnabled && !deps.followsAgentWorkState) return false;
    const rootSessionId = yield* Ref.get(activeSessionId);
    if (deps.followsAgentWorkState && rootSessionId !== null && hasWorkingDescendant(rootSessionId))
      return true;
    if (
      deps.followsAgentWorkState &&
      (deps.agentWork?.state === "running" ||
        deps.agentWork?.state === "requires_action" ||
        agentRequests.size > 0)
    )
      return true;
    if ((yield* Ref.get(wakeBuffer)).length > 0) return true;
    if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
    if (yield* Ref.get(continuationRequested)) return true;
    if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
    const active = yield* Ref.get(activeTurn);
    if (
      active !== null &&
      [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
    ) {
      return true;
    }
    const carryover = yield* Ref.get(carryoverSubagents);
    if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
      return true;
    }
    return false;
  });

  return { canReportBackgroundWork, sessionHasPendingBackgroundWork };
}
