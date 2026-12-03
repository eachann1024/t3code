import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
  type OrchestrationV2WebSearchResult,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import {
  mcpToolResultOutput,
  omitToolOutputImageData,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import * as DateTime from "effect/DateTime";
import {
  formatReadToolLabel,
  formatSearchToolLabel,
  searchToolLabelParts,
} from "@t3tools/shared/toolActivity";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { toolCallVisibleOutputChanged, type AcpToolCallState } from "../runtimeModel.ts";
import { unknownRecord } from "../clientPolicy.ts";
import { type AcpAdapterV2Flavor } from "./types.ts";
import { type ActiveAcpTurn } from "./sessionState.ts";

export function appendToolContentText(content: unknown, text: string): unknown[] {
  const next: unknown[] = Array.isArray(content) ? [...content] : [];
  const last = unknownRecord(next.at(-1));
  const lastContent = unknownRecord(last?.content);
  if (
    last?.type === "content" &&
    lastContent?.type === "text" &&
    typeof lastContent.text === "string"
  ) {
    next[next.length - 1] = {
      ...last,
      content: { ...lastContent, text: `${lastContent.text}${text}` },
    };
  } else {
    next.push({ type: "content", content: { type: "text", text } });
  }
  return next;
}

// Claims live until the turn ends; past this, recovered screenshots keep their details only.
const MAX_RECOVERED_IMAGE_CHARS_PER_TURN = 32 * 1024 * 1024;

export function withinRecoveredImageBudget(
  context: Pick<ActiveAcpTurn, "recoveredImageChars">,
  output: unknown,
): unknown {
  const chars = toolOutputImages(output).reduce(
    (total, image) => total + (image.data?.length ?? 0),
    0,
  );
  if (chars === 0) return output;
  if (context.recoveredImageChars + chars > MAX_RECOVERED_IMAGE_CHARS_PER_TURN) {
    return omitToolOutputImageData(output);
  }
  context.recoveredImageChars += chars;
  return output;
}

export function acpMcpToolCallOutput(rawOutput: unknown): unknown {
  const record = unknownRecord(rawOutput);
  if (record === undefined) return rawOutput;
  if (!("result" in record) && !("error" in record)) return rawOutput;
  const result = unknownRecord(record.result);
  const resultOutput = result === undefined ? undefined : mcpToolResultOutput(result);
  const errorMessage = unknownRecord(record.error)?.message;
  if (typeof errorMessage !== "string") {
    return resultOutput ?? rawOutput;
  }
  return resultOutput === undefined
    ? { error: errorMessage }
    : { error: errorMessage, result: resultOutput };
}

export function nonEmptyText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function decodeByteText(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((entry) => typeof entry === "number" && Number.isInteger(entry))) {
    return undefined;
  }
  try {
    const text = new TextDecoder().decode(Uint8Array.from(value as number[]));
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export function textFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  const fromBytes = decodeByteText(value);
  if (fromBytes !== undefined) {
    return fromBytes;
  }
  if (Array.isArray(value)) {
    const parts = value.flatMap((entry) => {
      const text = textFromUnknown(entry);
      return text === undefined || text.length === 0 ? [] : [text];
    });
    return parts.length === 0 ? undefined : parts.join("\n");
  }
  const record = unknownRecord(value);
  if (record === undefined) {
    return undefined;
  }
  for (const key of [
    "output_for_prompt",
    "stdout",
    "stderr",
    "output",
    "combinedOutput",
    "combined_output",
    "content",
    "text",
    "message",
  ]) {
    const direct = record[key];
    if (typeof direct === "string" && direct.length > 0) {
      return direct;
    }
    const decoded = decodeByteText(direct);
    if (decoded !== undefined) {
      return decoded;
    }
    const text = textFromUnknown(direct);
    if (text !== undefined && text.length > 0) {
      return text;
    }
  }
  const result = unknownRecord(record.Result) ?? unknownRecord(record.result);
  if (result !== undefined) {
    return textFromUnknown(result);
  }
  return undefined;
}

export function commandExitCode(value: unknown): number | undefined {
  const record = unknownRecord(value);
  for (const key of ["exitCode", "exit_code", "code"]) {
    const candidate = record?.[key];
    if (typeof candidate === "number" && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Mid-stream Grok Bash re-reports carry exit_code 0 while still in progress;
 * interrupted tools must not retain that stale success code.
 */
function acpProjectedCommandExitCode(
  status: "pending" | "running" | "waiting" | "completed" | "failed" | "interrupted",
  rawOutput: unknown,
): number | undefined {
  if (status !== "completed" && status !== "failed") {
    return undefined;
  }
  return commandExitCode(rawOutput);
}

export function structuredFileChanges(toolCall: AcpToolCallState) {
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    if (diff?.type !== "diff" || !Array.isArray(diff.changes)) return [];
    return diff.changes.flatMap((candidate) => {
      const change = unknownRecord(candidate);
      const operation = typeof change?.operation === "string" ? change.operation.trim() : "";
      const path = typeof change?.path === "string" ? change.path.trim() : "";
      if (operation.length === 0 || path.length === 0) return [];
      const oldPath = typeof change?.oldPath === "string" ? change.oldPath.trim() : "";
      const fileType = typeof change?.fileType === "string" ? change.fileType.trim() : "";
      const mimeType = typeof change?.mimeType === "string" ? change.mimeType.trim() : "";
      return [
        {
          operation,
          path,
          ...(oldPath.length === 0 ? {} : { oldPath }),
          ...(fileType.length === 0 ? {} : { fileType }),
          ...(mimeType.length === 0 ? {} : { mimeType }),
        },
      ];
    });
  });
}

// Bound diff search to protect the event loop; empty-sided diffs need no search.
const ACP_V1_DIFF_MAX_EDITS = 1_000;

/**
 * A `snippet` patch has no known location. Keep its recorded text, so no view numbers it
 * from line 1.
 */
export function acpToolCallSnippetEdit(content: unknown) {
  if (!Array.isArray(content)) return undefined;
  const diffs = content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
  const diff = diffs.length === 1 ? diffs[0] : undefined;
  if (diff === undefined || unknownRecord(diff.patch)?.format !== "snippet") return undefined;
  return typeof diff.oldText === "string" && typeof diff.newText === "string"
    ? { oldStr: diff.oldText, newStr: diff.newText }
    : undefined;
}

/**
 * No preview when a flavor marked a diff `omitted` (too large) or `snippet` (line unknown);
 * the checkpoint diff shows it.
 */
function acpToolCallDiffUnpreviewable(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((entry) => {
      const format = unknownRecord(unknownRecord(entry)?.patch)?.format;
      return format === "omitted" || format === "snippet";
    })
  );
}

export function acpToolCallDiffPatch(content: unknown): string | undefined {
  if (!Array.isArray(content) || acpToolCallDiffUnpreviewable(content)) {
    return undefined;
  }
  const diffs = content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
  const patches = diffs.flatMap((diff): ReadonlyArray<{ text: string; path?: string }> => {
    const patch = unknownRecord(diff.patch);
    if (typeof patch?.text === "string") {
      const change =
        Array.isArray(diff.changes) && diff.changes.length === 1
          ? unknownRecord(diff.changes[0])
          : undefined;
      if (
        patch.format === "git_patch" &&
        patch.text.trimStart().startsWith("@@ ") &&
        typeof change?.path === "string"
      ) {
        const oldPath = typeof change.oldPath === "string" ? change.oldPath : change.path;
        const before = change.operation === "add" ? "/dev/null" : JSON.stringify(`a/${oldPath}`);
        const after =
          change.operation === "delete" ? "/dev/null" : JSON.stringify(`b/${change.path}`);
        return [
          {
            text: `diff --git ${JSON.stringify(`a/${oldPath}`)} ${JSON.stringify(`b/${change.path}`)}\n--- ${before}\n+++ ${after}\n${patch.text.trimStart()}`,
          },
        ];
      }
      return [{ text: patch.text }];
    }
    if (typeof diff.path !== "string" || typeof diff.newText !== "string") return [];
    const oldText = typeof diff.oldText === "string" ? diff.oldText : undefined;
    const structured = structuredPatch(
      oldText === undefined ? "/dev/null" : diff.path,
      diff.path,
      oldText ?? "",
      diff.newText,
      undefined,
      undefined,
      {
        context: 3,
        maxEditLength: oldText && diff.newText ? ACP_V1_DIFF_MAX_EDITS : Number.POSITIVE_INFINITY,
      },
    );
    return structured === undefined || structured.hunks.length === 0
      ? []
      : [{ text: formatPatch(structured, FILE_HEADERS_ONLY), path: diff.path }];
  });
  // Diff parsers split at Git headers once one exists, so every section then needs its own.
  const hasGitHeader = patches.some(({ text }) => /^diff --git /m.test(text));
  return patches.length === 0
    ? undefined
    : patches
        .map(({ text, path }) =>
          hasGitHeader && path !== undefined
            ? `diff --git ${JSON.stringify(`a/${path}`)} ${JSON.stringify(`b/${path}`)}\n${text}`
            : text,
        )
        .join("\n");
}

function resolvedPathInfo(
  toolCall: AcpToolCallState,
): { readonly path: string; readonly fromQuery: boolean } | undefined {
  const locations = toolCall.data.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      const path = unknownRecord(location)?.path;
      if (typeof path === "string" && path.trim().length > 0) {
        return { path: path.trim(), fromQuery: false };
      }
    }
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  for (const key of ["path", "filePath", "file_path", "url"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate.trim(), fromQuery: false };
    }
  }
  for (const key of ["query", "pattern"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate.trim(), fromQuery: true };
    }
  }
  return undefined;
}

export function pathFromToolCall(toolCall: AcpToolCallState): string | undefined {
  return resolvedPathInfo(toolCall)?.path;
}

function acpBackendWebSearch(
  rawInput: Record<string, unknown> | undefined,
  rawOutput: unknown,
  title?: string | null,
):
  | { readonly query: string | undefined; readonly results: OrchestrationV2WebSearchResult[] }
  | undefined {
  const variant = typeof rawInput?.variant === "string" ? rawInput.variant.toLowerCase() : "";
  const rawOutputRecord = unknownRecord(rawOutput);
  const action = unknownRecord(rawOutputRecord?.action);
  const isWebSearchTitle =
    /^\s*(?:web search|search the web|(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$)/iu.test(
      title ?? "",
    );
  const isWebSearchVariant = [
    "xsearch",
    "websearch",
    "web_search",
    "search_web",
    "web-search",
  ].includes(variant);
  if (!isWebSearchVariant && action?.type !== "search" && !isWebSearchTitle) {
    return undefined;
  }
  let args: Record<string, unknown> | undefined;
  if (typeof rawOutputRecord?.input === "string") {
    try {
      args = unknownRecord(JSON.parse(rawOutputRecord.input));
    } catch {
      args = undefined;
    }
  }
  const argsText = Object.entries(args ?? {})
    .filter(([, value]) => typeof value === "string" || typeof value === "number")
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  const query = [
    action?.query,
    args?.query,
    rawInput?.query,
    rawInput?.search_query,
    rawInput?.q,
    argsText,
  ]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim();
  const urls = new Set<string>();
  for (const source of Array.isArray(action?.sources) ? action.sources : []) {
    const url = unknownRecord(source)?.url;
    if (typeof url === "string" && url.trim().length > 0) urls.add(url.trim());
  }
  if (urls.size === 0) {
    for (const match of textFromUnknown(rawOutput)?.matchAll(/https?:\/\/[^\s<>"]+/gu) ?? []) {
      urls.add(trimCitationUrl(match[0]));
    }
  }
  return { query, results: [...urls].map((url) => ({ url })) };
}

// Prose citations end in punctuation or a closing bracket that is not part of the URL.
function trimCitationUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const trimmed = url.replace(/[.,;:]+$/u, "");
    const close = trimmed.at(-1);
    const open = close === ")" ? "(" : close === "]" ? "[" : undefined;
    if (open && close && trimmed.split(open).length < trimmed.split(close).length) {
      url = trimmed.slice(0, -1);
    } else if (trimmed === url) {
      return url;
    } else {
      url = trimmed;
    }
  }
}

export function toolStatus(
  status: AcpToolCallState["status"],
): "pending" | "running" | "waiting" | "completed" | "failed" {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
      return "pending";
    case "requiresAction":
      return "waiting";
    default:
      return "running";
  }
}

export type ProjectedToolStatus = ReturnType<typeof toolStatus> | "interrupted";

/**
 * Some agents answer Stop's `session/cancel` by failing the tools and subagents
 * that were running (Kiro: "Tool execution was cancelled by the user."). After
 * Stop, a failure is shown as the interruption it was.
 */
export function stoppedToolStatus(
  turn: Pick<ActiveAcpTurn, "interrupted">,
  tool: AcpToolCallState,
): "interrupted" | undefined {
  return turn.interrupted && tool.status === "failed" ? "interrupted" : undefined;
}

export function nodeStatus(status: ProjectedToolStatus): OrchestrationV2ExecutionNode["status"] {
  return status === "pending" ? "running" : status;
}

export function completedAtForStatus(
  status: ProjectedToolStatus,
  now: DateTime.Utc,
): DateTime.Utc | null {
  return status === "completed" || status === "failed" || status === "interrupted" ? now : null;
}

export function acpCompletedTurnShouldTerminalizeTool(
  tool: AcpToolCallState & { readonly backgroundCommandTaskId?: string },
  flavor: Pick<AcpAdapterV2Flavor, "extractBackgroundTaskId" | "extractSubagentUpdate">,
): boolean {
  const status = toolStatus(tool.status);
  if (status !== "pending" && status !== "running") return false;
  // Progress output replaces the start ACK, so the registered task id outlives it.
  if (tool.backgroundCommandTaskId !== undefined) return false;
  if (flavor.extractBackgroundTaskId?.(tool) !== undefined) return false;
  return flavor.extractSubagentUpdate?.(tool) === undefined;
}

export function buildAcpStandardToolTurnItem(input: {
  readonly base: {
    readonly id: OrchestrationV2TurnItem["id"];
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2TurnItem["runId"];
    readonly nodeId: OrchestrationV2TurnItem["nodeId"];
    readonly providerThreadId: ProviderThreadId | null;
    readonly providerTurnId: OrchestrationV2TurnItem["providerTurnId"];
    readonly nativeItemRef: OrchestrationV2TurnItem["nativeItemRef"];
    readonly parentItemId: null;
    readonly ordinal: number;
    readonly status: ProjectedToolStatus;
    readonly title: string | null;
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  };
  readonly toolCall: AcpToolCallState;
  readonly status: ProjectedToolStatus;
  readonly title: string | null;
  readonly rawInput: unknown;
  readonly rawInputRecord: Record<string, unknown> | undefined;
  readonly rawOutput: unknown;
  readonly changes: ReturnType<typeof structuredFileChanges>;
  readonly path: string | undefined;
  readonly diffText: string | undefined;
  readonly monitorCommand: string | undefined;
  readonly projectAsCommandExecution: boolean;
  readonly inputVariant: string;
}): OrchestrationV2TurnItem {
  const {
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
  } = input;
  if (changes.length > 0) {
    return {
      ...base,
      type: "file_change",
      fileName: changes[0]!.path,
      changes,
      ...(diffText === undefined ? {} : { diffStr: diffText }),
    };
  }
  switch (toolCall.kind) {
    case "read":
      return {
        ...base,
        title: path ? formatReadToolLabel(path) : (title ?? "Read file"),
        type: "dynamic_tool",
        toolName: "Read",
        ...(path !== undefined &&
        path.length <= 4096 &&
        !/[\r\n]/.test(path) &&
        isWorkspaceImagePreviewPath(path)
          ? { viewedImagePath: path }
          : {}),
        input:
          path === undefined ||
          ["path", "filePath", "file_path"].some((key) => rawInputRecord?.[key] === path)
            ? (rawInputRecord ?? {})
            : { ...rawInputRecord, path },
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
    case "search": {
      const backendSearch = acpBackendWebSearch(
        rawInputRecord,
        rawOutput,
        typeof toolCall.data.title === "string" ? toolCall.data.title : title,
      );
      if (backendSearch !== undefined) {
        const label = nonEmptyText(toolCall.data.title, title ?? "Web search")
          .replace(/:\s*$/u, "")
          // Antigravity titles the call "Running search_web".
          .replace(/^\s*(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$/iu, "Web search");
        return {
          ...base,
          title: backendSearch.query === undefined ? label : `${label}: ${backendSearch.query}`,
          type: "web_search",
          ...(backendSearch.query === undefined ? {} : { patterns: [backendSearch.query] }),
          ...(backendSearch.results.length === 0 ? {} : { results: backendSearch.results }),
        };
      }
      const pathIsQuery = resolvedPathInfo(toolCall)?.fromQuery === true;
      const searchOutput = textFromUnknown(rawOutput);
      const grepResults =
        path === undefined || searchOutput === undefined
          ? undefined
          : parseGrepOutput(searchOutput, path);
      const pattern = searchToolLabelParts({ input: rawInputRecord }).query ?? path;
      return {
        ...base,
        title:
          formatSearchToolLabel({
            rawInput: rawInputRecord,
            input: rawInputRecord,
            ...(path === undefined ? {} : { pattern: path }),
          }) ?? title,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(path === undefined || (pathIsQuery && searchOutput === undefined)
          ? {}
          : {
              results: grepResults
                ? [...grepResults]
                : [
                    {
                      fileName: path,
                      ...(searchOutput === undefined ? {} : { preview: searchOutput }),
                    },
                  ],
            }),
      };
    }
    case "execute": {
      const exitCode = acpProjectedCommandExitCode(status, rawOutput);
      return {
        ...base,
        type: "command_execution",
        input: toolCall.command ?? monitorCommand ?? "",
        ...(textFromUnknown(rawOutput) === undefined ? {} : { output: textFromUnknown(rawOutput) }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "edit":
    case "delete":
    case "move": {
      const snippet = acpToolCallSnippetEdit(toolCall.data.content);
      const unpreviewable = acpToolCallDiffUnpreviewable(toolCall.data.content);
      return {
        ...base,
        type: "file_change",
        fileName: path ?? toolCall.title ?? "File change",
        ...(snippet ?? (unpreviewable || diffText === undefined ? {} : { diffStr: diffText })),
      };
    }
    case "fetch": {
      // Grok rawOutput.Content is unreadable by textFromUnknown; bounded content blocks duplicate it.
      const snippet = textFromUnknown(toolCall.data.content) ?? textFromUnknown(rawOutput);
      return {
        ...base,
        type: "web_search",
        ...(path === undefined ? {} : { patterns: [path] }),
        ...(path === undefined
          ? {}
          : {
              results: [
                {
                  url: path,
                  ...(snippet === undefined ? {} : { snippet }),
                },
              ],
            }),
      };
    }
    default:
      if (projectAsCommandExecution) {
        const exitCode = acpProjectedCommandExitCode(status, rawOutput);
        return {
          ...base,
          type: "command_execution",
          input: toolCall.command ?? monitorCommand ?? "",
          ...(textFromUnknown(rawOutput) === undefined
            ? {}
            : { output: textFromUnknown(rawOutput) }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(inputVariant === "monitor" ? { monitor: true } : {}),
        };
      }
      return {
        ...base,
        type: "dynamic_tool",
        toolName: toolCall.title ?? toolCall.kind ?? null,
        input: rawInput ?? {},
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
  }
}

const TOOL_UPDATE_PERSIST_EVERY = 10;

// Agents can resend whole calls while streaming arguments.
export function shouldPersistToolUpdate(
  context: Pick<ActiveAcpTurn, "toolUpdatesSkipped">,
  key: string,
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
  reportedStatus: AcpToolCallState["status"],
): boolean {
  const skipped = context.toolUpdatesSkipped.get(key) ?? 0;
  const persist =
    reportedStatus === "completed" ||
    reportedStatus === "failed" ||
    previous === undefined ||
    previous.status !== next.status ||
    previous.title !== next.title ||
    toolCallVisibleOutputChanged(previous, next) ||
    skipped + 1 >= TOOL_UPDATE_PERSIST_EVERY;
  context.toolUpdatesSkipped.set(key, persist ? 0 : skipped + 1);
  return persist;
}
