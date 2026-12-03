import {
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ThreadTokenUsageSnapshot,
  type NodeId,
  type TurnItemId,
} from "@t3tools/contracts";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  htmlRenderFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  extractMcpToolCallIdentity,
  mergeToolCallState,
  type AcpToolCallState,
} from "../runtimeModel.ts";
import { unknownRecord } from "../clientPolicy.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type ActiveAcpTurn } from "./sessionState.ts";
import {
  withinRecoveredImageBudget,
  acpMcpToolCallOutput,
  textFromUnknown,
  commandExitCode,
  structuredFileChanges,
  acpToolCallDiffPatch,
  pathFromToolCall,
  toolStatus,
  type ProjectedToolStatus,
  stoppedToolStatus,
  nodeStatus,
  completedAtForStatus,
  buildAcpStandardToolTurnItem,
  shouldPersistToolUpdate,
} from "./toolProjection.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2SubagentUpdate } from "./types.ts";

export const toolOutputText = (toolCall: AcpToolCallState): string => {
  if (typeof toolCall.data.rawOutput === "string") {
    return toolCall.data.rawOutput;
  }
  if (typeof (toolCall.data.rawOutput as { text?: unknown } | undefined)?.text === "string") {
    return String((toolCall.data.rawOutput as { text: string }).text);
  }
  return textFromUnknown(toolCall.data.rawOutput) ?? "";
};

export const setToolOutputText = (toolCall: AcpToolCallState, text: string): AcpToolCallState => ({
  ...toolCall,
  data: {
    ...toolCall.data,
    rawOutput: {
      type: "Text",
      text,
    },
  },
});

export const appendToolOutputText = (
  toolCall: AcpToolCallState,
  appendOutput: string,
): AcpToolCallState => {
  if (appendOutput.length === 0) return toolCall;
  return setToolOutputText(toolCall, `${toolOutputText(toolCall)}${appendOutput}`);
};

export function makeTurnToolProjection(deps: {
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
  readonly embeddedTerminalCommands: (
    sessionId: string,
    toolCallId: string,
  ) => ReadonlyArray<string>;
  readonly followsAgentWorkState: boolean;
  readonly extractSubagentUpdate: (
    tool: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly detachedBackgroundCommandTurn: (
    taskId: string,
  ) => Effect.Effect<ActiveAcpTurn | undefined>;
  readonly setBackgroundTaskRunning: (taskId: string, running: boolean) => Effect.Effect<void>;
  readonly applyBackgroundTaskMutationRunning: (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) => Effect.Effect<void>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly closeTextStreamsForNewTool: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) => Effect.Effect<void>;
  readonly syncNativeChildren: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly toolOutputText: (toolCall: AcpToolCallState) => string;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly appendToolOutputText: (
    toolCall: AcpToolCallState,
    appendOutput: string,
  ) => AcpToolCallState;
  readonly isMonitorEndNoticeText: (text: string) => boolean;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
}) {
  const {
    mcpSessions,
    flavor,
    driver,
    providerNodeId,
    providerTurnItemId,
    embeddedTerminalCommands,
    extractSubagentUpdate,
    contextUsageBySessionId,
    markSessionCompacted,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    detachedBackgroundCommandTurn,
    setBackgroundTaskRunning,
    applyBackgroundTaskMutationRunning,
    emitProviderEvent,
    resolveItemOrdinal,
    closeTextStreamsForNewTool,
    emitSubagent,
    syncNativeChildren,
    toolOutputText,
    setToolOutputText,
    appendToolOutputText,
    isMonitorEndNoticeText,
    rearmDeferredFinalize,
  } = deps;

  const emitTool = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ): Effect.fn.Return<void> {
    const previous = context.tools.get(incoming.toolCallId);
    const merged = mergeToolCallState(previous, incoming);
    const normalized = flavor.normalizeToolCall?.(merged) ?? merged;
    const backgroundTaskId = flavor.extractBackgroundTaskId?.(normalized);
    const backgroundCommandTaskId =
      flavor.isBackgroundCommandTool?.(normalized) === true
        ? backgroundTaskId
        : previous?.backgroundCommandTaskId;
    if (
      backgroundCommandTaskId !== undefined &&
      !context.backgroundCommands.has(backgroundCommandTaskId)
    ) {
      context.backgroundCommands.set(backgroundCommandTaskId, null);
    }
    const completion =
      context.promptSettled && backgroundCommandTaskId !== undefined
        ? (context.backgroundCommands.get(backgroundCommandTaskId) ?? undefined)
        : undefined;
    // Preserve hydrated output; only a replayed start ACK needs its output restored.
    const toolCall =
      completion === undefined
        ? normalized
        : {
            ...(backgroundTaskId === undefined || completion.output === undefined
              ? normalized
              : setToolOutputText(normalized, completion.output)),
            status: completion.status,
          };
    context.tools.set(
      toolCall.toolCallId,
      backgroundCommandTaskId === undefined ? toolCall : { ...toolCall, backgroundCommandTaskId },
    );
    // A failure racing Stop needs the provider's cancellation signal before relabeling it.
    const previousStatus = previous === undefined ? undefined : toolStatus(previous.status);
    if (
      context.interrupted &&
      toolCall.status === "failed" &&
      flavor.isCancelledToolCall?.(rawPayload) === true &&
      (previousStatus === undefined ||
        previousStatus === "pending" ||
        previousStatus === "running" ||
        previousStatus === "waiting")
    ) {
      context.stoppedToolCallIds.add(toolCall.toolCallId);
    }
    const stoppedStatus =
      projectedStatus ??
      (toolCall.status === "failed" && context.stoppedToolCallIds.has(toolCall.toolCallId)
        ? "interrupted"
        : undefined);
    if (
      deps.followsAgentWorkState &&
      projectedStatus === undefined &&
      flavor.isProvisionalSubagentTool?.(toolCall)
    ) {
      yield* rearmDeferredFinalize(context);
      return;
    }
    if (backgroundTaskId !== undefined) {
      context.toolCallIdsByBackgroundTaskId.set(backgroundTaskId, toolCall.toolCallId);
      if (flavor.isPersistentBackgroundTool?.(toolCall) === true) {
        context.persistentBackgroundTaskIds.add(backgroundTaskId);
      }
      const backgroundStatus = projectedStatus ?? toolStatus(toolCall.status);
      yield* setBackgroundTaskRunning(
        backgroundTaskId,
        backgroundStatus === "pending" || backgroundStatus === "running",
      );
      if (
        !context.promptSettled &&
        backgroundStatus !== "pending" &&
        backgroundStatus !== "running"
      ) {
        yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundTaskId),
        );
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundTaskId)) return current;
          const next = new Set(current);
          next.delete(backgroundTaskId);
          return next;
        });
      }
    }

    const backgroundCompletions =
      projectedStatus === undefined
        ? (flavor.extractBackgroundTaskCompletion?.(toolCall) ?? [])
        : [];
    let hydratedRegisteredMonitor = false;
    for (const backgroundCompletion of backgroundCompletions) {
      yield* applyBackgroundTaskMutationRunning(backgroundCompletion);
      if (backgroundCompletion.status !== "running") {
        yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundCompletion.taskId),
        );
        yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundCompletion.taskId)) return current;
          const next = new Set(current);
          next.delete(backgroundCompletion.taskId);
          return next;
        });
      }
      if (backgroundCompletion.status !== "running") {
        context.awaitingBackgroundHydration.delete(backgroundCompletion.taskId);
      }
      const owner = context.toolCallIdsByBackgroundTaskId.has(backgroundCompletion.taskId)
        ? context
        : ((yield* detachedBackgroundCommandTurn(backgroundCompletion.taskId)) ?? context);
      const targetToolCallId = owner.toolCallIdsByBackgroundTaskId.get(backgroundCompletion.taskId);
      if (targetToolCallId !== undefined) {
        hydratedRegisteredMonitor = true;
      }
      const target = targetToolCallId !== undefined ? owner.tools.get(targetToolCallId) : undefined;
      if (target !== undefined && target.toolCallId !== toolCall.toolCallId) {
        const nextStatus =
          backgroundCompletion.status === "running"
            ? ("inProgress" as const)
            : backgroundCompletion.status === "failed"
              ? ("failed" as const)
              : ("completed" as const);
        const hydrated =
          backgroundCompletion.appendOutput.length > 0
            ? isMonitorEndNoticeText(toolOutputText(target)) ||
              toolOutputText(target).trim().length === 0
              ? setToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
              : appendToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
            : { ...target, status: nextStatus };
        // BackgroundTaskStarted normalization can reopen this row, so keep the
        // completion for settlement when no task_completed recorded one.
        if (
          backgroundCompletion.status !== "running" &&
          owner.backgroundCommands.get(backgroundCompletion.taskId) === null
        ) {
          owner.backgroundCommands.set(backgroundCompletion.taskId, {
            status: backgroundCompletion.status,
            output: toolOutputText(hydrated),
          });
        }
        yield* emitTool(owner, hydrated);
      }
    }

    // Monitor TaskOutput resembles subagent hydration; do not invent a subagent.
    const subagentUpdate = hydratedRegisteredMonitor ? undefined : extractSubagentUpdate(toolCall);
    if (subagentUpdate !== undefined) {
      const existingSubagent =
        context.subagents.get(subagentUpdate.nativeTaskId) ??
        (subagentUpdate.childSessionId !== null
          ? context.subagentsBySessionId.get(subagentUpdate.childSessionId)
          : undefined);
      if (
        existingSubagent === undefined &&
        !(subagentUpdate.prompt === "" && subagentUpdate.title === null) &&
        subagentUpdate.suppressNormalTool !== false
      ) {
        yield* closeTextStreamsForNewTool(context);
      }
      yield* emitSubagent(
        context,
        stoppedStatus === "interrupted" && subagentUpdate.status === "failed"
          ? { ...subagentUpdate, status: "interrupted" }
          : subagentUpdate,
      );
      if (deps.followsAgentWorkState) yield* syncNativeChildren(context);
      if (subagentUpdate.suppressNormalTool !== false) {
        yield* rearmDeferredFinalize(context);
        return;
      }
    }
    if (
      stoppedStatus === undefined &&
      !shouldPersistToolUpdate(context, toolCall.toolCallId, previous, toolCall, merged.status)
    ) {
      yield* rearmDeferredFinalize(context);
      return;
    }
    const status =
      stoppedStatus ??
      (flavor.isCancelledToolCall === undefined
        ? stoppedToolStatus(context, toolCall)
        : undefined) ??
      toolStatus(toolCall.status);
    const now = yield* DateTime.now;
    const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
    if (!context.itemOrdinals.has(nativeItemId)) {
      yield* closeTextStreamsForNewTool(context);
    }
    const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
    const nodeId = providerNodeId(nativeItemId);
    const turnItemId = providerTurnItemId(nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: toolCall.toolCallId,
      strength: "strong" as const,
    };
    const startedAt = context.toolStartedAt.get(toolCall.toolCallId) ?? now;
    context.toolStartedAt.set(toolCall.toolCallId, startedAt);
    const completedAt = completedAtForStatus(status, now);
    const title = toolCall.title ?? null;
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        rootNodeId: context.input.rootNodeId,
        kind: "tool_call",
        status: nodeStatus(status),
        countsForRun: true,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });

    const base = {
      id: turnItemId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status,
      title,
      startedAt,
      completedAt,
      updatedAt: now,
    } as const;
    const rawInput = toolCall.data.rawInput;
    const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
    const changes = structuredFileChanges(toolCall);
    const path = changes[0]?.path ?? pathFromToolCall(toolCall);
    const diffText = acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
    const rawInputRecord = unknownRecord(rawInput);
    const inputVariant =
      typeof rawInputRecord?.variant === "string"
        ? rawInputRecord.variant.trim().toLowerCase()
        : "";
    const rawOutputRecord = unknownRecord(rawOutput);
    const outputCommand =
      typeof rawOutputRecord?.command === "string" && rawOutputRecord.command.trim().length > 0
        ? rawOutputRecord.command.trim()
        : undefined;
    const monitorCommand =
      (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
        ? rawInputRecord.command.trim()
        : undefined) ?? outputCommand;
    const outputIsBashResult =
      typeof rawOutputRecord?.type === "string" &&
      rawOutputRecord.type.trim().toLowerCase() === "bash" &&
      commandExitCode(rawOutput) !== undefined;
    const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
    const mcpIdentity = extractMcpToolCallIdentity(toolCall, {
      embeddedTerminalCommands: embeddedTerminalCommands(
        context.nativeThreadId,
        toolCall.toolCallId,
      ),
    });
    let turnItem: OrchestrationV2TurnItem;
    if (toolCall.toolCallId.startsWith("acp-compaction:")) {
      const summary =
        (status === "failed" ? textFromUnknown(toolCall.data.compactionError) : undefined) ||
        textFromUnknown(rawOutput);
      turnItem = {
        ...base,
        type: "compaction",
        driver,
        ...(summary === undefined ? {} : { summary }),
        ...(context.contextUsage?.usedTokens === undefined
          ? {}
          : { beforeTokenCount: context.contextUsage.usedTokens }),
      };
      if (status === "completed") {
        context.contextUsage = null;
        yield* Ref.update(contextUsageBySessionId, (current) => {
          const updated = new Map(current);
          updated.delete(context.nativeThreadId);
          return updated;
        });
        // A completion projected at turn end must not swallow the agent's later real one.
        yield* markSessionCompacted(
          context.nativeThreadId,
          projectedStatus === undefined
            ? toolCall.toolCallId.slice("acp-compaction:".length)
            : undefined,
        );
      }
    } else if (mcpIdentity !== undefined) {
      const toolName = `${mcpIdentity.server}.${mcpIdentity.tool}`;
      const input =
        mcpIdentity.input ?? unknownRecord(rawInputRecord?.arguments) ?? rawInputRecord ?? {};
      let output = rawOutput === undefined ? undefined : acpMcpToolCallOutput(rawOutput);
      const resolvedT3Tool = resolveT3McpToolId(toolName);
      const isHtmlRender = resolvedT3Tool === HTML_RENDER_TOOL_NAME;
      const isError =
        compactDynamicToolOutput(output)?.isError === true ||
        compactDynamicToolOutput(rawOutputRecord?.result)?.isError === true;
      const callInputKey =
        resolvedT3Tool !== null && !isHtmlRender
          ? `${toolCall.toolCallId}\0${resolvedT3Tool}\0${McpProviderSessions.hashToolInput(input)}`
          : undefined;
      if (
        status === "completed" &&
        resolvedT3Tool !== null &&
        callInputKey !== undefined &&
        isError
      ) {
        // Unwrapping `{ result: { isError: true, content/structuredContent } }` drops the
        // error flag (and diagnostic content when structuredContent is also present);
        // preserve the diagnostic error envelope and remember it across summary replays.
        const rawResult = unknownRecord(rawOutputRecord?.result);
        if (compactDynamicToolOutput(output)?.isError !== true) {
          output =
            rawResult !== undefined && compactDynamicToolOutput(rawResult)?.isError === true
              ? rawResult
              : output === undefined
                ? { isError: true }
                : Array.isArray(output)
                  ? { isError: true, content: output }
                  : typeof output === "object" && output !== null
                    ? { ...(output as Record<string, unknown>), isError: true }
                    : { isError: true, content: [{ type: "text", text: String(output) }] };
        }
        context.blockedInputRecoveryKeys.add(callInputKey);
        context.claimedToolResults.set(callInputKey, output);
      }
      if (resolvedT3Tool !== null && (status === "failed" || (status === "completed" && isError))) {
        // A failed call may have completed on T3's MCP server before the provider lost its result.
        if (isHtmlRender) {
          if (previous?.status !== "failed" && previous?.status !== "completed") {
            yield* mcpSessions.takeHtmlRender(
              context.input.threadId,
              input,
              htmlRenderFromToolItem({ toolName, output }),
            );
          }
        } else if (callInputKey !== undefined) {
          const reportedError = compactT3McpToolOutput(resolvedT3Tool, output);
          context.blockedInputRecoveryKeys.add(callInputKey);
          // Only drain when the failed call reported an explicit output to match;
          // a bare failure without output must not consume a sibling's cached record.
          if (!context.drainedToolResultKeys.has(callInputKey) && reportedError !== undefined) {
            const drained = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              reportedError,
            );
            if (drained !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
            }
          }
        }
      }
      if (status === "completed" && isHtmlRender && !isError) {
        const reportedPage = htmlRenderFromToolItem({ toolName, output });
        // Antigravity replaces MCP results with summaries, including on repeated completions.
        const previousPage = htmlRenderFromToolItem({
          toolName,
          output: acpMcpToolCallOutput(previous?.data.rawOutput ?? previous?.data.content),
        });
        const page = reportedPage
          ? yield* mcpSessions.takeHtmlRender(context.input.threadId, input, reportedPage)
          : (previousPage ?? (yield* mcpSessions.takeHtmlRender(context.input.threadId, input)));
        if (reportedPage === undefined && page !== undefined) {
          output = { htmlRender: page };
          context.tools.set(toolCall.toolCallId, {
            ...toolCall,
            data: { ...toolCall.data, rawOutput: output },
          });
        }
      }
      if (
        status === "completed" &&
        resolvedT3Tool !== null &&
        callInputKey !== undefined &&
        !isError
      ) {
        const reportedOutput = compactT3McpToolOutput(resolvedT3Tool, output);
        // ACP runtimes may omit or summarize MCP results, including across repeated or
        // interleaved in_progress updates. Claims are keyed by (callId, tool, inputHash).
        const claimedOutput = context.claimedToolResults.get(callInputKey);
        if (reportedOutput !== undefined) {
          context.claimedToolResults.set(callInputKey, reportedOutput);
          if (!context.drainedToolResultKeys.has(callInputKey)) {
            const drained = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              reportedOutput,
            );
            if (drained !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
            }
          }
        } else {
          let recoveredOutput = claimedOutput;
          if (
            recoveredOutput === undefined &&
            projectedStatus === undefined &&
            !context.blockedInputRecoveryKeys.has(callInputKey) &&
            !context.attemptedInputRecoveryKeys.has(callInputKey)
          ) {
            context.attemptedInputRecoveryKeys.add(callInputKey);
            recoveredOutput = yield* mcpSessions.takeToolResult(
              context.input.threadId,
              resolvedT3Tool,
              input,
              undefined,
            );
            if (recoveredOutput !== undefined) {
              context.drainedToolResultKeys.add(callInputKey);
              recoveredOutput = withinRecoveredImageBudget(context, recoveredOutput);
            }
          }
          if (recoveredOutput !== undefined) {
            context.claimedToolResults.set(callInputKey, recoveredOutput);
            output = recoveredOutput;
          }
        }
      }
      turnItem = {
        ...base,
        title: null,
        ...mcpToolPresentation({
          serverName: mcpIdentity.server,
          toolName: mcpIdentity.tool,
          source: unknownRecord((unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta)
            ?.source,
        }),
        type: "dynamic_tool",
        toolName,
        input,
        ...(output === undefined ? {} : { output }),
      };
      yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
      yield* rearmDeferredFinalize(context);
      return;
    } else {
      turnItem = buildAcpStandardToolTurnItem({
        base,
        toolCall,
        status,
        title,
        rawInput,
        rawInputRecord,
        rawOutput,
        changes,
        path,
        diffText,
        monitorCommand,
        projectAsCommandExecution,
        inputVariant,
      });
    }
    yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
    yield* rearmDeferredFinalize(context);
  });

  return emitTool;
}
