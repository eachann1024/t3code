import {
  type ChatAttachment,
  isOrchestrationV2WorkActive,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { visibleConversationItems } from "../ContextHandoffService.ts";
import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import * as BotWrapUp from "../../bot-collab/BotWrapUp.ts";
import { type BotCollabStore } from "../../bot-collab/BotCollabStore.ts";
import { botWrapUpFitsBudget } from "../ContextHandoffDelivery.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import { type ProviderAdapterRegistryV2 } from "../ProviderAdapterRegistry.ts";
import { type ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { OrchestratorDispatchError } from "./errors.ts";
import { conversationProviderThread, isHandoffSourceRun } from "./contextHistory.ts";
import type { makeCommandEvents } from "./commandEvents.ts";
import type { makeCommandProjection } from "./commandProjection.ts";
import type { makeRunWaits } from "./runWaits.ts";

export function makeRunLaunch({
  botStore,
  handoffTokenCap,
  idAllocator,
  mapDispatchError,
  projectionStore,
  providerAdapters,
  providerSessions,
  readInheritedItems,
  sessionHasBackgroundWork,
}: {
  readonly botStore: Option.Option<BotCollabStore["Service"]>;
  readonly handoffTokenCap: number;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly mapDispatchError: ReturnType<typeof makeCommandEvents>["mapDispatchError"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly providerAdapters: ProviderAdapterRegistryV2["Service"];
  readonly providerSessions: ProviderSessionManagerV2["Service"];
  readonly readInheritedItems: ReturnType<typeof makeCommandProjection>["readInheritedItems"];
  readonly sessionHasBackgroundWork: ReturnType<typeof makeRunWaits>["sessionHasBackgroundWork"];
}) {
  const botFallbackNotice = (
    runId: RunId,
    item: OrchestrationV2TurnItem,
    selection: ModelSelection,
  ): OrchestrationV2TurnItem => ({
    id: idAllocator.derive.runSignalTurnItem({ runId, signal: "bot-model-fallback" }),
    threadId: item.threadId,
    runId,
    nodeId: item.nodeId,
    providerThreadId: item.providerThreadId ?? null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: item.ordinal + 1,
    type: "system_notice",
    level: "info",
    title: "Bot model fallback",
    message: `Bot switched to ${selection.model} (${selection.instanceId}) because its selected model was unavailable.`,
    status: "completed",
    startedAt: item.updatedAt,
    completedAt: item.updatedAt,
    updatedAt: item.updatedAt,
  });

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const prepareBotWrapUpHandoff = Effect.fn("Orchestrator.prepareBotWrapUpHandoff")(
    function* (
      projection: OrchestrationV2ThreadProjection,
      message: Pick<
        OrchestrationV2ConversationMessage,
        "text" | "attachments" | "context" | "scheduledTaskId"
      >,
      messageId: string,
      modelSelection: ModelSelection,
      runId: RunId,
      ordinal: number,
      now: DateTime.Utc,
    ) {
      // Any real turn takes a ready fold: the owner's message, a worker's wake-up, a message from
      // another Bot. The wrap-up's own prompts, a running turn, a slash command and a scheduled
      // side conversation do not.
      if (
        Option.isNone(botStore) ||
        message.scheduledTaskId !== undefined ||
        messageId.startsWith(BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX) ||
        messageId.startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX) ||
        isSlashCommand(message) ||
        projection.runs.some(
          (run) =>
            run.id !== runId &&
            (run.status === "starting" || run.status === "running" || run.status === "waiting"),
        ) ||
        projection.contextTransfers.some((transfer) => transfer.status === "pending") ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      )
        return null;
      const threadId = projection.thread.id;
      const record = yield* botStore.value.getReadyWrapUpForThread(threadId);
      if (record === null) return null;
      const payload = BotWrapUp.readWrapUpPayload(record.detail);
      const boundary = contextBoundaryOrdinal(projection);
      // A record the conversation moved past can never apply; retire it so a new one replaces it.
      const retire = (reason: string) =>
        botStore.value
          .discardReadyWrapUp({ recordId: record.id, reason, now: DateTime.formatIso(now) })
          .pipe(Effect.as(null));
      if (!payload?.throughOrdinal || boundary > payload.throughOrdinal) {
        return yield* retire("Obsolete: the conversation was rebuilt first");
      }
      const active = conversationProviderThread(projection);
      if (
        active === undefined ||
        active.providerSessionId === null ||
        active.providerInstanceId !== modelSelection.instanceId ||
        (active.goal != null && active.goal.status !== "complete") ||
        (active.pendingBackgroundTasks?.length ?? 0) > 0 ||
        projection.subagents.some((task) => isOrchestrationV2WorkActive(task.status))
      )
        return null;
      const session = yield* providerSessions
        .get(active.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const runtime = Option.getOrUndefined(session);
      const providerSession =
        runtime?.providerSession ??
        projection.providerSessions.find((candidate) => candidate.id === active.providerSessionId);
      const capabilities = providerSession?.capabilities.context;
      if (!capabilities?.canConsumeHandoffSummaries || !capabilities.acceptsSyntheticUserContext)
        return null;
      if (
        providerSession !== undefined &&
        (yield* sessionHasBackgroundWork(providerSession, projection.providerThreads))
      )
        return null;

      const { runs, attempts } = yield* projectionStore.getThreadRecords(threadId, [
        "runs",
        "attempts",
      ]);
      const eligible = runs.filter(
        (run) => run.ordinal >= boundary && run.ordinal < ordinal && isHandoffSourceRun(run),
      );
      if (!eligible.some((run) => run.ordinal === payload.throughOrdinal)) {
        return yield* retire("Obsolete: its last turn is no longer part of the conversation");
      }
      const folded = new Set<string>([
        ...payload.cards.flatMap((card) => card.runIds),
        ...(payload.looseRuns?.runIds ?? []),
      ]);
      const kept = eligible.filter((run) => !folded.has(run.id)).map((run) => run.id);
      if (folded.size === 0 || eligible.length - kept.length !== folded.size) {
        return yield* retire("Obsolete: the folded turns changed");
      }
      // The message that starts this turn is sent whole as the prompt, never folded away.
      if (eligible.some((run) => folded.has(run.id) && run.userMessageId === messageId))
        return null;
      const records = yield* projectionStore.getThreadRecords(threadId, ["turnItems", "messages"], {
        turnItemRunIds: [
          ...kept,
          ...(boundary === 0 && projection.thread.historyOrigin === "v1_import" ? [null] : []),
        ],
        messageRunIds: kept,
      });
      const inherited = boundary === 0 ? yield* readInheritedItems(projection.thread) : [];
      const visible = [
        ...inherited,
        ...visibleConversationItems({ runs, attempts }, records.turnItems),
      ];
      const handoff: OrchestrationV2ContextHandoff = {
        id: BotWrapUp.wrapUpHandoffId(record.id, runId),
        threadId,
        targetRunId: runId,
        fromProviderThreadIds: [active.id],
        toProviderThreadId: active.id,
        coveredRunOrdinals: {
          from: Math.max(1, boundary),
          to: eligible.at(-1)?.ordinal ?? payload.throughOrdinal,
        },
        strategy: "bot_wrap_up",
        status: "ready",
        summaryMessageId: null,
        summaryText: BotWrapUp.renderFoldedItemContext(payload, visible, records.messages),
        createdByProviderInstanceId: null,
        createdAt: now,
        updatedAt: now,
      };
      const budget = handoffBudget({
        tokenCap: handoffTokenCap,
        userText: BotWrapUp.wrapUpUserText(message),
        attachments: message.attachments,
        providerThread: { contextUsage: null },
        nativeContextEstimate: 0,
        modelContextWindow:
          runtime?.getModelContextWindow?.(modelSelection, runtime.providerSession.cwd) ??
          active.contextUsage?.maxTokens ??
          void 0,
      });
      if (!botWrapUpFitsBudget(handoff, budget)) return null;
      const latest = yield* botStore.value.getReadyWrapUpForThread(threadId);
      return latest?.id === record.id ? handoff : null;
    },
    (effect, projection) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("could not prepare Bot wrap-up handoff", {
            threadId: projection.thread.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  return {
    botFallbackNotice,
    ensureGoalCommandSupported,
    goalDriverFor,
    prepareBotWrapUpHandoff,
    providerSessionIdFor,
  };
}
