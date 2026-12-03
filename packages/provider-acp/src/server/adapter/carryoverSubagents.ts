import { type OrchestrationV2Subagent, type ProviderDriverKind } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import { parseSessionUpdateEvent, type AcpToolCallState } from "../runtimeModel.ts";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import {
  acpSubagentStatusIsTerminal,
  acpSubagentStatusBlocksTurnSettlement,
} from "./subagentSupport.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2SubagentUpdate } from "./types.ts";

export function makeCarryoverSubagents(deps: {
  readonly driver: ProviderDriverKind;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly recordWakeReport: (key: string, report: BackgroundWorkReport) => Effect.Effect<void>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly flushSubagentAssistant: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly terminalizeSubagentTools: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly drainSubagentTranscript: (
    subagent: ActiveAcpSubagent,
    finalize: boolean,
  ) => Effect.Effect<boolean>;
  readonly stopSubagentTranscriptFollower: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly startSubagentTrailingTranscriptDrain: (
    subagent: ActiveAcpSubagent,
    status:
      | "idle"
      | "pending"
      | "failed"
      | "running"
      | "waiting"
      | "completed"
      | "interrupted"
      | "cancelled",
  ) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
}) {
  const {
    driver,
    activeTurn,
    activeSessionId,
    recordWakeReport,
    carryoverSubagents,
    emitProviderEvent,
    flushSubagentAssistant,
    terminalizeSubagentTools,
    drainSubagentTranscript,
    stopSubagentTranscriptFollower,
    startSubagentTrailingTranscriptDrain,
    emitSubagent,
    rearmDeferredFinalize,
  } = deps;

  const mutateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    const now = yield* DateTime.now;
    const result =
      resultOverride !== undefined && resultOverride !== null && resultOverride.length > 0
        ? resultOverride
        : (subagent.task.result ?? (subagent.assistantText || null));
    const completedAt = acpSubagentStatusIsTerminal(status) ? now : null;
    subagent.task = {
      ...subagent.task,
      status,
      result,
      completedAt,
      updatedAt: now,
    };
  });

  const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    if (acpSubagentStatusIsTerminal(status)) {
      yield* stopSubagentTranscriptFollower(subagent);
      yield* drainSubagentTranscript(subagent, true);
      yield* startSubagentTrailingTranscriptDrain(subagent, status);
    }
    yield* flushSubagentAssistant(subagent);
    yield* mutateCarryoverSubagentStatus(subagent, status, resultOverride);
    const now = subagent.task.updatedAt;
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id;
    const nativeItemRef = {
      driver,
      nativeId: nativeTaskId,
      strength: "strong" as const,
    };
    const parentProviderThreadId = subagent.parentProviderThreadId;
    const result = subagent.task.result;
    const completedAt = subagent.task.completedAt;
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: subagent.task.id,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
      },
    });
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: subagent.childRootNodeId,
        threadId: subagent.childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: subagent.childRootNodeId,
        kind: "root_turn",
        status,
        countsForRun: false,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
      },
    });
    yield* emitProviderEvent({
      type: "subagent.updated",
      driver,
      subagent: subagent.task,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: subagent.turnItemId,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        nodeId: subagent.task.id,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: subagent.turnItemOrdinal,
        status,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver,
        providerInstanceId: subagent.task.providerInstanceId,
        childThreadId: subagent.childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(status)) {
      subagent.terminalStatusProjected = true;
    }
  });

  const updateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    nativeIdOrChildSessionId: string,
    status: OrchestrationV2Subagent["status"],
    result?: string | null,
    options?: { readonly project?: boolean },
  ) {
    const carryover = yield* Ref.get(carryoverSubagents);
    if (carryover === null) return false;
    const match = carryover.subagents.find((subagent) => {
      const nativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
      return (
        nativeId === nativeIdOrChildSessionId ||
        subagent.childSessionId === nativeIdOrChildSessionId
      );
    });
    if (match === undefined) return false;
    const shouldProject = options?.project !== false;
    if (match.task.status === status) {
      if (!shouldProject || match.terminalStatusProjected) {
        return true;
      }
      yield* projectCarryoverSubagentStatus(match, status, result);
      return true;
    }
    if (match.task.status !== "running" && match.task.status !== "pending") {
      return false;
    }
    if (!shouldProject) {
      yield* mutateCarryoverSubagentStatus(match, status, result);
    } else {
      yield* projectCarryoverSubagentStatus(match, status, result);
    }
    return true;
  });

  const finishSubagentFromNotice = Effect.fnUntraced(function* (notice: {
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) {
    const context = yield* Ref.get(activeTurn);
    const subagent =
      context === null ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
    const known =
      subagent ??
      (yield* Ref.get(carryoverSubagents))?.subagents.find(
        (candidate) =>
          candidate.childSessionId === notice.childSessionId ||
          candidate.task.nativeTaskRef?.nativeId === notice.childSessionId,
      );
    if (known !== undefined && acpSubagentStatusBlocksTurnSettlement(known.task.status)) {
      yield* recordWakeReport(notice.childSessionId, {
        kind: "subagent",
        label: known.task.title ?? known.task.prompt,
        outcome: notice.status,
        childThreadId: known.childThreadId,
      });
    }
    if (context !== null && subagent !== undefined && !context.finalized) {
      if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return;
      yield* emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: notice.status,
        childSessionId: notice.childSessionId,
        result: notice.result,
        suppressNormalTool: true,
      });
      yield* rearmDeferredFinalize(context);
      return;
    }
    const carryover = yield* Ref.get(carryoverSubagents);
    yield* updateCarryoverSubagentStatus(notice.childSessionId, notice.status, notice.result, {
      project:
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
        carryover.projectsLateTerminals,
    });
  });

  const projectDeferredCarryoverTerminals = Effect.fnUntraced(function* (
    subagents: ReadonlyArray<ActiveAcpSubagent>,
  ) {
    for (const subagent of subagents) {
      if (
        subagent.task.status === "running" ||
        subagent.task.status === "pending" ||
        subagent.terminalStatusProjected
      ) {
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, subagent.task.status, subagent.task.result);
    }
  });

  const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
    carryover: AcpCarryoverSubagents | null,
  ) {
    if (carryover === null) return;
    for (const subagent of carryover.subagents) {
      yield* terminalizeSubagentTools(subagent);
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (!subagent.terminalStatusProjected) {
          yield* projectCarryoverSubagentStatus(
            subagent,
            subagent.task.status,
            subagent.task.result,
          );
        }
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, "interrupted");
    }
  });

  return {
    mutateCarryoverSubagentStatus,
    updateCarryoverSubagentStatus,
    finishSubagentFromNotice,
    projectDeferredCarryoverTerminals,
    terminalizeCarryoverSubagents,
  };
}

export function makeFinalizedSubagentProjection(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly extractSubagentUpdate: (
    tool: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
  readonly mutateCarryoverSubagentStatus: (
    subagent: ActiveAcpSubagent,
    status:
      | "idle"
      | "pending"
      | "failed"
      | "running"
      | "waiting"
      | "completed"
      | "interrupted"
      | "cancelled",
    resultOverride?: string | null | undefined,
  ) => Effect.Effect<void>;
}) {
  const { flavor, extractSubagentUpdate, emitSubagent, mutateCarryoverSubagentStatus } = deps;

  const applyFinalizedActiveTurnSubagentTerminal = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (flavor.extractSubagentUpdate === undefined) return false;

    const applyTerminal = Effect.fnUntraced(function* (
      subagent: ActiveAcpSubagent,
      update: AcpAdapterV2SubagentUpdate,
    ) {
      if (!acpSubagentStatusIsTerminal(update.status)) return false;
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (subagent.terminalStatusProjected || context.finalizedStatus !== "completed") {
          return true;
        }
      }
      if (context.finalizedStatus === "completed") {
        yield* emitSubagent(context, update);
      } else {
        yield* mutateCarryoverSubagentStatus(subagent, update.status, update.result);
      }
      return true;
    });

    const sessionUpdate = notification.update;
    if (
      sessionUpdate.sessionUpdate === "tool_call" ||
      sessionUpdate.sessionUpdate === "tool_call_update"
    ) {
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const subagentUpdate = extractSubagentUpdate(toolCall);
        if (subagentUpdate === undefined || !acpSubagentStatusIsTerminal(subagentUpdate.status)) {
          continue;
        }
        const subagent =
          context.subagents.get(subagentUpdate.nativeTaskId) ??
          (subagentUpdate.childSessionId === null
            ? undefined
            : context.subagentsBySessionId.get(subagentUpdate.childSessionId)) ??
          context.subagentsBySessionId.get(notification.sessionId);
        if (subagent === undefined) continue;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        if (
          subagentUpdate.nativeTaskId !== nativeTaskId &&
          (subagentUpdate.childSessionId === null ||
            (subagentUpdate.childSessionId !== subagent.childSessionId &&
              subagentUpdate.childSessionId !== notification.sessionId))
        ) {
          continue;
        }
        if (yield* applyTerminal(subagent, subagentUpdate)) return true;
      }
    }

    if (
      sessionUpdate.sessionUpdate === "user_message_chunk" &&
      sessionUpdate.content.type === "text" &&
      flavor.extractSubagentEndNotice !== undefined
    ) {
      const notice = flavor.extractSubagentEndNotice(sessionUpdate.content.text);
      const subagent =
        notice === undefined ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
      if (notice !== undefined && subagent !== undefined) {
        return yield* applyTerminal(subagent, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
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

    return false;
  });

  return applyFinalizedActiveTurnSubagentTerminal;
}
