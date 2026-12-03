import type {
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderFailure,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

export const BOT_START_RETRY_MESSAGE_PREFIX = "bot-msg:start-retry:";

export function isModelUnavailableFailure(message: string): boolean {
  return /knows no model|model[_ -]?(?:not[_ -]?found|unavailable)|(?:unknown|invalid|unsupported) model|model .* (?:not found|does not exist|is unavailable)/i.test(
    message,
  );
}

export function isBotStartupFailure(failure: OrchestrationV2ProviderFailure | undefined): boolean {
  if (failure?.class !== "provider_error") return false;
  return (
    isModelUnavailableFailure(`${failure.code ?? ""} ${failure.message}`) ||
    (failure.retryable !== false &&
      (failure.startupFailure === true ||
        /provider could not start this turn/i.test(failure.message)))
  );
}

export interface BotTurnPolicy {
  readonly selectFallback: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly startupFailed?: boolean;
    readonly preferred?: ModelSelection;
  }) => Effect.Effect<ModelSelection | "unavailable" | null>;
  readonly prepareWakes: (
    messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "id" | "text" | "senderThreadId">
    >,
  ) => Effect.Effect<ReadonlyMap<OrchestrationV2ConversationMessage["id"], string>>;
}

export function mergeBotWakeText(sections: ReadonlyArray<string>): string {
  const seen = new Set<string>();
  const shared = new Set<string>();
  const bodies = sections.map((section) =>
    section
      .split("\n")
      .flatMap((line) => {
        const reread =
          /^Nothing has moved since it was marked stuck\. Read thread (.+), then take it over with (.+)$/u.exec(
            line,
          );
        if (reread) {
          shared.add(
            `For stuck workers, read the linked thread, then take it over with ${reread[2]}`,
          );
          return [`Thread: ${reread[1]}`];
        }
        const failedRead = /^Read thread (.+) to see why before you decide what to do\.$/u.exec(
          line,
        );
        if (failedRead) {
          shared.add("Review the linked thread before deciding what to do about a worker failure.");
          return [`Thread: ${failedRead[1]}`];
        }
        if (
          !/^(?:Optional actions:|- (?:Narrow the rest|Stop this worker|If this is real progress)|Read thread )/i.test(
            line,
          )
        )
          return [line];
        if (seen.has(line)) return [];
        seen.add(line);
        return [line];
      })
      .join("\n")
      .trim(),
  );
  return [...bodies, ...shared].join("\n\n");
}

export function isBotWake(
  message: OrchestrationV2ConversationMessage | undefined,
): message is OrchestrationV2ConversationMessage {
  return (
    message?.createdBy === "agent" &&
    message.creationSource === "mcp" &&
    /^bot-msg:(?:wake|native-ask|peer-wake|peer-reply):/u.test(message.id) &&
    message.attachments.length === 0
  );
}
