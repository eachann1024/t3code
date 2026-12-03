import * as NodeUtil from "node:util";
import { type OrchestrationV2ProviderSession } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import type * as Semaphore from "effect/Semaphore";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcConnection,
  type PiRpcError,
  type PiRpcRecord,
} from "../rpc.ts";
import {
  PI_PROVIDER,
  protocolError,
  nonNegativeInteger,
  MAX_EXTENSION_STATUSES,
} from "./protocol.ts";
import { piFailureMessage, makeTurnFailure } from "./failure.ts";
import {
  type ActivePiTurn,
  type PiCompactionState,
  type PiProviderRetryState,
  type PiThreadState,
  type PiWake,
  type PiPromptSend,
  type PiSessionState,
  type PiPromptQueue,
} from "./state.ts";
import { makeTurnItems } from "./turnItems.ts";
import { makeExtensionRequests } from "./extensionRequests.ts";
import { makeSessionHistory } from "./sessionHistory.ts";

const MAX_EXTENSION_STATUS_KEY_LENGTH = 256;
const MAX_EXTENSION_STATUS_TEXT_LENGTH = 4096;
const PI_UNSOLICITED_ACTIVITY_ERROR =
  "Pi started agent work outside an active T3 turn. The session was stopped to prevent invisible tool execution.";
const SETTLE_PROBE_MAX_ATTEMPTS = 3;
const SETTLE_PROBE_RETRY_DELAY = Duration.millis(100);

/** Pi 1.4.0 rejects prompts with this when they race a compaction it already started. */
const PI_COMPACTING_PROMPT_REJECTION = "Cannot submit a prompt while compaction is in progress";

interface SessionEventDependencies {
  readonly session: PiSessionState;
  readonly promptQueue: PiPromptQueue;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly scope: Scope.Scope;
  readonly continuationRequests:
    | {
        readonly offer: (
          request: ProviderContinuationRequests.ProviderContinuationRequest,
        ) => Effect.Effect<void>;
      }
    | undefined;
  readonly events: Queue.Queue<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterV2Error | Cause.Done
  >;
  readonly initialActivationDone: Deferred.Deferred<void>;
  readonly sessionEventPermit: Semaphore.Semaphore;
  readonly request: PiRpcConnection["request"];
  readonly updateProviderSession: (
    status: OrchestrationV2ProviderSession["status"],
    lastError?: string | null,
  ) => Effect.Effect<void>;
  readonly stopPendingWake: (wake: PiWake) => Effect.Effect<void>;
  readonly adoptLiveSessionFile: ReturnType<typeof makeSessionHistory>["adoptLiveSessionFile"];
  readonly turnItems: ReturnType<typeof makeTurnItems>;
  readonly extensionRequests: ReturnType<typeof makeExtensionRequests>;
  readonly sendPrompt: (prompt: PiPromptSend) => Effect.Effect<void, PiRpcError>;
  readonly reportLiveUsage: (turn: ActivePiTurn, usage: unknown) => Effect.Effect<void>;
  readonly finalizeTurn: (state: PiThreadState, readUsage?: boolean) => Effect.Effect<void>;
  readonly modelInUse: (selectedModel: string) => string;
  readonly turnFailure: ReturnType<typeof makeTurnFailure>;
}

export function makeSessionEvents({
  session,
  promptQueue,
  input,
  scope,
  continuationRequests,
  events,
  initialActivationDone,
  sessionEventPermit,
  request,
  updateProviderSession,
  stopPendingWake,
  adoptLiveSessionFile,
  turnItems,
  extensionRequests,
  sendPrompt,
  reportLiveUsage,
  finalizeTurn,
  modelInUse,
  turnFailure,
}: SessionEventDependencies) {
  const {
    emitSteerStatus,
    emitProviderRetry,
    emitCompaction,
    itemOrdinal,
    completeOpenStreamItems,
    outOfTurnExtensionErrors,
    piAsyncRuns,
    emitExtensionError,
    emitToolItem,
    scheduleStreamFlush,
    streamItemId,
    streamItemFor,
    completeStreamItem,
    compactionNativeItemId,
  } = turnItems;
  const { handleExtensionUiRequest, pendingPrompts, cancelPrompt, cancelPendingPrompts } =
    extensionRequests;

  const rememberTurnModel = (turn: ActivePiTurn, message: unknown) => {
    const provider = recordString(message, "provider");
    const model = recordString(message, "model");
    if (provider && model) turn.reportedModel = `${provider}/${model}`;
  };

  // Frequent notifications share the event pump's tracing boundary and outlive individual turns.
  const updateExtensionStatus = Effect.fnUntraced(function* (event: PiRpcRecord) {
    if (
      session.closed ||
      session.stopRequested ||
      session.runtimeRetired ||
      session.unsolicitedActivityDetected ||
      session.sessionEntity.status === "stopped"
    )
      return;
    const key = recordString(event, "statusKey");
    const rawText = recordField(event, "statusText");
    if (
      key === undefined ||
      key.trim().length === 0 ||
      key.length > MAX_EXTENSION_STATUS_KEY_LENGTH ||
      (rawText !== undefined && typeof rawText !== "string")
    )
      return;
    const text =
      typeof rawText === "string"
        ? NodeUtil.stripVTControlCharacters(rawText.slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH * 4))
            .replaceAll(/\p{Cc}/gu, " ")
            .trim()
            .slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH)
        : "";
    const statuses = session.sessionEntity.extensionStatuses ?? [];
    if (session.extensionStatusReset?.previous.some((status) => status.key === key)) {
      session.extensionStatusReset.touched.add(key);
    }
    const index = statuses.findIndex((status) => status.key === key);
    if (
      index < 0
        ? text.length === 0 || statuses.length >= MAX_EXTENSION_STATUSES
        : statuses[index]?.text === text
    )
      return;
    session.sessionEntity = {
      ...session.sessionEntity,
      extensionStatuses:
        text.length === 0
          ? statuses.filter((status) => status.key !== key)
          : index < 0
            ? [...statuses, { key, text }]
            : statuses.map((status) => (status.key === key ? { key, text } : status)),
    };
    yield* updateProviderSession(session.sessionEntity.status);
  });

  const clearExtensionStatuses = Effect.fn("PiAdapter.clearExtensionStatuses")(function* () {
    if (session.sessionEntity.extensionStatuses?.length === 0) return;
    session.sessionEntity = { ...session.sessionEntity, extensionStatuses: [] };
    yield* updateProviderSession(session.sessionEntity.status);
  });

  const scheduleSettleProbe = (
    turn: ActivePiTurn,
    settleAfterAgentActivity = false,
    attempt = 1,
  ) => {
    const providerTurnId = turn.providerTurn.id;
    const settleProbeGeneration = turn.settleProbeGeneration;
    return request({ type: "get_state" }, 2_000).pipe(
      Effect.matchEffect({
        onSuccess: (data) =>
          Queue.offer(session.connection.events, {
            type: "t3.settle_probe",
            providerTurnId,
            settleAfterAgentActivity,
            settleProbeGeneration,
            attempt,
            data,
          }),
        // Failed probes must reach the pump; command-only turns emit no agent events to settle them.
        onFailure: () =>
          Queue.offer(session.connection.events, {
            type: "t3.settle_probe",
            providerTurnId,
            settleAfterAgentActivity,
            settleProbeGeneration,
            attempt,
            probeFailed: true,
          }),
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  };

  const handleSessionEvent = Effect.fnUntraced(function* (event: PiRpcRecord) {
    if (event["type"] === "t3.extension_status_reset") {
      const reset = session.extensionStatusReset;
      if (reset !== null && event["reset"] === reset) {
        reset.previous = session.sessionEntity.extensionStatuses ?? [];
        reset.touched.clear();
        yield* clearExtensionStatuses();
        yield* Deferred.succeed(reset.ready, undefined);
      }
      return;
    }
    // A native wake may wait for a turn owner; status belongs to the live session immediately.
    if (event["type"] === "extension_ui_request" && event["method"] === "setStatus") {
      yield* updateExtensionStatus(event);
      return;
    }
    // Model hooks can show dialogs before turn ownership; keep requests session-scoped and buffer output.
    const interactiveUiRequest =
      event["type"] === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(String(event["method"]));
    if (
      session.threadState?.activeTurn === null &&
      session.pendingWake !== null &&
      !interactiveUiRequest &&
      !String(event["type"]).startsWith("t3.") &&
      event["type"] !== "response"
    ) {
      session.pendingWake.events.push(event);
      if (event["type"] === "agent_start") yield* updateProviderSession("running", null);
      if (event["type"] === "agent_settled") yield* updateProviderSession("ready", null);
      return;
    }
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    switch (event["type"]) {
      case "agent_start": {
        if (
          turn === null &&
          state?.providerThread.appThreadId != null &&
          continuationRequests !== undefined &&
          !session.closed &&
          !session.stopRequested
        ) {
          const wake: PiWake = { state, events: [event] };
          session.pendingWake = wake;
          if (session.rollbackBarrier !== null) {
            yield* stopPendingWake(wake);
            return;
          }
          yield* updateProviderSession("running", null);
          yield* continuationRequests
            .offer({
              threadId: state.providerThread.appThreadId,
              providerThreadId: state.providerThread.id,
              driver: PI_PROVIDER,
              detail: null,
              delivery: "adapter_buffered",
              dispatchIfCurrent: (dispatch) =>
                sessionEventPermit.withPermits(1)(
                  Effect.suspend(() =>
                    session.pendingWake === wake && session.threadState === state && !session.closed
                      ? dispatch.pipe(
                          Effect.asSome,
                          Effect.tapError(() => stopPendingWake(wake)),
                        )
                      : Effect.succeedNone,
                  ),
                ),
              clearIfCurrent: () => sessionEventPermit.withPermits(1)(stopPendingWake(wake)),
            })
            .pipe(Effect.tapError(() => stopPendingWake(wake)));
          return;
        }
        if (turn === null) {
          session.unsolicitedActivityDetected = true;
          yield* updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
          yield* session.connection.terminate;
          return;
        }
        turn.sawAgentActivity = true;
        turn.nativeAborted = false;
        turn.settleProbeGeneration += 1;
        return;
      }
      case "message_start": {
        const message = event["message"];
        const role = recordString(message, "role");
        if (turn !== null && role === "assistant") {
          turn.sawAgentActivity = true;
          turn.messageOrdinal += 1;
          rememberTurnModel(turn, message);
        }
        const readSteer = role === "user" ? turn?.unreadSteers.shift() : undefined;
        if (turn !== null && readSteer !== undefined) {
          yield* emitSteerStatus(turn, readSteer, "completed");
        }
        return;
      }
      case "message_update": {
        if (turn === null) return;
        turn.sawAgentActivity = true;
        // Pi sends auto_retry_end only after the message ends; streamed output is recovery.
        if (turn.activeProviderRetry !== null) {
          const recoveredAt = yield* DateTime.now;
          yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", recoveredAt);
          turn.activeProviderRetry = null;
        }
        yield* reportLiveUsage(turn, event["usage"]);
        const delta = event["assistantMessageEvent"];
        const deltaType = recordString(delta, "type");
        const contentIndex = recordNumber(delta, "contentIndex") ?? 0;
        if (deltaType === "text_start" || deltaType === "thinking_start") {
          // A provider that reconnects mid-block starts it again; its earlier text is abandoned.
          const restarted = turn.streamItems.get(streamItemId(turn, contentIndex));
          if (restarted !== undefined && !restarted.completed) restarted.text = "";
          return;
        }
        if (deltaType === "text_delta" || deltaType === "thinking_delta") {
          const text = recordString(delta, "delta") ?? "";
          if (text.length > 0) turn.sawModelOutput = true;
          const item = yield* streamItemFor(
            turn,
            deltaType === "text_delta" ? "assistant_message" : "reasoning",
            contentIndex,
          );
          item.text += text;
          yield* scheduleStreamFlush(turn, item);
          return;
        }
        if (deltaType === "text_end" || deltaType === "thinking_end") {
          const item = yield* streamItemFor(
            turn,
            deltaType === "text_end" ? "assistant_message" : "reasoning",
            contentIndex,
          );
          const text = recordString(delta, "content") ?? recordString(delta, "thinking");
          if (text) turn.sawModelOutput = true;
          yield* completeStreamItem(turn, item, text);
          return;
        }
        return;
      }
      case "message_end": {
        if (turn === null) return;
        const message = event["message"];
        if (recordString(message, "role") !== "assistant") return;
        yield* completeOpenStreamItems(turn);
        rememberTurnModel(turn, message);
        const stopReason = recordString(message, "stopReason");
        if (stopReason === "error") {
          turn.failure ??= turnFailure(
            turn,
            recordField(message, "errorMessage"),
            "Pi reported an unspecified model error.",
          );
        } else if (stopReason !== "aborted") {
          turn.sawModelOutput = true;
        }
        return;
      }
      case "tool_execution_start":
        if (turn !== null) {
          turn.sawAgentActivity = true;
          turn.sawModelOutput = true;
          yield* emitToolItem(turn, event, "start");
        }
        return;
      case "tool_execution_update":
        if (turn !== null) yield* emitToolItem(turn, event, "update");
        return;
      case "tool_execution_end":
        if (turn !== null) yield* emitToolItem(turn, event, "end");
        return;
      case "compaction_start": {
        if (turn === null) return;
        turn.settleProbeGeneration += 1;
        if (turn.activeCompaction !== null) {
          yield* emitCompaction(turn, turn.activeCompaction, "cancelled");
        }
        const startedAt = yield* DateTime.now;
        const compaction = {
          nativeItemId: compactionNativeItemId(turn),
          startedAt,
        } satisfies PiCompactionState;
        turn.activeCompaction = compaction;
        yield* emitCompaction(turn, compaction, "running");
        return;
      }
      case "compaction_end": {
        if (turn === null) return;
        const observedAt = yield* DateTime.now;
        const compaction = turn.activeCompaction ?? {
          nativeItemId: compactionNativeItemId(turn),
          startedAt: observedAt,
        };
        turn.activeCompaction = null;
        turn.compactionCancelled = event["aborted"] === true;
        const result = event["result"];
        if (result === null || result === undefined) {
          if (event["aborted"] === true) {
            yield* emitCompaction(turn, compaction, "cancelled");
            if (
              (turn.settleWhenIdle || !turn.sawAgentActivity) &&
              promptQueue.releasedPromptTurnId !== turn.providerTurn.id
            ) {
              yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
            }
            return;
          }
          const failure = turnFailure(
            turn,
            recordField(event, "errorMessage"),
            "Pi context compaction failed.",
          );
          yield* emitCompaction(turn, compaction, "failed", { summary: failure.message });
          if (
            (turn.settleWhenIdle || !turn.sawAgentActivity) &&
            promptQueue.releasedPromptTurnId !== turn.providerTurn.id
          ) {
            yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
          }
          return;
        }
        // Clear overflow failures only when compaction will retry; ordinary compaction must retain exhausted retries.
        if (event["willRetry"] === true) turn.failure = null;
        turn.latestCompactionAfterTokens =
          nonNegativeInteger(result, "estimatedTokensAfter") ?? null;
        const summary = recordString(result, "summary");
        const beforeTokenCount = nonNegativeInteger(result, "tokensBefore");
        const afterTokenCount = nonNegativeInteger(result, "estimatedTokensAfter");
        yield* emitCompaction(turn, compaction, "completed", {
          ...(summary === undefined ? {} : { summary }),
          ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
          ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
        });
        if (
          (turn.settleWhenIdle || !turn.sawAgentActivity) &&
          promptQueue.releasedPromptTurnId !== turn.providerTurn.id
        ) {
          yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
        }
        return;
      }
      case "auto_retry_start": {
        if (turn === null) return;
        const emittedAt = yield* DateTime.now;
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        const maxAttempts = Math.max(
          attempt,
          Math.trunc(recordNumber(event, "maxAttempts") ?? attempt),
        );
        const retryDelayMs = Math.max(0, Math.trunc(recordNumber(event, "delayMs") ?? 0));
        const failure = turnFailure(
          turn,
          recordField(event, "errorMessage"),
          "Pi reported an unspecified model error.",
          { retryable: true },
        );
        const current = turn.activeProviderRetry;
        const providerRetry = {
          retry: { attempt, maxAttempts, retryDelayMs },
          failure,
          startedAt: current?.startedAt ?? emittedAt,
          itemOrdinal:
            current?.itemOrdinal ?? itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
        } satisfies PiProviderRetryState;
        turn.activeProviderRetry = providerRetry;
        yield* emitProviderRetry(turn, providerRetry, "running", emittedAt);
        return;
      }
      case "auto_retry_end": {
        if (turn === null) return;
        const emittedAt = yield* DateTime.now;
        if (event["success"] === true) {
          // Successful retries supersede the failure agent_settled would reuse.
          if (turn.activeProviderRetry !== null) {
            const attempt = Math.max(
              1,
              Math.trunc(recordNumber(event, "attempt") ?? turn.activeProviderRetry.retry.attempt),
            );
            const recoveredRetry = {
              ...turn.activeProviderRetry,
              retry: { ...turn.activeProviderRetry.retry, attempt },
            };
            yield* emitProviderRetry(turn, recoveredRetry, "completed", emittedAt);
            turn.activeProviderRetry = null;
          }
          turn.failure = null;
          return;
        }
        const finalError = recordField(event, "finalError");
        const failure =
          finalError === undefined && turn.failure !== null
            ? { ...turn.failure, retryable: false }
            : turnFailure(turn, finalError, "Pi reported an unspecified model error.", {
                retryable: false,
              });
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        const current = turn.activeProviderRetry;
        const providerRetry = {
          retry: {
            attempt,
            maxAttempts: current?.retry.maxAttempts ?? attempt,
            retryDelayMs: current?.retry.retryDelayMs ?? null,
          },
          failure,
          startedAt: current?.startedAt ?? emittedAt,
          itemOrdinal:
            current?.itemOrdinal ?? itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
        } satisfies PiProviderRetryState;
        turn.activeProviderRetry = providerRetry;
        turn.failure = failure;
        yield* emitProviderRetry(turn, providerRetry, "failed", emittedAt);
        return;
      }
      case "extension_ui_request":
        yield* handleExtensionUiRequest(event);
        return;
      case "extension_error": {
        yield* emitExtensionError(event);
        return;
      }
      case "agent_settled": {
        if (turn?.interrupted === true) {
          if (state === null) return;
          const liveState = yield* request({ type: "get_state" }, 2_000).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          adoptLiveSessionFile(state, liveState);
          yield* finalizeTurn(state);
          return;
        }
        if (turn !== null) {
          turn.nativeAborted = event["aborted"] === true;
          turn.settleWhenIdle = true;
          turn.settleProbeGeneration += 1;
          if (
            turn.adoptedWake &&
            promptQueue.pendingPromptResponses.some(
              (pending) =>
                pending.providerTurnId === turn.providerTurn.id && pending.kind === "turn_start",
            )
          )
            return;
          yield* scheduleSettleProbe(turn, true);
        }
        return;
      }
      case "response": {
        const command = recordString(event, "command");
        if (command === "compact") {
          const pendingCompact = promptQueue.pendingCompactResponses.shift();
          const compactTurn =
            pendingCompact?.providerTurnId === turn?.providerTurn.id ? turn : null;
          if (compactTurn !== null) compactTurn.manualCompactInFlight = false;
          if (event["success"] === true) {
            if (
              compactTurn !== null &&
              (compactTurn.settleWhenIdle ||
                (compactTurn.promptMayBeCommandOnly && !compactTurn.sawAgentActivity))
            ) {
              yield* scheduleSettleProbe(compactTurn, compactTurn.settleWhenIdle);
            }
            return;
          }
          if (event["success"] !== false) return;
          if (compactTurn === null) return;
          if (compactTurn.activeCompaction !== null) return;
          if (pendingCompact?.kind === "steer") {
            yield* Effect.logWarning("Pi rejected a compact steer.", {
              errorLength: recordString(event, "error")?.length,
            });
            if (
              compactTurn.settleWhenIdle ||
              (compactTurn.promptMayBeCommandOnly && !compactTurn.sawAgentActivity)
            ) {
              yield* scheduleSettleProbe(compactTurn, compactTurn.settleWhenIdle);
            }
            return;
          }
          if (!compactTurn.compactionCancelled) {
            compactTurn.failure = turnFailure(
              compactTurn,
              recordField(event, "error"),
              "Pi context compaction failed.",
            );
            if (state !== null) yield* finalizeTurn(state);
            return;
          }
          if (!compactTurn.sawAgentActivity) {
            yield* scheduleSettleProbe(compactTurn);
          }
          return;
        }
        const responseId = recordString(event, "id");
        const promptIndex =
          command !== "prompt"
            ? -1
            : responseId === undefined
              ? 0
              : promptQueue.pendingPromptResponses.findIndex(
                  (pending) => pending.id === responseId,
                );
        const pendingPrompt =
          promptIndex < 0
            ? undefined
            : promptQueue.pendingPromptResponses.splice(promptIndex, 1)[0];
        if (
          pendingPrompt !== undefined &&
          promptQueue.pendingPromptResponses.length === 0 &&
          promptQueue.pendingPromptResponsesDrained !== null
        ) {
          yield* Deferred.succeed(promptQueue.pendingPromptResponsesDrained, undefined);
          promptQueue.pendingPromptResponsesDrained = null;
        }
        const responseTurn = pendingPrompt?.providerTurnId === turn?.providerTurn.id ? turn : null;
        if (
          event["success"] === false &&
          promptQueue.nativeCompacting &&
          recordString(event, "error")?.startsWith(PI_COMPACTING_PROMPT_REJECTION) === true &&
          pendingPrompt !== undefined &&
          responseTurn !== null
        ) {
          promptQueue.heldPrompts.splice(promptQueue.rejectedHeldCount++, 0, pendingPrompt);
          return;
        }
        if (
          event["success"] === true &&
          pendingPrompt?.kind === "turn_start" &&
          responseTurn !== null &&
          recordString(event["data"], "disposition") === "handled"
        ) {
          responseTurn.promptMayBeCommandOnly = true;
        }
        const consumedInputIsIdleCandidate =
          responseTurn !== null &&
          (responseTurn.settleWhenIdle ||
            (responseTurn.promptMayBeCommandOnly && !responseTurn.sawAgentActivity)) &&
          !promptQueue.pendingPromptResponses.some(
            (pending) => pending.providerTurnId === responseTurn.providerTurn.id,
          );
        if (event["success"] === true) {
          if (
            pendingPrompt?.messageId !== undefined &&
            responseTurn !== null &&
            recordString(recordField(event, "data"), "disposition") === "queued"
          ) {
            responseTurn.unreadSteers.push(pendingPrompt.messageId);
            yield* emitSteerStatus(responseTurn, pendingPrompt.messageId, "pending");
          }
          // Consumed input may emit no agent_settled; probe idle behind preceding native events.
          if (
            responseTurn !== null &&
            (consumedInputIsIdleCandidate ||
              (pendingPrompt?.kind === "turn_start" &&
                responseTurn.adoptedWake &&
                (responseTurn.settleWhenIdle || responseTurn.promptMayBeCommandOnly)))
          ) {
            yield* scheduleSettleProbe(
              responseTurn,
              responseTurn.adoptedWake || responseTurn.settleWhenIdle,
            );
          }
          return;
        }
        if (event["success"] !== false) return;
        if (command === "steer" || pendingPrompt?.kind === "steer") {
          // A rejected steer refuses only that message; its target turn keeps running.
          yield* Effect.logWarning("Pi rejected a steer message.", {
            errorLength: recordString(event, "error")?.length,
          });
          if (consumedInputIsIdleCandidate && responseTurn !== null)
            yield* scheduleSettleProbe(responseTurn, responseTurn.settleWhenIdle);
          return;
        }
        const failedTurn =
          command === "prompt" && pendingPrompt?.kind === "turn_start"
            ? responseTurn
            : command === "parse"
              ? turn
              : null;
        if (failedTurn !== null) {
          const failure = turnFailure(
            failedTurn,
            recordField(event, "error"),
            "Pi rejected the prompt.",
            { stage: failedTurn.sawAgentActivity ? "first-request" : "startup" },
          );
          if (failedTurn.adoptedWake && command === "prompt") {
            failedTurn.rejectedPromptFailure = failure;
            failedTurn.settleWhenIdle = true;
            yield* scheduleSettleProbe(failedTurn, true);
          } else {
            failedTurn.failure = failure;
            if (state !== null) yield* finalizeTurn(state);
          }
        }
        return;
      }
      case "t3.ui_request_expired": {
        const requestId = recordString(event, "requestId");
        if (requestId === undefined) return;
        const pending = pendingPrompts.get(requestId);
        if (pending === undefined || pending !== event["pending"]) return;
        pendingPrompts.delete(requestId);
        yield* cancelPrompt(pending, yield* DateTime.now);
        return;
      }
      case "t3.flush_extension_errors": {
        for (const extensionError of outOfTurnExtensionErrors.splice(0)) {
          yield* emitExtensionError(extensionError);
        }
        return;
      }
      case "t3.rollback_barrier": {
        if (session.rollbackBarrier !== null && event["barrier"] === session.rollbackBarrier)
          yield* Deferred.succeed(session.rollbackBarrier, undefined);
        return;
      }
      case "t3.settle_probe": {
        const data = event["data"];
        const probeFailed = event["probeFailed"] === true;
        const settleAfterAgentActivity = event["settleAfterAgentActivity"] === true;
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        if (
          turn === null ||
          turn.providerTurn.id !== event["providerTurnId"] ||
          turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
          (!settleAfterAgentActivity && turn.sawAgentActivity) ||
          turn.activeCompaction !== null
        ) {
          return;
        }
        if (
          turn.manualCompactInFlight ||
          promptQueue.pendingCompactResponses.some(
            (pending) => pending.providerTurnId === turn.providerTurn.id,
          ) ||
          promptQueue.pendingPromptResponses.some(
            (pending) => pending.providerTurnId === turn.providerTurn.id,
          )
        ) {
          turn.settleWhenIdle = true;
          return;
        }
        if (probeFailed) {
          if (!settleAfterAgentActivity) {
            if (state !== null) yield* finalizeTurn(state);
            return;
          }
          if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
            yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
              Effect.andThen(scheduleSettleProbe(turn, true, attempt + 1)),
              Effect.forkIn(scope),
            );
            return;
          }
          session.stopRequested = true;
          yield* session.connection.terminate;
          return;
        }
        if (
          recordField(data, "isStreaming") !== true &&
          recordField(data, "isCompacting") !== true &&
          (recordNumber(data, "pendingMessageCount") ?? 0) === 0
        ) {
          turn.settleWhenIdle = false;
          if (state === null) return;
          adoptLiveSessionFile(state, data);
          yield* finalizeTurn(state);
        }
        return;
      }
      default:
        return;
    }
  });

  const eventPump = Effect.gen(function* () {
    while (true) {
      const activeConnection = session.connection;
      const event = yield* Queue.take(activeConnection.events).pipe(
        Effect.catchTags({
          // Untraced: this runs inside the per-event pump loop.
          PiRpcError: Effect.fnUntraced(function* (error: PiRpcError) {
            // Let activation replace the failed startup before publishing its transport error.
            if (session.initialActivationPending) yield* Deferred.await(initialActivationDone);
            if (activeConnection !== session.connection) return undefined;
            return yield* error;
          }),
        }),
      );
      if (event === undefined || activeConnection !== session.connection) continue;
      yield* sessionEventPermit.withPermits(1)(
        Effect.gen(function* () {
          // Tracked here rather than in handleSessionEvent, which also
          // replays buffered wake events after they were observed.
          if (event["type"] === "compaction_start") promptQueue.nativeCompacting = true;
          if (event["type"] === "compaction_end") {
            promptQueue.nativeCompacting = false;
            // Send before the handler can probe settlement, so Pi sees the
            // prompt first. Prompts whose turn ended or is stopping are dropped.
            promptQueue.rejectedHeldCount = 0;
            for (const held of promptQueue.heldPrompts.splice(0)) {
              const turn = session.threadState?.activeTurn;
              if (
                turn?.providerTurn.id !== held.providerTurnId ||
                turn.interrupted ||
                session.stopRequested
              )
                continue;
              yield* sendPrompt(held);
              promptQueue.releasedPromptTurnId = held.providerTurnId;
            }
          }
          yield* handleSessionEvent(event).pipe(
            Effect.ensuring(Effect.sync(() => (promptQueue.releasedPromptTurnId = null))),
          );
        }),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      sessionEventPermit.withPermits(1)(
        Effect.gen(function* () {
          session.runtimeRetired = true;
          const state = session.threadState;
          // Pi ending while nothing is in flight is an idle exit, not a failure.
          const idle =
            state !== null &&
            state.activeTurn === null &&
            session.pendingWake === null &&
            piAsyncRuns.size === 0 &&
            pendingPrompts.size === 0 &&
            !promptQueue.nativeCompacting &&
            !session.registrationInProgress &&
            session.rollbackBarrier === null &&
            session.extensionStatusReset === null &&
            promptQueue.pendingPromptResponsesDrained === null;
          session.closed = true;
          if (promptQueue.pendingPromptResponsesDrained !== null)
            yield* Deferred.fail(
              promptQueue.pendingPromptResponsesDrained,
              protocolError("Pi transport closed while awaiting prompt acknowledgment"),
            );
          if (session.extensionStatusReset !== null)
            yield* Deferred.fail(
              session.extensionStatusReset.ready,
              protocolError("Pi transport closed during status reset"),
            );
          if (session.rollbackBarrier !== null)
            yield* Deferred.fail(
              session.rollbackBarrier,
              protocolError("Pi transport closed during rollback"),
            );
          session.pendingWake = null;
          const turn = state?.activeTurn ?? null;
          const interrupted = turn?.interrupted === true;
          const processFailure =
            turn === null
              ? null
              : (turn.rejectedPromptFailure ??
                turn.failure ??
                turnFailure(turn, Cause.squash(cause), "Pi process exited unexpectedly.", {
                  stage: turn.sawAgentActivity ? "first-request" : "startup",
                  class: "transport_error",
                }));
          if (state !== null && turn !== null) {
            turn.failure = interrupted ? null : processFailure;
            yield* finalizeTurn(state, false);
          } else {
            yield* cancelPendingPrompts(yield* DateTime.now);
          }
          if (session.unsolicitedActivityDetected) {
            yield* updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
            yield* Queue.end(events);
          } else if (session.stopRequested || idle) {
            yield* updateProviderSession("stopped", null);
            yield* Queue.end(events);
          } else {
            yield* updateProviderSession(
              "error",
              interrupted
                ? "Pi process was stopped."
                : (processFailure?.message ??
                    piFailureMessage(
                      "startup",
                      modelInUse(input.modelSelection.model),
                      "Pi process exited unexpectedly.",
                    )),
            );
            yield* Queue.fail(
              events,
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: PI_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
            );
          }
        }),
      ),
    ),
    Effect.forkIn(scope),
  );

  return { handleSessionEvent, eventPump };
}
