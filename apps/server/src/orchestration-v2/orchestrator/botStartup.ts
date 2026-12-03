import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { CommandId, MessageId, type OrchestrationV2Run } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import { isActiveRun } from "../CommandPolicy.ts";
import { isBufferedProviderNotification } from "../NotificationMailbox.ts";
import type * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import {
  BOT_START_RETRY_MESSAGE_PREFIX,
  isBotStartupFailure,
  type BotTurnPolicy,
} from "../BotTurnPolicy.ts";
import { type OrchestratorV2Shape } from "./service.ts";
import { OrchestratorProjectionError } from "./errors.ts";
import type { makeCommandDispatch } from "./commandDispatch.ts";

export function makeBotStartup({
  dispatchWithReceiptEffect,
  getBotTurnPolicy,
  projectionStore,
  selectBotFallback,
  threadDispatch,
}: {
  readonly dispatchWithReceiptEffect: ReturnType<
    typeof makeCommandDispatch
  >["dispatchWithReceiptEffect"];
  readonly getBotTurnPolicy: () => BotTurnPolicy | undefined;
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly selectBotFallback: BotTurnPolicy["selectFallback"];
  readonly threadDispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
}) {
  const retryBotStartup = Effect.fn("Orchestrator.retryBotStartup")(function* (
    run: OrchestrationV2Run,
  ) {
    if (
      getBotTurnPolicy() === undefined ||
      run.userMessageId.startsWith(BOT_START_RETRY_MESSAGE_PREFIX)
    )
      return;
    const threadId = run.threadId;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: [run.userMessageId],
        turnItemRunIds: [run.id],
      },
    );
    if (
      latestExecutedRun(projection.runs)?.id !== run.id ||
      projection.runs.some(isActiveRun) ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      !isBotStartupFailure(latestRootProviderFailure(run, projection.turnItems) ?? undefined) ||
      projection.turnItems.some(
        (item) =>
          item.type !== "user_message" &&
          item.type !== "error" &&
          item.type !== "notification" &&
          item.type !== "handoff" &&
          item.type !== "system_notice",
      ) ||
      (yield* projectionStore.hasRunInterruptRequest(threadId, run.id))
    )
      return;
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    if (message === undefined || isBufferedProviderNotification(message)) return;

    const fallback = yield* selectBotFallback({
      threadId,
      projectId: projection.thread.projectId,
      selection: run.modelSelection,
      preferred: projection.thread.modelSelection,
      startupFailed: true,
    });
    if (
      fallback === null ||
      fallback === "unavailable" ||
      modelSelectionsEqual(fallback, run.modelSelection)
    )
      return;

    yield* dispatchWithReceiptEffect(
      {
        type: "message.dispatch",
        commandId: CommandId.make(`command:bot-start-retry:${run.id}`),
        threadId,
        messageId: MessageId.make(`${BOT_START_RETRY_MESSAGE_PREFIX}${run.id}`),
        text: message.text,
        attachments: message.attachments,
        ...(message.context === undefined ? {} : { context: message.context }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(run.freshContext === true ? { freshContext: true } : {}),
        ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
        modelSelection: fallback,
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        dispatchMode: { type: "start_immediately" },
      },
      [],
      undefined,
      true,
    );
  });

  const recoverBotStartup: OrchestratorV2Shape["recoverBotStartup"] = Effect.fn(
    "Orchestrator.recoverBotStartup",
  )(
    function* (threadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest = latestExecutedRun(runs);
      if (latest?.status === "failed" && runs.some((run) => run.status === "queued")) {
        yield* retryBotStartup(latest);
      }
    },
    (effect, threadId) =>
      threadDispatch
        .withLock(threadId, effect)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  return {
    recoverBotStartup,
    retryBotStartup,
  };
}
