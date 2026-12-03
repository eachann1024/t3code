import { type OrchestrationV2ProviderTurn, type TurnTokenUsage } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type AcpAdapterV2Flavor } from "./types.ts";

// Grok summaries can trail hydrated tools by over two seconds; shorter waits split the wake.
export const ACP_DEFERRED_FINALIZE_DEBOUNCE: Duration.Input = "3000 millis";
// A model can stay silent this long before the first token of a reply the agent started itself.
export const ACP_OPEN_REPLY_QUIET_LIMIT: Duration.Input = "2 minutes";
const ACP_BUSY_PROMPT_RETRY_INTERVAL: Duration.Input = "1 second";
// Agents such as omp advertise a loaded session's commands shortly after answering session/load.
export const ACP_LOADED_COMMANDS_WAIT: Duration.Input = "2 seconds";
export const ACP_PROMPT_INACTIVITY_SLICE_MILLIS = 60_000;
export const ACP_HOST_SLEEP_TOLERANCE_MILLIS = 10_000;

// pi-agent-core agents (oh-my-pi) end a turn while background work runs and reject
// prompts until it finishes; the prompt is resent rather than failing the turn.
function isAgentBusyPromptError(error: EffectAcpErrors.AcpError): boolean {
  return (
    error._tag === "AcpRequestError" && error.errorMessage.startsWith("Agent is already processing")
  );
}

export type AcpAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
>[number];

export function formatAcpAppContextEntry(entry: AcpAppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}

export function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seen: ReadonlyMap<string, string> | undefined,
  isNativeSlashCommand: boolean,
): ReadonlyArray<AcpAppContextEntry> {
  if (isNativeSlashCommand || appContext === undefined || appContext.length === 0) return [];
  return appContext.filter((entry) => seen?.get(entry.key) !== entry.text);
}

export function mergeAcpAppContext(
  base: ReadonlyMap<string, string> | undefined,
  entries: ReadonlyArray<AcpAppContextEntry>,
): ReadonlyMap<string, string> {
  const merged = new Map(base);
  for (const entry of entries) {
    merged.set(entry.key, entry.text);
  }
  return merged;
}

export function sendPromptWhenIdle<A>(
  turn: { readonly interrupted: boolean; readonly finalized: boolean },
  prompt: () => Effect.Effect<A, EffectAcpErrors.AcpError>,
  superseded: () => boolean = () => false,
): Effect.Effect<A, EffectAcpErrors.AcpError> {
  // A Stop or a prompt-steer can land during the wait, so both are rechecked before each resend.
  const stopped = () => turn.interrupted || turn.finalized || superseded();
  return prompt().pipe(
    Effect.catchIf(
      (error) => isAgentBusyPromptError(error) && !stopped(),
      (error) =>
        Effect.sleep(ACP_BUSY_PROMPT_RETRY_INTERVAL).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              stopped() ? Effect.fail(error) : sendPromptWhenIdle(turn, prompt, superseded),
            ),
          ),
        ),
    ),
  );
}

// Output of the running prompt. Session metadata and unknown updates do not reset its timeout.
export const ACP_PROMPT_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_output_chunk",
  "terminal_update",
  "plan",
  "plan_update",
  "plan_removed",
  "compaction_update",
  "compaction_summary_chunk",
]);

/** A prompt-steered turn spans several prompts, each reporting its own usage. */
export function addAcpUsage(
  total: EffectAcpSchema.Usage | undefined,
  usage: EffectAcpSchema.Usage | null | undefined,
): EffectAcpSchema.Usage | undefined {
  if (usage == null) return total;
  if (total === undefined) return usage;
  const optional = (left: number | null | undefined, right: number | null | undefined) =>
    left == null && right == null ? {} : { value: (left ?? 0) + (right ?? 0) };
  const thought = optional(total.thoughtTokens, usage.thoughtTokens);
  const cachedRead = optional(total.cachedReadTokens, usage.cachedReadTokens);
  const cachedWrite = optional(total.cachedWriteTokens, usage.cachedWriteTokens);
  return {
    totalTokens: total.totalTokens + usage.totalTokens,
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    ...("value" in thought ? { thoughtTokens: thought.value } : {}),
    ...("value" in cachedRead ? { cachedReadTokens: cachedRead.value } : {}),
    ...("value" in cachedWrite ? { cachedWriteTokens: cachedWrite.value } : {}),
  };
}

/**
 * Maps one per-turn usage sample (flavors with reportsPerTurnPromptUsage)
 * directly onto TurnTokenUsage: the response's counters already cover exactly
 * this prompt.
 */
export function acpPerTurnPromptUsage(
  usage: EffectAcpSchema.Usage | null | undefined,
  hasSubagents: boolean,
  terminalStatus: OrchestrationV2ProviderTurn["status"],
  geminiUsage = false,
): TurnTokenUsage {
  if (usage == null) {
    return { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents };
  }
  const inputTokens = geminiUsage
    ? usage.inputTokens + (usage.cachedReadTokens ?? 0)
    : usage.inputTokens;
  const outputTokens = usage.outputTokens;
  // TurnTokenUsage contract: input includes cache read + write and reasoning
  // is a subset of output, so clamp counters that exceed their parent and
  // drop the ones the agent left unset. Cache writes are capped at whatever
  // cache reads leave of input, so the pair cannot exceed it.
  const clampSubset = (value: number | null | undefined, parent: number) =>
    value == null ? undefined : Math.min(value, parent);
  const cachedInputTokens = clampSubset(usage.cachedReadTokens, inputTokens);
  const cacheCreationTokens = clampSubset(
    usage.cachedWriteTokens,
    inputTokens - (cachedInputTokens ?? 0),
  );
  const reasoningTokens = clampSubset(usage.thoughtTokens, outputTokens);
  return {
    usageScope: "main_agent",
    usageStatus: terminalStatus === "completed" ? "complete" : "partial",
    hasSubagents,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

export const STEER_DELIVERY_BOUND = "2 seconds";

export function isCompactionMessage(
  message: ProviderAdapter.ProviderAdapterV2TurnMessage,
): boolean {
  return message.text.trim() === "/compact" && message.attachments.length === 0;
}

/** `/compact`, optionally followed by preservation instructions that some agents accept. */
export function isCompactCommand(message: ProviderAdapter.ProviderAdapterV2TurnMessage): boolean {
  return /^\/compact(?:\s|$)/.test(message.text.trim()) && message.attachments.length === 0;
}

/** Stop reasons where the agent ended without finishing. ACP asks clients to show refusals. */
export function acpUnfinishedStopMessage(
  stopReason: EffectAcpSchema.StopReason | null | undefined,
): string | undefined {
  switch (stopReason) {
    case "refusal":
      return "The agent refused this request. The agent's next turn won't include this message or its reply.";
    case "max_tokens":
      return "The agent stopped because its reply reached the output token limit.";
    case "max_turn_requests":
      return "The agent stopped because it reached its request limit for this turn.";
    default:
      return undefined;
  }
}

export const PROMPT_OUTCOME_CHECK_TIMEOUT = Duration.seconds(5);

export type PromptOutcomeCheck = Effect.Success<
  ReturnType<NonNullable<AcpAdapterV2Flavor["watchPromptOutcome"]>>
>;
