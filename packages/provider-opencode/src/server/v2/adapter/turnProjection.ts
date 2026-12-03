import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2PlanStep,
  type OrchestrationV2TurnItem,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { readableProviderErrorMessage } from "../../providerErrorMessage.ts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import {
  htmlRenderFromToolItem,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type OPENCODE_PROVIDER } from "../../adapter.ts";
import {
  openCodeCodeModeHtmlRenders,
  openCodeCodeModeSentMessages,
  openCodeCommandFailed,
  openCodeToolTurnItem,
  stripOpenCodeReturnedSentMessage,
} from "../../toolItems.ts";
import {
  type EventOf,
  type TurnOwner,
  type ActiveTurn,
  type ThreadState,
  type TurnTerminal,
  type PendingRequest,
} from "./sessionTypes.ts";
import {
  type NativeTodoList,
  isNativeTodoList,
  ref,
  stringField,
  isUsageLimit,
} from "./protocol.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";

export const makeTurnProjection = ({
  idAllocator,
  mcpSessions,
  driver,
  mcpServerNameFor,
  pending,
  emit,
  rootOf,
  emitProviderThread,
  syncRosterAncestors,
}: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly driver: typeof OPENCODE_PROVIDER;
  readonly mcpServerNameFor: (threadId: string) => Effect.Effect<string>;
  readonly pending: Map<RuntimeRequestId, PendingRequest>;
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly rootOf: ReturnType<typeof makeSessionRoster>["rootOf"];
  readonly emitProviderThread: ReturnType<typeof makeSessionRoster>["emitProviderThread"];
  readonly syncRosterAncestors: ReturnType<typeof makeSessionRoster>["syncRosterAncestors"];
}) => {
  const ordinalOf = (turn: ActiveTurn, nativeId: string) => {
    const known = turn.ordinals.get(nativeId);
    if (known !== undefined) return known;
    const next = turn.nextOrdinal++;
    turn.ordinals.set(nativeId, next);
    return next;
  };

  const itemBase = (
    state: ThreadState,
    turn: ActiveTurn,
    nativeId: string,
    status: OrchestrationV2TurnItem["status"],
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc | null,
    updatedAt: DateTime.Utc,
  ) => ({
    id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: nativeId }),
    threadId: turn.input.threadId,
    runId: turn.input.runId,
    nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
    providerThreadId: state.providerThread.id,
    providerTurnId: turn.providerTurn.id,
    nativeItemRef: ref(nativeId),
    parentItemId: null,
    ordinal: ordinalOf(turn, nativeId),
    status,
    title: null,
    startedAt,
    completedAt,
    updatedAt,
  });

  const emitNode = (
    state: ThreadState,
    turn: ActiveTurn,
    nativeId: string,
    kind: OrchestrationV2ExecutionNode["kind"],
    status: OrchestrationV2ExecutionNode["status"],
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc | null,
  ) =>
    emit({
      type: "node.updated",
      driver,
      node: {
        id: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind,
        status,
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(nativeId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });

  const emitText = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    data: {
      readonly assistantMessageID: string;
      readonly ordinal: number;
      readonly text?: string;
    },
    kind: "text" | "reasoning",
    update: (current: string) => string,
    completed = "text" in data,
    phase?: "final_answer",
  ) {
    const nativeId = `${data.assistantMessageID}:${kind}:${data.ordinal}`;
    const updatedAt = yield* DateTime.now;
    const entry = turn.texts.get(nativeId) ?? {
      block: data,
      kind,
      startedAt: updatedAt,
      text: "",
    };
    entry.text = update(entry.text);
    if (completed) turn.texts.delete(nativeId);
    else turn.texts.set(nativeId, entry);
    if (entry.text.length === 0) return;
    if (completed && kind === "text") {
      turn.answer = entry.text;
      turn.closingText = entry;
    }
    const status = completed ? "completed" : "running";
    const completedAt = completed ? updatedAt : null;
    const nodeKind = kind === "text" ? "assistant_message" : "reasoning";
    yield* emitNode(state, turn, nativeId, nodeKind, status, entry.startedAt, completedAt);
    const base = itemBase(state, turn, nativeId, status, entry.startedAt, completedAt, updatedAt);
    if (kind === "reasoning") {
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...base, type: "reasoning", text: entry.text, streaming: !completed },
      });
      return;
    }
    const messageId = idAllocator.derive.messageFromProviderItem({
      driver,
      nativeItemId: nativeId,
    });
    const message: OrchestrationV2ConversationMessage = {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      nodeId: base.nodeId,
      role: "assistant",
      text: entry.text,
      attachments: [],
      streaming: !completed,
      createdAt: entry.startedAt,
      updatedAt,
    };
    yield* emit({ type: "message.updated", driver, message });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        type: "assistant_message",
        messageId,
        text: entry.text,
        streaming: !completed,
        ...(phase === undefined ? {} : { phase }),
      },
    });
  });

  // Background reports delivered into a running turn never reach a wake, so show them here.
  const emitDeliveredReport = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    inboxId: string,
    report: BackgroundWorkReport,
  ) {
    // A report can land right after the answer; the reply to it must not fold the answer away.
    const answer = turn.closingText;
    if (answer !== undefined) {
      const nativeId = `${answer.block.assistantMessageID}:text:${answer.block.ordinal}`;
      turn.texts.set(nativeId, answer);
      yield* emitText(state, turn, answer.block, "text", (text) => text, true, "final_answer");
      turn.closingText = undefined;
    }
    const now = yield* DateTime.now;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...itemBase(state, turn, inboxId, "completed", now, now, now),
        nodeId: turn.input.rootNodeId,
        type: "notification",
        ...backgroundWorkNotification([report]),
      },
    });
  });

  // T3's own prompts are sent while their turn is active, so only other clients reach here.
  const emitExternalPrompt = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    inboxId: string,
    text: string,
  ) {
    const now = yield* DateTime.now;
    const base = {
      ...itemBase(state, turn, inboxId, "completed", now, now, now),
      nodeId: turn.input.rootNodeId,
    };
    // History derives the same ID from the message ID, so a later snapshot does not duplicate it.
    const messageId = idAllocator.derive.messageFromProviderItem({
      driver,
      nativeItemId: inboxId,
    });
    yield* emit({
      type: "message.updated",
      driver,
      message: {
        createdBy: "user",
        creationSource: "provider",
        id: messageId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: base.nodeId,
        role: "user",
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        createdBy: "user",
        creationSource: "provider",
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text,
        attachments: [],
      },
    });
  });

  // Todo updates share the provider event span.
  const emitTodo = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    todos: typeof NativeTodoList.Type.todos,
  ) {
    turn.todoPlanId ??= yield* idAllocator.allocate.plan({
      threadId: turn.input.threadId,
      ...(turn.input.runId === null ? {} : { runId: turn.input.runId }),
      driver,
    });
    const nativeId = `${state.sessionId}:todo:${turn.providerTurn.id}`;
    const now = yield* DateTime.now;
    const startedAt = turn.startedAt.get(nativeId) ?? now;
    turn.startedAt.set(nativeId, startedAt);
    const steps: Array<OrchestrationV2PlanStep> = todos.flatMap((todo, index) =>
      todo.status === "cancelled"
        ? []
        : [
            {
              id: `${nativeId}:${index + 1}`,
              text: todo.content.trim() || `Todo ${index + 1}`,
              status:
                todo.status === "completed"
                  ? "completed"
                  : todo.status === "in_progress"
                    ? "running"
                    : "pending",
            },
          ],
    );
    const base = itemBase(state, turn, nativeId, "completed", startedAt, now, now);
    yield* emitNode(state, turn, nativeId, "todo_list", "completed", startedAt, now);
    yield* emit({
      type: "plan.updated",
      driver,
      plan: {
        id: turn.todoPlanId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: base.nodeId,
        kind: "todo_list",
        status: steps.every((step) => step.status === "completed") ? "completed" : "active",
        steps,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        type: "todo_list",
        title: "Todo list",
        planId: turn.todoPlanId,
        steps,
      },
    });
  });

  const emitTool = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    id: string,
    status: "running" | "completed" | "failed" | "interrupted",
    result?: {
      readonly output: string | undefined;
      readonly nativeTaskId?: string;
      readonly metadata: unknown;
      readonly files?: ReadonlyArray<{ readonly uri: string; readonly mime: string }>;
    },
  ) {
    const tool = turn.tools.get(id);
    if (tool === undefined) return;
    if (tool.name === "todowrite") {
      if (status === "running") return;
      if (status === "completed" && isNativeTodoList(result?.metadata)) {
        const projected = yield* emitTodo(state, turn, result.metadata.todos).pipe(
          Effect.as(true),
          Effect.catchTags({
            IdAllocatorV2AllocationError: (error) =>
              Effect.logWarning("Could not allocate an OpenCode todo list.", error).pipe(
                Effect.as(false),
              ),
          }),
        );
        if (projected) return;
      }
    }
    if (tool.name === "experimental_image_generate" && status === "completed") {
      const jobID = stringField(result?.metadata, "jobID");
      const path = stringField(result?.metadata, "path");
      const model = stringField(result?.metadata, "model");
      if (jobID !== undefined && path !== undefined && model !== undefined) {
        // Tool success acknowledges launch, not the background image's outcome.
        if (
          state.imageJobs.get(jobID)?.status !== undefined &&
          state.imageJobs.get(jobID)?.status !== "running"
        )
          return;
        if (!state.imageJobs.has(jobID))
          state.imageJobs.set(jobID, {
            turn,
            toolId: id,
            tool,
            previewed: false,
            path,
            model,
            status: "running",
          });
        status = "running";
        yield* syncRosterAncestors(state);
      }
    }
    const updatedAt = yield* DateTime.now;
    const startedAt = turn.startedAt.get(id) ?? updatedAt;
    const completedAt = status === "running" ? null : updatedAt;
    const nativeId = `${turn.scope}${id}`;
    const settled =
      status === "completed" && openCodeCommandFailed(tool.name, result?.metadata)
        ? "failed"
        : status;
    yield* emitNode(state, turn, nativeId, "tool_call", settled, startedAt, completedAt);
    const mcpOwnerThreadId = rootOf(state).providerThread.appThreadId ?? turn.input.threadId;
    const mcpServerName =
      status === "running" ? undefined : yield* mcpServerNameFor(mcpOwnerThreadId);
    const nestedSentMessages: Array<{
      readonly index: number;
      readonly messageId: string;
      readonly sentMessage: string;
    }> = [];
    const seenSentMessages = new Set<string>();
    if (mcpServerName !== undefined) {
      for (const { index, input } of openCodeCodeModeSentMessages(
        result?.metadata,
        mcpServerName,
      )) {
        const messageId = `${nativeId}:${SEND_TO_USER_TOOL_NAME}:${index}`;
        const existing = turn.takenSentMessages.get(messageId);
        if (existing !== undefined) {
          if (existing !== null) {
            seenSentMessages.add(existing);
            nestedSentMessages.push({ index, messageId, sentMessage: existing });
          }
          continue;
        }
        const recovered = yield* mcpSessions.takeToolResult(
          mcpOwnerThreadId,
          SEND_TO_USER_TOOL_NAME,
          input,
        );
        const sentMessage = sentMessageFromToolItem({
          toolName: SEND_TO_USER_TOOL_NAME,
          output: recovered,
        });
        turn.takenSentMessages.set(messageId, sentMessage ?? null);
        if (sentMessage !== undefined) {
          seenSentMessages.add(sentMessage);
          nestedSentMessages.push({ index, messageId, sentMessage });
        }
      }
    }
    // Strip only a duplicate returned sentMessage so images and other fields stay on the wrapper
    // while nested send_to_user calls emit in their original call order.
    const turnItem = openCodeToolTurnItem(
      {
        ...itemBase(state, turn, nativeId, settled, startedAt, completedAt, updatedAt),
        ...(result?.nativeTaskId === undefined ? {} : { nativeItemRef: ref(result.nativeTaskId) }),
      },
      {
        name: tool.name,
        input: tool.input,
        output: stripOpenCodeReturnedSentMessage(tool.name, result?.output, seenSentMessages),
        files: result?.files,
        completedMetadata:
          status === "completed" || result?.nativeTaskId !== undefined
            ? result?.metadata
            : undefined,
      },
    );
    yield* emit({ type: "turn_item.updated", driver, turnItem });
    if (status === "running" || mcpServerName === undefined) return;
    // A script that returns the reference already renders through its own item.
    const returnedPage =
      turnItem.type === "dynamic_tool" ? htmlRenderFromToolItem(turnItem) : undefined;
    const pages = openCodeCodeModeHtmlRenders(result?.metadata, mcpServerName);
    const recoveredItems: Array<{
      readonly index: number;
      readonly id: string;
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly output: Record<string, unknown>;
    }> = nestedSentMessages.map(({ index, messageId, sentMessage }) => ({
      index,
      id: messageId,
      toolName: `t3-code.${SEND_TO_USER_TOOL_NAME}`,
      input: { message: sentMessage },
      output: { sentMessage },
    }));
    for (const { index, input } of pages) {
      const pageId = `${nativeId}:${HTML_RENDER_TOOL_NAME}:${index}`;
      if (turn.takenPages.has(pageId)) continue;
      turn.takenPages.add(pageId);
      const page = yield* mcpSessions.takeHtmlRender(mcpOwnerThreadId, input);
      if (page === undefined || page.attachmentId === returnedPage?.attachmentId) continue;
      recoveredItems.push({
        index,
        id: pageId,
        toolName: `t3-code.${HTML_RENDER_TOOL_NAME}`,
        input: { title: page.title, height: page.height },
        output: { htmlRender: page },
      });
    }
    recoveredItems.sort((left, right) => left.index - right.index);
    for (const item of recoveredItems) {
      yield* emitNode(state, turn, item.id, "tool_call", "completed", startedAt, updatedAt);
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(state, turn, item.id, "completed", startedAt, updatedAt, updatedAt),
          type: "dynamic_tool",
          toolName: item.toolName,
          input: item.input,
          output: item.output,
        },
      });
    }
  });

  const emitCompaction = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    status: "running" | "completed" | "failed" | "interrupted",
    summary?: string,
  ) {
    const compaction = turn.compaction;
    if (compaction === undefined) return;
    const updatedAt = yield* DateTime.now;
    const completedAt = status === "running" ? null : updatedAt;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...itemBase(
          state,
          turn,
          compaction.nativeId,
          status,
          compaction.startedAt,
          completedAt,
          updatedAt,
        ),
        nodeId: turn.input.rootNodeId,
        type: "compaction",
        driver,
        title:
          status === "running"
            ? "Compacting context"
            : status === "completed"
              ? "Context compacted"
              : status === "failed"
                ? "Compaction failed"
                : "Compaction interrupted",
        ...(summary === undefined || summary.length === 0 ? {} : { summary }),
      },
    });
    // The pre-compaction step would otherwise settle the turn as its newest usage.
    if (status === "completed") turn.lastStep = undefined;
    if (status === "completed" && state.providerThread.contextUsage !== null) {
      state.providerThread = {
        ...state.providerThread,
        contextUsage: null,
        updatedAt,
      };
      yield* emitProviderThread(state);
    }
    if (status !== "running") turn.compaction = undefined;
  });

  const emitRetry = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    status: "running" | TurnTerminal["status"],
    failure?: OrchestrationV2ProviderFailure,
  ) {
    const retry = turn.retry;
    if (retry === undefined) return;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: makeProviderRetryTurnItem({
        driver,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: turn.input.rootNodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        itemOrdinal: ordinalOf(turn, `terminal-failure:${turn.providerTurn.id}`),
        failure: failure ?? retry.failure,
        retry: retry.retry,
        status,
        startedAt: retry.startedAt,
        updatedAt: yield* DateTime.now,
      }),
    });
  });

  const updateRetry = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    { attempt, error }: Pick<EventOf<"session.retry.scheduled">["data"], "attempt" | "error">,
    delayMs: number,
  ) {
    turn.retry = {
      retry: {
        // OpenCode counts the first request as attempt 1, so its first retry is attempt 2.
        attempt: Math.max(1, attempt - 1),
        maxAttempts: null,
        retryDelayMs: Math.max(0, Math.trunc(delayMs)),
      },
      failure: makeProviderFailure({
        message: readableProviderErrorMessage(error.message, error.status, error.response?.body),
        code: error.type,
        class: isUsageLimit(error) ? "usage_limit" : "provider_error",
        retryable: true,
      }),
      startedAt: turn.retry?.startedAt ?? (yield* DateTime.now),
    };
    yield* emitRetry(state, turn, "running");
  });

  // A background child's question outlives its parent's turn; keep the ingestor from dismissing it.
  const retainedRequestsOf = (turn: ActiveTurn) => {
    const ids = [...pending.values()].flatMap((entry) =>
      entry.turn === turn ? [entry.request.id] : [],
    );
    return ids.length === 0 ? {} : { retainedRuntimeRequestIds: ids };
  };

  const emitProviderTurn = (turn: ActiveTurn, providerTurn: OrchestrationV2ProviderTurn) =>
    emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn,
      ...(providerTurn.completedAt === null ? {} : retainedRequestsOf(turn)),
    });

  const makeTurn = (
    owner: TurnOwner,
    providerTurn: OrchestrationV2ProviderTurn,
    options: { readonly scope: string; readonly awaitingStart: boolean },
  ): ActiveTurn => ({
    input: owner,
    providerTurn,
    texts: new Map(),
    answer: undefined,
    closingText: undefined,
    tools: new Map(),
    startedAt: new Map(),
    ordinals: new Map(),
    nextOrdinal: providerTurn.ordinal * 100 + 1,
    usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
    startedSteps: 0,
    missedEvents: false,
    steps: 0,
    models: new Set(),
    lastStep: undefined,
    before: undefined,
    compaction: undefined,
    compactions: 0,
    todoPlanId: undefined,
    retry: undefined,
    interrupted: false,
    unsent: false,
    steers: new Set(),
    settledInbox: new Set(),
    takenPages: new Set(),
    takenSentMessages: new Map(),
    heldEnd: undefined,
    awaitingStart: options.awaitingStart,
    scope: options.scope,
    usedSubagents: false,
  });

  return {
    ordinalOf,
    emitText,
    emitDeliveredReport,
    emitExternalPrompt,
    emitTool,
    emitCompaction,
    emitRetry,
    updateRetry,
    retainedRequestsOf,
    emitProviderTurn,
    makeTurn,
  };
};
