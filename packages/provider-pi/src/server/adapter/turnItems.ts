import { readToolOutputImage } from "@t3tools/shared/toolOutput";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import * as Predicate from "effect/Predicate";
import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Subagent,
  type ProviderInstanceId,
  type MessageId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.ts";
import { PI_PROVIDER, providerRef } from "./protocol.ts";
import {
  type ActivePiTurn,
  type PiStreamItemState,
  type PiCompactionState,
  type PiCompactionStatus,
  type PiProviderRetryState,
  type PiSessionState,
} from "./state.ts";

const STREAM_FLUSH_MS = 50;

const PI_SUBAGENT_ASYNC_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
const decodePiJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : "";
  }
  return content
    .map((block) => {
      if (recordField(block, "type") === "text") return recordString(block, "text") ?? "";
      return "";
    })
    .join("");
}

const MAX_STRUCTURED_TOOL_OUTPUT_BYTES = 64 * 1024;

function isBoundedStructuredToolValue(value: unknown): boolean {
  let bytes = MAX_STRUCTURED_TOOL_OUTPUT_BYTES;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 32 || --nodes < 0 || bytes < 0) return false;
    if (Array.isArray(entry)) {
      bytes -= 2 + entry.length;
      return entry.every((item) => visit(item, depth + 1));
    }
    if (Predicate.isObject(entry)) {
      bytes -= 2;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (key.length > bytes) return false;
        bytes -= Buffer.byteLength(JSON.stringify(key), "utf8") + 2;
        if (!visit(entry[key], depth + 1)) return false;
      }
      return bytes >= 0;
    }
    if (typeof entry === "string" && entry.length > bytes) return false;
    bytes -= Buffer.byteLength(JSON.stringify(entry) ?? "null", "utf8");
    return bytes >= 0;
  };
  return visit(value, 0);
}

function piToolOutput(result: unknown, toolName: string): unknown {
  const rawContent = recordField(result, "content");
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  let structured = recordField(result, "structuredContent");
  const details = recordField(result, "details");
  const isMcpResult =
    toolName.startsWith("mcp__") &&
    recordString(details, "server") !== undefined &&
    recordString(details, "tool") !== undefined &&
    Array.isArray(recordField(structured, "content"));
  if (isMcpResult) {
    structured = recordField(structured, "structuredContent");
  }
  if (typeof structured === "string" && structured === contentText(content)) {
    structured = undefined;
  }
  // Native read mirrors image/note in structured output; drop only that mirror, retaining extension metadata.
  if (toolName === "read" && Predicate.isObject(structured)) {
    const image = readToolOutputImage(structured);
    const note =
      recordString(
        content.find((block) => recordField(block, "type") === "text"),
        "text",
      ) ?? "";
    if (
      image !== null &&
      Object.keys(structured).every((key) => ["type", "data", "mimeType", "note"].includes(key)) &&
      recordString(structured, "note") === note &&
      content.some((block) => {
        const match = readToolOutputImage(block);
        return match !== null && match.mimeType === image.mimeType && match.data === image.data;
      })
    ) {
      structured = undefined;
    }
  }
  if (structured !== undefined && !isBoundedStructuredToolValue(structured)) {
    return {
      content: [
        ...content,
        {
          type: "text",
          text: "Structured output omitted because it exceeds the stored result limit.",
        },
      ],
    };
  }
  if (
    !isMcpResult &&
    structured === undefined &&
    content.every((block) => recordField(block, "type") === "text")
  ) {
    const text = contentText(content);
    return text.length > 0 ? text : undefined;
  }
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
  };
}

function compactionTitle(status: PiCompactionStatus): string {
  switch (status) {
    case "running":
      return "Compacting context...";
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "cancelled":
      return "Context compaction stopped";
  }
}

function piAsyncSubagentStatus(
  state: string | undefined,
): OrchestrationV2Subagent["status"] | undefined {
  switch (state) {
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "paused":
      return "waiting";
    case "complete":
    case "partial":
      return "completed";
    case "failed":
    case "rejected":
      return "failed";
    case "stopped":
      return "interrupted";
    default:
      return undefined;
  }
}

function piSubagentOutput(result: unknown): string {
  const stopReason = recordString(result, "stopReason");
  const failed =
    (recordNumber(result, "exitCode") ?? 0) !== 0 ||
    stopReason === "error" ||
    stopReason === "aborted";
  if (failed) {
    const failure = recordString(result, "errorMessage") || recordString(result, "stderr");
    if (failure !== undefined && failure.length > 0) return failure;
  }
  const messages = recordField(result, "messages");
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (recordString(message, "role") !== "assistant") continue;
    const text = contentText(recordField(message, "content"));
    if (text.length > 0) return text;
  }
  return "";
}

function piExtensionDisplayName(extensionPath: string | undefined): string {
  if (extensionPath === undefined) return "Pi extension";
  const segments = extensionPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileName = segments.at(-1)?.replace(/\.[^.]+$/, "") ?? "";
  // Pi loads a directory extension from its index file; the folder names it.
  const name = fileName === "index" ? (segments.at(-2) ?? fileName) : fileName;
  return name.length === 0 ? "Pi extension" : name;
}

interface TurnItemDependencies {
  readonly session: Pick<PiSessionState, "threadState">;
  readonly scope: Scope.Scope;
  readonly instanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
}

export function makeTurnItems({
  session,
  scope,
  instanceId,
  idAllocator,
  emit,
}: TurnItemDependencies) {
  // Async pi-subagents runs launched in this session, by async id, until they settle.
  const piAsyncRuns = new Map<
    string,
    {
      readonly turn: ActivePiTurn;
      readonly toolCallId: string;
      readonly emitted: Map<string, string>;
    }
  >();
  // The launch snapshot arrives before the tool result that names its run.
  let latestAsyncSnapshotRuns: ReadonlyArray<unknown> = [];

  const outOfTurnExtensionErrors: Array<PiRpcRecord> = [];

  const emitSteerStatus = (
    turn: ActivePiTurn,
    messageId: MessageId,
    status: "pending" | "completed" | "cancelled",
  ) =>
    emit({
      type: "steer.updated",
      driver: PI_PROVIDER,
      threadId: turn.turnInput.threadId,
      runId: turn.turnInput.runId,
      messageId,
      status,
    });

  const itemOrdinal = (turn: ActivePiTurn, nativeItemId: string): number => {
    const existing = turn.itemOrdinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = turn.nextItemOrdinal++;
    turn.itemOrdinals.set(nativeItemId, ordinal);
    return ordinal;
  };

  const baseItemFields = (
    turn: ActivePiTurn,
    nativeItemId: string,
    startedAt: DateTime.Utc,
    updatedAt: DateTime.Utc,
    parentNativeItemId?: string,
  ) => ({
    id: idAllocator.derive.turnItemFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId,
    }),
    threadId: turn.turnInput.threadId,
    runId: turn.turnInput.runId,
    nodeId: idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId,
    }),
    providerThreadId: turn.turnInput.providerThread.id,
    providerTurnId: turn.providerTurn.id,
    nativeItemRef: providerRef(nativeItemId),
    parentItemId:
      parentNativeItemId === undefined
        ? null
        : idAllocator.derive.turnItemFromProviderItem({
            driver: PI_PROVIDER,
            nativeItemId: parentNativeItemId,
          }),
    ordinal: itemOrdinal(turn, nativeItemId),
    startedAt,
    updatedAt,
  });

  const emitItemNode = (
    turn: ActivePiTurn,
    nativeItemId: string,
    kind: OrchestrationV2ExecutionNode["kind"],
    status: OrchestrationV2ExecutionNode["status"],
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc | null,
    parentNativeItemId?: string,
  ) =>
    emit({
      type: "node.updated",
      driver: PI_PROVIDER,
      node: {
        id: idAllocator.derive.nodeFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        parentNodeId:
          parentNativeItemId === undefined
            ? turn.turnInput.rootNodeId
            : idAllocator.derive.nodeFromProviderItem({
                driver: PI_PROVIDER,
                nativeItemId: parentNativeItemId,
              }),
        rootNodeId: turn.turnInput.rootNodeId,
        kind,
        status,
        countsForRun: false,
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });

  const emitProviderRetry = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    providerRetry: PiProviderRetryState,
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
    updatedAt: DateTime.Utc,
  ) {
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: makeProviderRetryTurnItem({
        driver: PI_PROVIDER,
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: turn.turnInput.rootNodeId,
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        itemOrdinal: providerRetry.itemOrdinal,
        failure: providerRetry.failure,
        retry: providerRetry.retry,
        status,
        startedAt: providerRetry.startedAt,
        updatedAt,
      }),
    });
  });

  const compactionNativeItemId = (turn: ActivePiTurn): string =>
    `compaction:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;

  const emitCompaction = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    compaction: PiCompactionState,
    status: PiCompactionStatus,
    details: {
      readonly summary?: string;
      readonly beforeTokenCount?: number;
      readonly afterTokenCount?: number;
    } = {},
  ) {
    const emittedAt = yield* DateTime.now;
    const completedAt = status === "running" ? null : emittedAt;
    yield* emitItemNode(
      turn,
      compaction.nativeItemId,
      "system",
      status,
      compaction.startedAt,
      completedAt,
    );
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
        status,
        title: compactionTitle(status),
        completedAt,
        type: "compaction",
        driver: PI_PROVIDER,
        ...details,
      },
    });
  });

  const emitStreamItem =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (turn: ActivePiTurn, item: PiStreamItemState, streaming: boolean) {
      item.published = true;
      const emittedAt = yield* DateTime.now;
      const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
      yield* emitItemNode(
        turn,
        item.nativeItemId,
        item.kind,
        streaming ? "running" : "completed",
        item.startedAt,
        streaming ? null : emittedAt,
      );
      if (item.kind === "assistant_message") {
        const messageId = idAllocator.derive.messageFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId: item.nativeItemId,
        });
        yield* emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...base,
            status: streaming ? "running" : "completed",
            title: null,
            completedAt: streaming ? null : emittedAt,
            type: "assistant_message",
            messageId,
            text: item.text,
            streaming,
          },
        });
        yield* emit({
          type: "message.updated",
          driver: PI_PROVIDER,
          message: {
            id: messageId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: idAllocator.derive.nodeFromProviderItem({
              driver: PI_PROVIDER,
              nativeItemId: item.nativeItemId,
            }),
            role: "assistant",
            text: item.text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: item.startedAt,
            updatedAt: emittedAt,
          },
        });
        return;
      }
      yield* emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...base,
          status: streaming ? "running" : "completed",
          title: null,
          completedAt: streaming ? null : emittedAt,
          type: "reasoning",
          text: item.text,
          streaming,
        },
      });
    });

  const scheduleStreamFlush =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (turn: ActivePiTurn, item: PiStreamItemState) {
      if (item.flushScheduled || item.completed) return;
      item.flushScheduled = true;
      yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            item.flushScheduled = false;
            // Gemini sends an empty text part on tool-use steps; publishing it would leave an empty message.
            return item.completed || item.text.length === 0
              ? Effect.void
              : emitStreamItem(turn, item, true);
          }),
        ),
        Effect.forkIn(scope),
      );
    });

  const streamItemId = (turn: ActivePiTurn, contentIndex: number) =>
    `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}`;

  const streamItemFor = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    kind: PiStreamItemState["kind"],
    contentIndex: number,
  ) {
    const nativeItemId = streamItemId(turn, contentIndex);
    const existing = turn.streamItems.get(nativeItemId);
    if (existing !== undefined) return existing;
    const startedAt = yield* DateTime.now;
    const item: PiStreamItemState = {
      nativeItemId,
      kind,
      text: "",
      completed: false,
      flushScheduled: false,
      published: false,
      startedAt,
    };
    turn.streamItems.set(nativeItemId, item);
    itemOrdinal(turn, nativeItemId);
    return item;
  });

  const completeStreamItem = (turn: ActivePiTurn, item: PiStreamItemState, text?: string) =>
    Effect.suspend(() => {
      if (item.completed) return Effect.void;
      item.completed = true;
      if (text !== undefined && text.length > 0) item.text = text;
      // A block that was shown and then started again empty still replaces what it showed.
      return item.text.length === 0 && !item.published
        ? Effect.void
        : emitStreamItem(turn, item, false);
    });

  const completeOpenStreamItems = (turn: ActivePiTurn) =>
    Effect.forEach(
      Array.from(turn.streamItems.values()).filter((item) => !item.completed),
      (item) => completeStreamItem(turn, item),
      { discard: true },
    );

  // Pi resends the whole output tail on every update; stored snapshots grow quadratically.
  const emitCommandOutputDelta = (turn: ActivePiTurn, toolCallId: string, result: unknown) =>
    Effect.suspend(() => {
      const text = contentText(recordField(result, "content"));
      const tail = Buffer.from(text, "utf8");
      const totalBytes =
        recordNumber(recordField(recordField(result, "details"), "truncation"), "totalBytes") ??
        tail.length;
      const previousBytes = turn.commandOutputBytes.get(toolCallId) ?? 0;
      turn.commandOutputBytes.set(toolCallId, totalBytes);
      if (totalBytes <= previousBytes) return Effect.void;
      let start = Math.max(0, tail.length - (totalBytes - previousBytes));
      while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
      const chunk = tail.subarray(start).toString("utf8");
      if (chunk.length === 0) return Effect.void;
      return emit({
        type: "command_output.delta",
        driver: PI_PROVIDER,
        threadId: turn.turnInput.threadId,
        itemId: idAllocator.derive.turnItemFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId: toolCallId,
        }),
        chunk,
      });
    });

  const emitToolItem = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    event: PiRpcRecord,
    phase: "start" | "update" | "end",
  ) {
    const toolCallId = recordString(event, "toolCallId");
    const toolName = recordString(event, "toolName") ?? "tool";
    // Pi tags every phase of a call made through ctx.executeTool, such as from a codemode script.
    const parentToolCallId = recordString(event, "parentToolCallId");
    if (toolCallId === undefined) return;
    if (phase === "update" && (toolName === "bash" || toolName === "powershell")) {
      yield* emitCommandOutputDelta(turn, toolCallId, event["partialResult"]);
      return;
    }
    if (phase === "start") {
      turn.toolArgs.set(toolCallId, event["args"]);
    }
    const args = event["args"] ?? turn.toolArgs.get(toolCallId);
    const emittedAt = yield* DateTime.now;
    const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
    turn.toolStartedAt.set(toolCallId, startedAt);
    const completed = phase === "end";
    const isError = event["isError"] === true;
    const resultRecord = completed ? event["result"] : event["partialResult"];
    const outputText = contentText(recordField(resultRecord, "content"));
    const status = completed
      ? isError
        ? turn.interrupted
          ? "interrupted"
          : "failed"
        : "completed"
      : "running";
    const base = baseItemFields(turn, toolCallId, startedAt, emittedAt, parentToolCallId);
    yield* emitItemNode(
      turn,
      toolCallId,
      "tool_call",
      status,
      startedAt,
      completed ? emittedAt : null,
      parentToolCallId,
    );
    const shared = {
      ...base,
      status,
      completedAt: completed ? emittedAt : null,
    } as const;
    if (toolName === "bash" || toolName === "powershell") {
      const exitCode =
        recordNumber(recordField(resultRecord, "structuredContent"), "exit_code") ??
        recordNumber(recordField(resultRecord, "details"), "exitCode");
      yield* emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...shared,
          title: toolName,
          type: "command_execution",
          input: recordString(args, "command") ?? "",
          ...(outputText.length > 0 ? { output: outputText } : {}),
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      });
      return;
    }
    if (toolName === "edit" || toolName === "write") {
      const fileName = recordString(args, "path") ?? recordString(args, "file_path");
      if (fileName !== undefined) {
        const diffStr =
          recordString(recordField(resultRecord, "details"), "patch") ??
          (isError && outputText.trim().length > 0 ? outputText : undefined);
        const newStr = toolName === "write" ? recordString(args, "content") : undefined;
        yield* emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...shared,
            title: toolName,
            type: "file_change",
            fileName,
            ...(diffStr === undefined ? {} : { diffStr }),
            ...(newStr === undefined ? {} : { newStr }),
          },
        });
        return;
      }
    }
    const output = piToolOutput(resultRecord, toolName);
    // Pi strips @ only at the start of the raw argument, before preview trimming.
    const readPath =
      toolName === "read"
        ? (recordString(args, "path") ?? recordString(args, "file_path"))?.replace(/^@/, "").trim()
        : undefined;
    const viewedImagePath =
      readPath &&
      readPath.length <= 4096 &&
      !/[\r\n]/.test(readPath) &&
      isWorkspaceImagePreviewPath(readPath)
        ? readPath
        : undefined;
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...shared,
        title: toolName,
        type: "dynamic_tool",
        ...mcpToolPresentation({ toolName }),
        toolName,
        input: args ?? {},
        ...(output === undefined ? {} : { output }),
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
      },
    });
    if (toolName === "subagent") {
      yield* emitSubagentTasks(turn, toolCallId, resultRecord, completed);
    }
  });

  const emitSubagentTasks = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    toolCallId: string,
    resultRecord: unknown,
    completed: boolean,
  ) {
    const details = recordField(resultRecord, "details");
    const results = recordField(details, "results");
    if (!Array.isArray(results)) return;
    let emitted = false;
    for (const [index, result] of results.entries()) {
      const agent = recordString(result, "agent");
      const task = recordString(result, "task");
      if (agent === undefined || task === undefined) continue;
      emitted = true;
      const finished = completed || recordField(result, "finished") === true;
      const stopReason = recordString(result, "stopReason");
      const interrupted = finished && stopReason === "aborted";
      const failed =
        finished &&
        !interrupted &&
        ((recordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
      const outputText = piSubagentOutput(result);
      yield* emitSubagent(turn, toolCallId, `${recordNumber(result, "step") ?? index}`, {
        agent,
        task,
        model: recordString(result, "model") ?? null,
        status: interrupted
          ? "interrupted"
          : failed
            ? "failed"
            : finished
              ? "completed"
              : "running",
        progress: !finished && outputText.length > 0 ? outputText.slice(0, 200) : undefined,
        result: finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null,
      });
    }
    // Async launches return no results; their members arrive in the subagent-async widget.
    const asyncId = recordString(details, "asyncId");
    if (!emitted && asyncId !== undefined && !piAsyncRuns.has(asyncId)) {
      const tracked = { turn, toolCallId, emitted: new Map<string, string>() };
      piAsyncRuns.set(asyncId, tracked);
      // Keeps the run ingesting after the coordinator's turn ends, until the run settles.
      yield* emit({
        type: "background_work.updated",
        driver: PI_PROVIDER,
        providerTurnId: turn.providerTurn.id,
        pending: true,
      });
      const run = latestAsyncSnapshotRuns.find((run) => recordString(run, "id") === asyncId);
      if (run !== undefined) yield* updateAsyncRun(asyncId, tracked, run);
    }
  });

  const emitSubagent = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    toolCallId: string,
    taskKey: string,
    task: {
      readonly agent: string;
      readonly task: string;
      readonly model: string | null;
      readonly status: OrchestrationV2Subagent["status"];
      readonly progress?: string | undefined;
      readonly result: string | null;
    },
  ) {
    const emittedAt = yield* DateTime.now;
    const parentNodeId = idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId: toolCallId,
    });
    const nativeTaskId = `${toolCallId}:subagent:${taskKey}`;
    const subagentId = idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId: nativeTaskId,
    });
    const startedAt = turn.toolStartedAt.get(nativeTaskId) ?? emittedAt;
    turn.toolStartedAt.set(nativeTaskId, startedAt);
    const finished =
      task.status !== "running" && task.status !== "pending" && task.status !== "waiting";
    const progress = task.progress === undefined ? {} : { progress: task.progress };
    yield* emit({
      type: "subagent.updated",
      driver: PI_PROVIDER,
      subagent: {
        id: subagentId,
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: PI_PROVIDER,
        providerInstanceId: instanceId,
        providerThreadId: turn.turnInput.providerThread.id,
        childThreadId: null,
        nativeTaskRef: providerRef(nativeTaskId),
        prompt: task.task,
        title: task.agent,
        model: task.model,
        status: task.status,
        ...progress,
        result: task.result,
        startedAt,
        completedAt: finished ? emittedAt : null,
        updatedAt: emittedAt,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, nativeTaskId, startedAt, emittedAt),
        status: task.status,
        title: task.agent,
        completedAt: finished ? emittedAt : null,
        type: "subagent",
        subagentId,
        origin: "provider_native",
        driver: PI_PROVIDER,
        providerInstanceId: instanceId,
        childThreadId: null,
        prompt: task.task,
        ...progress,
        result: task.result,
      },
    });
  });

  const updateAsyncRun = Effect.fnUntraced(function* (
    runId: string,
    tracked: {
      readonly turn: ActivePiTurn;
      readonly toolCallId: string;
      readonly emitted: Map<string, string>;
    },
    run: unknown,
  ) {
    const children = recordField(run, "children");
    let childrenSettled = true;
    for (const child of Array.isArray(children) ? children : []) {
      const id = recordString(child, "id");
      const agent = recordString(child, "agent");
      const status = piAsyncSubagentStatus(recordString(child, "state"));
      if (recordString(child, "kind") !== "step" || id === undefined) continue;
      if (agent === undefined || status === undefined) continue;
      if (status === "running" || status === "pending") childrenSettled = false;
      const model = recordString(child, "model") ?? null;
      const key = `${status}:${model}`;
      if (tracked.emitted.get(id) === key) continue;
      tracked.emitted.set(id, key);
      yield* emitSubagent(tracked.turn, tracked.toolCallId, id, {
        agent,
        task: "",
        model,
        status,
        result: null,
      });
    }
    const runStatus = piAsyncSubagentStatus(recordString(run, "state"));
    if (runStatus === undefined || runStatus === "running" || runStatus === "pending") return;
    // pi-subagents can settle the run one snapshot before its last step.
    if (!childrenSettled) return;
    piAsyncRuns.delete(runId);
    const providerTurnId = tracked.turn.providerTurn.id;
    for (const other of piAsyncRuns.values()) {
      if (other.turn.providerTurn.id === providerTurnId) return;
    }
    yield* emit({
      type: "background_work.updated",
      driver: PI_PROVIDER,
      providerTurnId,
      pending: false,
    });
  });

  const updateAsyncSubagents = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const lines = recordField(event, "widgetLines");
    if (!Array.isArray(lines)) return;
    for (const line of lines) {
      if (typeof line !== "string" || !line.startsWith(PI_SUBAGENT_ASYNC_PREFIX)) continue;
      const snapshot = Option.getOrUndefined(
        decodePiJson(line.slice(PI_SUBAGENT_ASYNC_PREFIX.length)),
      );
      const runs = recordField(snapshot, "runs");
      if (!Array.isArray(runs)) continue;
      latestAsyncSnapshotRuns = runs;
      for (const run of runs) {
        const runId = recordString(run, "id");
        const tracked = runId === undefined ? undefined : piAsyncRuns.get(runId);
        if (runId === undefined || tracked === undefined) continue;
        yield* updateAsyncRun(runId, tracked, run);
      }
    }
  });

  const emitSystemNotice = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    nativeItemId: string,
    message: string,
    level?: "info" | "warning" | "error",
  ) {
    const emittedAt = yield* DateTime.now;
    yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
        status: "completed",
        completedAt: emittedAt,
        title: message,
        type: "system_notice",
        message,
        ...(level === undefined ? {} : { level }),
      },
    });
  });

  const emitExtensionError = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    if (turn === null) {
      outOfTurnExtensionErrors.push(event);
      return;
    }
    const emittedAt = yield* DateTime.now;
    const nativeItemId = `extension-error:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
    const extensionName = piExtensionDisplayName(recordString(event, "extensionPath"));
    const extensionEvent = recordString(event, "event");
    const detail = recordString(event, "error")?.trim();
    const message = [
      `${extensionName} failed${extensionEvent === undefined ? "" : ` during ${extensionEvent}`}.`,
      detail === undefined || detail.length === 0 ? undefined : detail.slice(0, 2_000),
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    const failure = makeProviderFailure({
      message,
      class: "provider_error",
      retryable: false,
    });
    yield* emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
        status: "failed",
        title: extensionName,
        completedAt: emittedAt,
        type: "error",
        failure,
      },
    });
  });

  return {
    baseItemFields,
    itemOrdinal,
    emitSteerStatus,
    completeOpenStreamItems,
    emitCompaction,
    emitProviderRetry,
    emitSystemNotice,
    piAsyncRuns,
    outOfTurnExtensionErrors,
    updateAsyncSubagents,
    emitExtensionError,
    emitToolItem,
    scheduleStreamFlush,
    streamItemId,
    streamItemFor,
    completeStreamItem,
    compactionNativeItemId,
  };
}
