import * as Predicate from "effect/Predicate";
import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Semaphore from "effect/Semaphore";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.ts";
import { PI_FILE_CHANGE_TOOLS } from "../mcpExtensionSource.ts";
import { PI_PROVIDER, providerRef, protocolError } from "./protocol.ts";
import { type PiSessionState } from "./state.ts";
import { makeTurnItems } from "./turnItems.ts";

interface PendingPiPrompt {
  readonly nativeRequestId: string;
  readonly method: "select" | "confirm" | "input" | "editor";
  readonly questionId: string;
  readonly approvalKey: string;
  readonly expiresAt: number | null;
  expirationFiber: Fiber.Fiber<void> | null;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
  readonly customAnswerRoute: PiCustomAnswerRoute | undefined;
}

/**
 * The ask_user_question extension misreads typed text sent as a select value, so a custom answer
 * picks the select's last "Type something." line and answers the input dialog that follows.
 */
interface PiCustomAnswerRoute {
  readonly optionLines: ReadonlyArray<unknown>;
  readonly sentinel: string;
  readonly followUpTitlePrefix: string;
}

function piApprovalRequestKind(title: string): "command" | "file-change" {
  const toolName = /^Allow (\S+)\?$/.exec(title)?.[1];
  return toolName !== undefined &&
    (PI_FILE_CHANGE_TOOLS as ReadonlyArray<string>).includes(toolName)
    ? "file-change"
    : "command";
}

function piQuestion(
  questionId: string,
  method: "select" | "input" | "editor",
  title: string,
  event: PiRpcRecord,
): OrchestrationV2UserInputQuestion {
  const options =
    method === "select" && Array.isArray(event["options"])
      ? event["options"]
          .filter((option): option is string => typeof option === "string")
          .map((option) => ({
            label: option || "Empty value",
            description: option || "Empty value",
            value: option,
          }))
      : method === "editor"
        ? []
        : [
            {
              label: "Submit empty value",
              description: "Send an empty string to the extension.",
              value: "",
            },
          ];
  // Pi's select and editor dialogs carry only a title, so show it once, as the question.
  // Extensions may send a blank placeholder, which is not a valid question.
  const detail = [recordString(event, "message"), recordString(event, "placeholder")].find(
    (text) => text !== undefined && text.trim().length > 0,
  );
  const questionTitle = title.trim() ? title : "Question";
  return {
    id: questionId,
    header: detail === undefined ? "Question" : questionTitle,
    question: detail ?? questionTitle,
    ...(method === "editor" ? { initialAnswer: recordString(event, "prefill") ?? "" } : {}),
    options,
  };
}

/** The extension normalizes line terminators in each question field before building the dialog. */
const rpivField = (input: unknown, key: string) =>
  recordString(input, key)?.replace(/\r\n/g, "\n").replace(/\r/g, "");

const rpivOptionLine = (option: unknown, index: number) =>
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Matches the extension's option line format.
  `${index + 1}. ${rpivField(option, "label")} — ${rpivField(option, "description")}`;

/** The extension folds option previews into the select title, the only place clients show them. */
const rpivPreviewBlock = (options: ReadonlyArray<unknown>) => {
  const blocks = options.flatMap((option, index) => {
    const preview = rpivField(option, "preview");
    return preview
      ? [`--- ${index + 1}. ${rpivField(option, "label")} preview ---\n${preview.slice(0, 600)}`]
      : [];
  });
  return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
};

/** Mirrors the extension's `prepareQuestionArguments`: some models JSON-encode nested args. */
const rpivDecoded = (value: unknown, isShape: (parsed: unknown) => boolean) => {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return isShape(parsed) ? parsed : value;
  } catch {
    return value;
  }
};

/**
 * @juicesharp/rpiv-ask-user-question asks a single-select question over RPC as a select of
 * "N. label — description" lines plus a trailing "Type something." entry. Rebuild the question
 * from the tool call's arguments; each option answers with its original line, which the extension
 * maps back to that option.
 */
function piAskUserSingleSelectQuestion(
  questionId: string,
  title: string,
  event: PiRpcRecord,
  toolArgs: ReadonlyMap<string, unknown>,
):
  | { question: OrchestrationV2UserInputQuestion; customAnswerRoute: PiCustomAnswerRoute }
  | undefined {
  const lines = event["options"];
  if (!Array.isArray(lines) || lines.length < 2) return undefined;
  const sentinel = lines.at(-1);
  if (typeof sentinel !== "string") return undefined;
  for (const args of toolArgs.values()) {
    const questions = rpivDecoded(recordField(args, "questions"), Array.isArray);
    if (!Array.isArray(questions)) continue;
    for (const entry of questions) {
      const question = rpivDecoded(entry, Predicate.isObject);
      const text = rpivField(question, "question");
      const header = rpivField(question, "header");
      if (recordField(question, "multiSelect") === true || !text?.trim()) continue;
      const prefix = header ? `[${header}] ` : "";
      if (!title.startsWith(`${prefix}${text}`)) continue;
      const encodedOptions = rpivDecoded(recordField(question, "options"), Array.isArray);
      if (!Array.isArray(encodedOptions) || encodedOptions.length !== lines.length - 1) continue;
      const options = encodedOptions.map((option) => rpivDecoded(option, Predicate.isObject));
      const body = `${text}${rpivPreviewBlock(options)}`;
      if (title !== `${prefix}${body}`) continue;
      if (!options.every((option, index) => lines[index] === rpivOptionLine(option, index))) {
        continue;
      }
      const optionLines = lines.slice(0, -1);
      return {
        question: {
          id: questionId,
          header: header?.trim() || "Question",
          question: body.trim(),
          options: options.map((option, index) => {
            const label = rpivField(option, "label")?.trim() || `Option ${index + 1}`;
            return {
              label,
              description: rpivField(option, "description")?.trim() || label,
              value: rpivOptionLine(option, index),
            };
          }),
        },
        // The follow-up repeats the option lines; only its trailing instruction is localized.
        customAnswerRoute: {
          optionLines,
          sentinel,
          followUpTitlePrefix: `${prefix}${text}\n\n${optionLines.join("\n")}\n\n`,
        },
      };
    }
  }
  return undefined;
}

function piUiResponse(
  pending: PendingPiPrompt,
  decision: ProviderApprovalDecision | undefined,
  answers: Record<string, unknown> | undefined,
): PiRpcRecord {
  if (pending.method === "confirm") {
    if (decision === "accept" || decision === "acceptForSession") return { confirmed: true };
    if (decision === "decline") return { confirmed: false };
    return { cancelled: true };
  }
  const answer = answers?.[pending.questionId];
  // RPC distinguishes empty dialog values from cancellation (undefined).
  if (typeof answer === "string") return { value: answer };
  return { cancelled: true };
}

interface ExtensionRequestDependencies {
  readonly session: Pick<PiSessionState, "threadState" | "connection">;
  readonly scope: Scope.Scope;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly sessionEventPermit: Semaphore.Semaphore;
  readonly emitSystemNotice: ReturnType<typeof makeTurnItems>["emitSystemNotice"];
  readonly itemOrdinal: ReturnType<typeof makeTurnItems>["itemOrdinal"];
  readonly updateAsyncSubagents: ReturnType<typeof makeTurnItems>["updateAsyncSubagents"];
}

export function makeExtensionRequests({
  session,
  scope,
  input,
  idAllocator,
  emit,
  sessionEventPermit,
  emitSystemNotice,
  itemOrdinal,
  updateAsyncSubagents,
}: ExtensionRequestDependencies) {
  const pendingPrompts = new Map<string, PendingPiPrompt>();
  // Custom answers waiting for their ask_user_question follow-up input, keyed by title prefix.
  // FIFO per prefix: the extension asks each follow-up right after its own select is answered.
  const customAnswerFollowUps = new Map<string, string[]>();
  const sessionApprovals = new Set<string>();

  const cancelPrompt = Effect.fn("PiAdapter.cancelPrompt")(function* (
    pending: PendingPiPrompt,
    resolvedAt: DateTime.Utc,
  ) {
    if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
    yield* session.connection
      .send({
        type: "extension_ui_response",
        id: pending.nativeRequestId,
        cancelled: true,
      })
      .pipe(Effect.ignore);
    pending.runtimeRequest = {
      ...pending.runtimeRequest,
      status: "cancelled",
      resolvedAt,
    };
    yield* emit({
      type: "runtime_request.updated",
      driver: PI_PROVIDER,
      threadId: pending.node.threadId,
      runtimeRequest: pending.runtimeRequest,
    });
    yield* emit({
      type: "node.updated",
      driver: PI_PROVIDER,
      node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
    });
    yield* emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...pending.turnItem,
        status: "cancelled",
        completedAt: resolvedAt,
        updatedAt: resolvedAt,
      },
    });
  });

  const cancelPendingPrompts = Effect.fn("PiAdapter.cancelPendingPrompts")(function* (
    resolvedAt: DateTime.Utc,
  ) {
    const pending = Array.from(pendingPrompts.values());
    pendingPrompts.clear();
    customAnswerFollowUps.clear();
    yield* Effect.forEach(pending, (prompt) => cancelPrompt(prompt, resolvedAt), {
      discard: true,
    });
  });

  const handleExtensionUiRequest = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const method = recordString(event, "method");
    const nativeRequestId = recordString(event, "id");
    if (method === undefined) return;
    if (method === "notify") {
      const state = session.threadState;
      const turn = state?.activeTurn ?? null;
      const message = recordString(event, "message") ?? "";
      if (turn === null || message.length === 0) return;
      const notifyType = recordString(event, "notifyType");
      yield* emitSystemNotice(
        turn,
        `notify:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
        message,
        notifyType === "warning" || notifyType === "error" ? notifyType : "info",
      );
      return;
    }
    if (method === "setWidget" && recordString(event, "widgetKey") === "subagent-async") {
      yield* updateAsyncSubagents(event);
      return;
    }
    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
      yield* Effect.logDebug("Ignoring pi extension UI update.", { method });
      return;
    }
    if (nativeRequestId === undefined) return;
    // The extension's follow-up input has an empty placeholder; its multi-select input does not.
    const inputTitle =
      method === "input" && event["placeholder"] === "" ? (recordString(event, "title") ?? "") : "";
    const followUpPrefix = Array.from(customAnswerFollowUps.keys())
      .filter((prefix) => inputTitle.startsWith(prefix))
      .reduce<string | undefined>(
        (longest, prefix) => (prefix.length > (longest?.length ?? -1) ? prefix : longest),
        undefined,
      );
    if (followUpPrefix !== undefined) {
      const queued = customAnswerFollowUps.get(followUpPrefix) ?? [];
      const value = queued.shift() ?? "";
      if (queued.length === 0) customAnswerFollowUps.delete(followUpPrefix);
      yield* session.connection.send({ type: "extension_ui_response", id: nativeRequestId, value });
      return;
    }
    const approvalTitle = recordString(event, "title") ?? "";
    const approvalKey = `${approvalTitle.length}:${approvalTitle}${recordString(event, "message") ?? ""}`;
    if (method === "confirm" && sessionApprovals.has(approvalKey)) {
      yield* session.connection.send({
        type: "extension_ui_response",
        id: nativeRequestId,
        confirmed: true,
      });
      return;
    }
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    const createdAt = yield* DateTime.now;
    const timeout = recordNumber(event, "timeout");
    // Pi treats zero as no timeout and negative durations as immediate expiry.
    const expiresAt =
      timeout === undefined || timeout === 0
        ? null
        : DateTime.toEpochMillis(createdAt) + Math.max(0, timeout);
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver: PI_PROVIDER,
      ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
      nativeRequestId,
    });
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const title = recordString(event, "title") ?? method;
    const threadId =
      turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? input.threadId;
    const providerThreadId = state?.providerThread.id ?? null;
    const providerTurnId = turn?.providerTurn.id ?? null;
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: providerRef(nativeRequestId),
      kind: method === "confirm" ? "command" : "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: input.providerSessionId },
      createdAt,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: turn?.turnInput.runId ?? null,
      parentNodeId: turn?.turnInput.rootNodeId ?? null,
      rootNodeId: turn?.turnInput.rootNodeId ?? nodeId,
      kind: method === "confirm" ? "approval_request" : "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: providerRef(nativeRequestId),
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: createdAt,
      completedAt: null,
    };
    const itemBase = {
      id: idAllocator.derive.approvalTurnItem({ requestId }),
      threadId,
      runId: turn?.turnInput.runId ?? null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: providerRef(nativeRequestId),
      parentItemId: null,
      ordinal: turn === null ? 0 : itemOrdinal(turn, nativeRequestId),
      status: "waiting" as const,
      title,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
    };
    const askUser =
      method === "select" && turn !== null
        ? piAskUserSingleSelectQuestion(nativeRequestId, title, event, turn.toolArgs)
        : undefined;
    const turnItem: OrchestrationV2TurnItem =
      method === "confirm"
        ? {
            ...itemBase,
            type: "approval_request",
            requestId,
            requestKind: piApprovalRequestKind(title),
            prompt: recordString(event, "message") ?? title,
          }
        : {
            ...itemBase,
            type: "user_input_request",
            requestId,
            questions: [askUser?.question ?? piQuestion(nativeRequestId, method, title, event)],
          };
    const pending: PendingPiPrompt = {
      nativeRequestId,
      method,
      questionId: nativeRequestId,
      approvalKey,
      expiresAt,
      expirationFiber: null,
      runtimeRequest,
      node,
      turnItem,
      customAnswerRoute: askUser?.customAnswerRoute,
    };
    pendingPrompts.set(String(requestId), pending);
    yield* emit({
      type: "runtime_request.updated",
      driver: PI_PROVIDER,
      threadId,
      runtimeRequest,
    });
    yield* emit({ type: "node.updated", driver: PI_PROVIDER, node });
    yield* emit({ type: "turn_item.updated", driver: PI_PROVIDER, turnItem });
    if (expiresAt !== null) {
      const now = yield* DateTime.now;
      pending.expirationFiber = yield* Effect.sleep(
        Duration.millis(Math.max(0, expiresAt - DateTime.toEpochMillis(now))),
      ).pipe(
        Effect.andThen(
          Queue.offer(session.connection.events, {
            type: "t3.ui_request_expired",
            requestId: String(requestId),
            pending,
          }),
        ),
        Effect.asVoid,
        Effect.forkIn(scope),
      );
    }
  });

  const respondToRuntimeRequest = Effect.fn("PiAdapter.respondToRuntimeRequest")(
    function* (requestInput: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput) {
      const pending = pendingPrompts.get(String(requestInput.requestId));
      if (pending === undefined) {
        return yield* protocolError(`No pending Pi extension request ${requestInput.requestId}`);
      }
      const answeredAt = yield* DateTime.now;
      if (pending.expiresAt !== null && DateTime.toEpochMillis(answeredAt) >= pending.expiresAt) {
        pendingPrompts.delete(String(requestInput.requestId));
        yield* cancelPrompt(pending, answeredAt);
        return yield* protocolError(`Pi extension request ${requestInput.requestId} has expired`);
      }
      let response = piUiResponse(pending, requestInput.decision, requestInput.answers);
      const route = pending.customAnswerRoute;
      if (
        route !== undefined &&
        typeof response["value"] === "string" &&
        response["value"].trim().length > 0 &&
        !route.optionLines.includes(response["value"])
      ) {
        customAnswerFollowUps.set(route.followUpTitlePrefix, [
          ...(customAnswerFollowUps.get(route.followUpTitlePrefix) ?? []),
          response["value"],
        ]);
        response = { value: route.sentinel };
      }
      yield* session.connection.send({
        type: "extension_ui_response",
        id: pending.nativeRequestId,
        ...response,
      });
      pendingPrompts.delete(String(requestInput.requestId));
      if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
      if (pending.method === "confirm" && requestInput.decision === "acceptForSession") {
        sessionApprovals.add(pending.approvalKey);
      }
      const resolvedAt = yield* DateTime.now;
      pending.runtimeRequest = {
        ...pending.runtimeRequest,
        status: "resolved",
        resolvedAt,
      };
      yield* emit({
        type: "runtime_request.updated",
        driver: PI_PROVIDER,
        threadId: pending.node.threadId,
        runtimeRequest: pending.runtimeRequest,
      });
      yield* emit({
        type: "node.updated",
        driver: PI_PROVIDER,
        node: { ...pending.node, status: "completed", completedAt: resolvedAt },
      });
      yield* emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...pending.turnItem,
          status: "completed",
          completedAt: resolvedAt,
          updatedAt: resolvedAt,
        },
      });
    },
    (effect, requestInput) =>
      effect.pipe(
        sessionEventPermit.withPermits(1),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: PI_PROVIDER,
              requestId: requestInput.requestId,
              cause,
            }),
        ),
      ),
  );

  return {
    cancelPendingPrompts,
    respondToRuntimeRequest,
    handleExtensionUiRequest,
    pendingPrompts,
    cancelPrompt,
  };
}
