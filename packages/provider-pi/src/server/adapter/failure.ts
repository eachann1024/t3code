import { type OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
} from "../rpc.ts";
import { type ActivePiTurn } from "./state.ts";

type PiFailureStage = "startup" | "first-request" | "mid-run";

export function piFailureMessage(stage: PiFailureStage, model: string, reason: string): string {
  const safeModel =
    /^[\w][\w./:@+-]{0,255}$/u.test(model) &&
    !model.includes("://") &&
    !/\bsk-[A-Za-z0-9_-]{16,}\b/u.test(model)
      ? model
      : "unknown";
  return `Pi [stage=${stage} model=${safeModel}] ${reason}`;
}

// Pi and provider SDKs wrap the same HTTP status differently. Keep only the status and known reasons.
export function piFailureReason(error: unknown): string | undefined {
  const raw = recordField(error, "cause") ?? error;
  const body = recordField(raw, "error");
  const text = (
    typeof raw === "string"
      ? raw
      : (recordString(body, "message") ??
        recordString(raw, "message") ??
        recordString(error, "detail") ??
        "")
  ).slice(0, 8_192);
  const status =
    recordNumber(raw, "status") ??
    recordNumber(raw, "statusCode") ??
    recordNumber(body, "code") ??
    Number(
      /^\s*([45]\d{2})\b/u.exec(text)?.[1] ??
        /\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?|error)\s*[:=]?\s*\(?([45]\d{2})\b/iu.exec(
          text,
        )?.[1] ??
        /"(?:status(?:Code)?|code)"\s*:\s*"?([45]\d{2})\b/iu.exec(text)?.[1],
    );
  const modelMissing =
    /\b(?:model_not_found|unknown model|no such model|knows no model|no endpoints found)\b|\bmodel\b[^\r\n]{0,160}\b(?:not found|does not exist|not available|not supported)\b/iu.test(
      text,
    ) || recordString(body, "code") === "model_not_found";
  switch (status) {
    case 401:
      return "The provider rejected the credentials (HTTP 401).";
    case 403:
      return "The provider denied access (HTTP 403).";
    case 404:
      return modelMissing
        ? "Model not found at the provider endpoint (HTTP 404)."
        : "The provider endpoint was not found (HTTP 404).";
    case 413:
      return "The request exceeded the provider's size limit (HTTP 413).";
    case 429:
      return "The provider rate limit was reached (HTTP 429).";
  }
  if (Number.isInteger(status) && status >= 400 && status < 600) {
    return `The model provider returned HTTP ${status}.`;
  }
  if (
    recordString(error, "_tag") === "PiRpcTimeoutError" ||
    /\b(?:timed out|timeout|ETIMEDOUT)\b/iu.test(text)
  ) {
    return "The Pi request timed out.";
  }
  if (recordString(error, "reason") === "previous_turn_active") {
    return "The previous Pi turn is still running.";
  }
  if (recordString(error, "detail") === "Pi model IDs must use provider/model format.") {
    return "Pi model IDs must use provider/model format.";
  }
  if (recordString(error, "operation") === "set_model" && modelMissing) {
    return "Model not found in Pi's local catalog.";
  }
  if (modelMissing) return "Model not found at the provider endpoint.";
  if (/\b(?:no API key|missing API key|no credentials|invalid API key)\b/iu.test(text)) {
    return "The model provider's credentials are missing or invalid.";
  }
  if (
    /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|connection error)\b/iu.test(text)
  ) {
    return "Pi could not connect to the model provider.";
  }
  return undefined;
}

export function makeTurnFailure({
  modelInUse,
}: {
  readonly modelInUse: (selectedModel: string) => string;
}) {
  const turnFailure = (
    turn: ActivePiTurn,
    error: unknown,
    fallback: string,
    details: {
      readonly stage?: PiFailureStage;
      readonly class?: OrchestrationV2ProviderFailure["class"];
      readonly retryable?: boolean;
    } = {},
  ) => {
    const reason = piFailureReason(error) ?? fallback;
    const stage = turn.sawModelOutput ? "mid-run" : (details.stage ?? "first-request");
    return {
      ...makeProviderFailure({
        message: piFailureMessage(
          stage,
          turn.reportedModel ?? modelInUse(turn.turnInput.modelSelection.model),
          reason,
        ),
        class: details.class ?? "provider_error",
        retryable: reason.endsWith("(HTTP 413).") ? false : (details.retryable ?? null),
      }),
      ...(stage === "mid-run" ? {} : { startupFailure: true as const }),
    };
  };
  return turnFailure;
}
