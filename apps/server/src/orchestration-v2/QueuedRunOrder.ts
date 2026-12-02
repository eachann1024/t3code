import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

function isOwnerQueuedMessage(
  message: OrchestrationV2ThreadProjection["messages"][number],
): boolean {
  return (
    message.createdBy === "user" &&
    message.creationSource !== "server" &&
    message.creationSource !== "mcp" &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.delegatedCompletion === undefined &&
    message.notification === undefined
  );
}

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const ownerMessageIds = new Set(
    projection.messages.filter(isOwnerQueuedMessage).map((message) => message.id),
  );
  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const ownerRuns = queued.filter((run) => ownerMessageIds.has(run.userMessageId));
  const backgroundQueued = queued.filter((run) => !ownerMessageIds.has(run.userMessageId));
  const completions = backgroundQueued.filter((run) =>
    automaticCompletionMessageIds.has(run.userMessageId),
  );
  const messages = backgroundQueued.filter(
    (run) => !automaticCompletionMessageIds.has(run.userMessageId),
  );
  // Owner messages always go first. Background completions and other non-owner messages each keep
  // their queue order and interleave by request time behind them.
  const ordered: Array<OrchestrationV2Run> = [...ownerRuns];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}
