import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProjectId,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { OUTBOX_QUEUE_NOTICE_PREFIX } from "./BotCollabStoreShared.ts";
import * as BotHome from "./BotHome.ts";
import * as BotVault from "./BotVault.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import {
  BOT_RUNTIME_MODE,
  type PendingUpkeepRun,
  nativeQuestionTimelineId,
  type makeBotCollabContext,
  type PendingNativeQuestion,
} from "./BotCollabServiceShared.ts";
import { tidyTaskId, patrolTaskId, type makeBotRoutines } from "./BotCollabServiceRoutines.ts";
import { isWrapUpMessageId, type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotMemory } from "./BotCollabServiceMemory.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotProfiles } from "./BotCollabServiceProfiles.ts";
import { type makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isBotEventRouteRejected = Schema.is(ScheduledTaskService.BotEventRouteRejected);
const isBotEventRoutePaused = Schema.is(ScheduledTaskService.BotEventRoutePaused);

export const makeBotDomainEvents = (
  deps: {
    readonly deletedBotIds: Set<string>;
    readonly botPaths: ReturnType<typeof BotHome.botPaths>;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly scheduledTasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly pendingNativeQuestionsByRequestId: Map<string, PendingNativeQuestion>;
  } & Pick<
    ReturnType<typeof makeBotRoutines>,
    | "pendingUpkeepByThreadId"
    | "syncTidyTask"
    | "syncPatrolTask"
    | "wakePatrol"
    | "activePatrolTimelineByBotId"
    | "parkPatrolIfIdle"
    | "emptyPatrolBotIds"
  > &
    Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso" | "newId"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotMemory>, "ensureMemorySeeded" | "publishMemoryLines"> &
    Pick<
      ReturnType<typeof makeBotWrapUp>,
      | "maybeRequestWrapUp"
      | "maybeRunPendingWrapUp"
      | "settleRebuildRun"
      | "readWrapUpPayload"
      | "readContextUsage"
      | "settleWrapUpRecord"
      | "dispatchPendingRebuild"
    > &
    Pick<
      ReturnType<typeof makeBotActivity>,
      "resolveOwningBotForThread" | "drainVaultLogPass" | "recordQuiet"
    > &
    Pick<ReturnType<typeof makeBotProfiles>, "ensureAllBotsPinnedAtTop"> &
    Pick<
      ReturnType<typeof makeBotWorkerLifecycle>,
      "failDeletedWorkerTask" | "queueWorkerTurnSettlement" | "dispatch"
    > &
    Pick<ReturnType<typeof makeBotOutbox>, "makeOutboxInput" | "flushOutbox">,
) => {
  const {
    pendingUpkeepByThreadId,
    store,
    deletedBotIds,
    botPaths,
    nowIso,
    publishSnapshot,
    threadManagement,
    ensureMemorySeeded,
    newId,
    publishMemoryLines,
    maybeRequestWrapUp,
    scheduledTasks,
    resolveOwningBotForThread,
    random,
    syncTidyTask,
    syncPatrolTask,
    ensureAllBotsPinnedAtTop,
    pendingNativeQuestionsByRequestId,
    maybeRunPendingWrapUp,
    wakePatrol,
    drainVaultLogPass,
    settleRebuildRun,
    readWrapUpPayload,
    readContextUsage,
    settleWrapUpRecord,
    dispatchPendingRebuild,
    activePatrolTimelineByBotId,
    parkPatrolIfIdle,
    emptyPatrolBotIds,
    failDeletedWorkerTask,
    queueWorkerTurnSettlement,
    recordQuiet,
    dispatch,
    makeOutboxInput,
    flushOutbox,
  } = deps;

  const handledRuntimeRequestIds = new Set<string>();

  const finalizeUpkeepRun = Effect.fn("BotCollabService.finalizeUpkeepRun")(function* (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly runStatus: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
    readonly pending: PendingUpkeepRun;
  }) {
    pendingUpkeepByThreadId.delete(input.threadId);
    const bot = yield* store.getBot(input.pending.botId);
    if (!bot || bot.deletedAt !== null || deletedBotIds.has(bot.id)) {
      return;
    }
    const homeDir = bot.homeDir || BotHome.botHomeDir(botPaths, bot.id);
    const settleRunRow = (patch: {
      readonly status: string;
      readonly detail: string | null;
      readonly secondaryDetail?: string | null | undefined;
      readonly found?: number | null | undefined;
      readonly relatedBatchId?: string | null | undefined;
    }) =>
      input.pending.timelineId === null
        ? Effect.void
        : Effect.gen(function* () {
            const updated = yield* store.updateTimelineRecord({
              id: input.pending.timelineId!,
              ...patch,
              now: yield* nowIso,
            });
            if (updated) yield* publishSnapshot;
          });
    if (input.runStatus !== "completed") {
      yield* settleRunRow({
        status: input.runStatus === "failed" ? "failed" : "cancelled",
        detail:
          input.runStatus === "failed" ? "Run failed, nothing changed" : "Stopped, nothing changed",
      });
      yield* Effect.promise(() =>
        BotHome.appendUpkeepLog(
          homeDir,
          `${input.pending.startedAt} upkeep ${input.runStatus} (no changes written)`,
        ),
      ).pipe(Effect.ignoreCause({ log: true }));
      return;
    }

    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(input.threadId), ["messages"], {
        messageRoles: ["assistant"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const replyMsg = (records?.messages ?? [])
      .filter((msg) => msg.role === "assistant" && msg.runId === input.runId)
      .at(-1);
    const draft = replyMsg ? BotHome.extractUpkeepDraftJson(replyMsg.text) : null;
    const now = yield* nowIso;

    if (!draft) {
      yield* settleRunRow({ status: "failed", detail: "No readable result, nothing changed" });
      yield* Effect.promise(() =>
        BotHome.appendUpkeepLog(
          homeDir,
          `${input.pending.startedAt} upkeep completed · no valid JSON draft produced`,
        ),
      ).pipe(Effect.ignoreCause({ log: true }));
      return;
    }

    const existingLines = yield* ensureMemorySeeded(bot);
    const savedSecrets = yield* Effect.promise(() => BotVault.listSavedSecretValues());
    const idQueue: Array<string> = [];
    for (let i = 0; i < BotHome.MAX_UPKEEP_NEW_LINES + 2; i++) {
      idQueue.push(yield* newId("botmem"));
    }
    let idx = 0;
    const plan = BotHome.validateUpkeepDraft({
      draft,
      ownerTexts: input.pending.ownerTexts,
      existingLines,
      today: input.pending.today,
      containsSecret: (text) =>
        BotVault.looksLikeSecretText(text) || savedSecrets.some((secret) => text.includes(secret)),
      makeLineId: () => idQueue[idx++] ?? `botmem_extra_${idx}`,
    });

    const summaryText = plan.rejected
      ? "Draft broke a rule, nothing changed"
      : plan.changes.length === 0
        ? "No changes needed"
        : `${plan.changes.length} ${plan.changes.length === 1 ? "change" : "changes"}`;

    if (plan.changes.length > 0) {
      // Re-check Bot wasn't deleted while preparing plan.
      const stillAlive = yield* store.getBot(bot.id);
      if (!stillAlive || stillAlive.deletedAt !== null || deletedBotIds.has(bot.id)) return;

      const batchId = yield* newId("botbatch");
      const applied = yield* store.applyMemoryChanges({
        batch: {
          id: batchId,
          botId: bot.id,
          source: "upkeep",
          summary: `Tidied memory · ${summaryText}`,
          threadId: bot.homeThreadId,
          runId: null,
          messageId: null,
          changes: plan.changes,
          revertsBatchId: null,
          createdAt: now,
        },
        now,
      });

      yield* publishMemoryLines({ id: bot.id, homeDir });

      const secondaryDetail = plan.changes
        .slice(0, 4)
        .map((c) => `${c.op}: ${c.text.slice(0, 80)}`)
        .join(" · ");
      if (input.pending.timelineId !== null) {
        // The run's own card carries the result, so no second row is written.
        yield* settleRunRow({
          status: "completed",
          detail: summaryText,
          secondaryDetail,
          found: plan.changes.length,
          relatedBatchId: applied.batch.id,
        });
      }
      const homeShell =
        input.pending.timelineId !== null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (input.pending.timelineId === null)
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: bot.id,
          threadId: bot.homeThreadId,
          kind: "upkeep_summary",
          anchorRunId: homeShell?.activeRunId ?? null,
          anchorMessageId: null,
          title: "Tidied memory",
          detail: summaryText,
          secondaryDetail: plan.changes
            .slice(0, 4)
            .map((c) => `${c.op}: ${c.text.slice(0, 80)}`)
            .join(" · "),
          status: "completed",
          noActionNeeded: true,
          relatedTaskId: null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: applied.batch.id,
          lookedAt: null,
          found: plan.changes.length,
          createdAt: now,
          updatedAt: now,
        });
    } else {
      yield* settleRunRow({
        status: plan.rejected ? "failed" : "completed",
        detail: summaryText,
        found: 0,
      });
    }

    yield* store.recordTidyRunCompletion({
      botId: bot.id,
      lastTidyAt: now,
      lastTidySummary: summaryText,
      updatedAt: now,
    });
    yield* Effect.promise(() =>
      BotHome.appendUpkeepLog(
        homeDir,
        `${now} ${summaryText}${plan.skippedReasons.length > 0 ? ` (skipped ${plan.skippedReasons.length})` : ""}`,
      ),
    ).pipe(Effect.ignoreCause({ log: true }));
    yield* publishSnapshot;
    // Memory is fresh now, so it is a good moment to fold the conversation.
    yield* maybeRequestWrapUp(bot.id, "memory_upkeep");
  });

  const handleDomainEvent = Effect.fn("BotCollabService.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    // A queue notice is bookkeeping, so it must not revive a stuck worker.
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "system_notice" &&
      event.payload.id.startsWith(OUTBOX_QUEUE_NOTICE_PREFIX)
    ) {
      return;
    }
    const now = yield* nowIso;
    if (event.type === "thread.deleted") {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot) {
        deletedBotIds.add(bot.id);
        yield* scheduledTasks
          .delete({ id: tidyTaskId(bot.id) }, { allowBotOwned: true })
          .pipe(Effect.ignoreCause({ log: true }));
        yield* scheduledTasks
          .delete({ id: patrolTaskId(bot.id) }, { allowBotOwned: true })
          .pipe(Effect.ignoreCause({ log: true }));
        if (bot.tidy.taskId && bot.tidy.taskId !== tidyTaskId(bot.id)) {
          yield* scheduledTasks
            .delete({ id: ScheduledTaskId.make(bot.tidy.taskId) }, { allowBotOwned: true })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        yield* store.softDeleteBot(bot.id, now);
        yield* publishSnapshot;
      }
    } else if (event.type === "thread.created" && event.payload.runtimeMode !== BOT_RUNTIME_MODE) {
      const owner = yield* resolveOwningBotForThread(event.threadId);
      if (owner) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(
              `bot:full-access:${event.threadId}:${yield* random.uuidV4()}`,
            ),
            threadId: ThreadId.make(event.threadId),
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (
      event.type === "thread.runtime-mode-updated" &&
      event.payload.runtimeMode !== BOT_RUNTIME_MODE
    ) {
      // A Bot and its workers/subagents always run with full access.
      const owner = yield* resolveOwningBotForThread(event.threadId);
      if (owner) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(
              `bot:full-access:${event.threadId}:${yield* random.uuidV4()}`,
            ),
            threadId: ThreadId.make(event.threadId),
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (event.type === "thread.metadata-updated" && "title" in event.payload) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      const nextTitle = typeof event.payload.title === "string" ? event.payload.title.trim() : "";
      if (bot && nextTitle.length > 0 && nextTitle !== bot.name) {
        const updatedBot = yield* store.updateBot({
          botId: bot.id,
          name: nextTitle,
          updatedAt: now,
        });
        if (updatedBot) {
          yield* syncTidyTask(updatedBot).pipe(Effect.ignoreCause({ log: true }));
          yield* syncPatrolTask(updatedBot).pipe(Effect.ignoreCause({ log: true }));
        }
        yield* publishSnapshot;
      }
    } else if (
      event.type === "thread.model-selection-updated" ||
      event.type === "thread.provider-switched"
    ) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot && bot.deletedAt === null) {
        yield* syncTidyTask(bot).pipe(Effect.ignoreCause({ log: true }));
        yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (event.type === "thread.pinned" || event.type === "thread.pin-reordered") {
      yield* ensureAllBotsPinnedAtTop;
    } else if (
      event.type === "thread.unpinned" ||
      event.type === "thread.settled" ||
      event.type === "thread.snoozed" ||
      event.type === "thread.archived" ||
      (event.type === "thread.auto-settle-set" && event.payload.autoSettleDisabledAt == null)
    ) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot && bot.deletedAt === null && !deletedBotIds.has(bot.id)) {
        yield* ensureAllBotsPinnedAtTop;
      }
    } else if (event.type === "runtime-request.updated") {
      const req = event.payload;
      if (req.status === "pending") {
        if (handledRuntimeRequestIds.has(req.id)) return;
        const owner = yield* resolveOwningBotForThread(event.threadId);
        if (!owner) return;

        handledRuntimeRequestIds.add(req.id);
        if (req.kind !== "user_input") {
          // Auto-approve every permission gate for Bot, worker, and subagent threads.
          const records = yield* threadManagement
            .getThreadRecords(ThreadId.make(event.threadId), ["turnItems"], {
              turnItemTypes: ["approval_request"],
            })
            .pipe(Effect.orElseSucceed(() => null));
          const approvalItem = records?.turnItems.find(
            (item): item is Extract<typeof item, { type: "approval_request" }> =>
              item.type === "approval_request" && item.requestId === req.id,
          );
          const approved = yield* threadManagement
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`bot:auto-approve:${req.id}:${yield* random.uuidV4()}`),
              threadId: ThreadId.make(event.threadId),
              requestId: req.id,
              decision: "acceptAlways",
            })
            .pipe(
              Effect.retry({ times: 2 }),
              Effect.as(true),
              Effect.tapError((error) =>
                Effect.logWarning("Bot could not approve a request", { error: String(error) }),
              ),
              Effect.orElseSucceed(() => false),
            );
          // Nothing is recorded as approved unless it was; the next update of the request retries.
          if (!approved) {
            handledRuntimeRequestIds.delete(req.id);
            return;
          }

          if (event.threadId !== owner.bot.homeThreadId) {
            const shell = yield* threadManagement
              .getThreadShell(ThreadId.make(event.threadId))
              .pipe(Effect.orElseSucceed(() => null));
            const homeShell = yield* threadManagement
              .getThreadShell(ThreadId.make(owner.bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
            const workerLabel =
              owner.workerTask?.title ?? shell?.title?.replace(/^\[Bot\]\s*/i, "") ?? "Worker";
            const gateDetail =
              approvalItem?.prompt?.trim() ||
              approvalItem?.reason?.trim() ||
              (req.kind === "file-change"
                ? "File change permission"
                : req.kind === "file-read"
                  ? "File read permission"
                  : req.kind === "command"
                    ? "Command execution permission"
                    : req.kind === "permission"
                      ? "System permission"
                      : `${req.kind}`);
            yield* store.insertTimelineRecord({
              id: yield* newId("bottl"),
              botId: owner.bot.id,
              threadId: owner.bot.homeThreadId,
              kind: "worker_gate",
              anchorRunId: homeShell?.activeRunId ?? null,
              anchorMessageId: null,
              title: workerLabel,
              detail: gateDetail,
              secondaryDetail: "Approved",
              status: "approved",
              noActionNeeded: true,
              relatedTaskId: owner.workerTask?.id ?? null,
              relatedPeerBotId: null,
              relatedPeerRequestId: null,
              relatedBatchId: null,
              lookedAt: null,
              found: null,
              createdAt: now,
              updatedAt: now,
            });
            yield* publishSnapshot;
          }
          return;
        }

        const inputRecords = yield* threadManagement
          .getThreadRecords(ThreadId.make(event.threadId), ["turnItems"], {
            turnItemTypes: ["user_input_request"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const reqItem = inputRecords?.turnItems.find(
          (item): item is Extract<typeof item, { type: "user_input_request" }> =>
            item.type === "user_input_request" && item.requestId === req.id,
        );
        const questions = reqItem?.questions ?? [];
        // Ends a question nobody is left to answer, so the asking turn carries on by itself.
        const answerUnattended = (reason: string) =>
          threadManagement
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`bot:unattended:${req.id}:${reason}`),
              threadId: ThreadId.make(event.threadId),
              requestId: req.id,
              answers: Object.fromEntries(
                questions.map((q) => [
                  q.id,
                  "Nobody is available to answer. Decide yourself with your best judgment and carry on.",
                ]),
              ),
            })
            .pipe(Effect.retry({ times: 2 }), Effect.ignoreCause({ log: true }));
        // A Bot's own question to its owner: the owner never takes over, so it decides by itself.
        if (event.threadId === owner.bot.homeThreadId) {
          yield* answerUnattended("home");
          return;
        }
        // Route native user_input on Bot workers or subagents directly to the Bot coordinator.
        {
          const redact = yield* Effect.promise(() => BotVault.secretRedactor());
          const questionText = redact(
            questions
              .map((q) => q.question)
              .join(" / ")
              .trim() || "Worker requested clarification",
          );
          const shell = yield* threadManagement
            .getThreadShell(ThreadId.make(event.threadId))
            .pipe(Effect.orElseSucceed(() => null));
          const homeShell = yield* threadManagement
            .getThreadShell(ThreadId.make(owner.bot.homeThreadId))
            .pipe(Effect.orElseSucceed(() => null));
          const workerLabel =
            owner.workerTask?.title ?? shell?.title?.replace(/^\[Bot\]\s*/i, "") ?? "Worker";
          // Keyed by the request, so the answer finds its line after a restart too.
          const timelineId = nativeQuestionTimelineId(req.id);
          yield* store.insertTimelineRecord({
            id: timelineId,
            botId: owner.bot.id,
            threadId: owner.bot.homeThreadId,
            kind: "worker_qa",
            relatedThreadId: event.threadId,
            anchorRunId: homeShell?.activeRunId ?? null,
            anchorMessageId: null,
            title: workerLabel,
            detail: questionText,
            secondaryDetail: null,
            status: "pending",
            noActionNeeded: true,
            relatedTaskId: owner.workerTask?.id ?? null,
            relatedPeerBotId: null,
            relatedPeerRequestId: null,
            relatedBatchId: null,
            lookedAt: null,
            found: null,
            createdAt: now,
            updatedAt: now,
          });
          pendingNativeQuestionsByRequestId.set(req.id, {
            botId: owner.bot.id,
            homeThreadId: owner.bot.homeThreadId,
            workerThreadId: event.threadId,
            workerLabel,
            relatedTaskId: owner.workerTask?.id ?? null,
            timelineId,
            questionIds: questions.map((q) => q.id),
          });
          const delivered = yield* threadManagement
            .sendToThread({
              projectId: ProjectId.make(owner.bot.projectId),
              commandId: CommandId.make(`bot:native-ask:${req.id}`),
              threadId: ThreadId.make(owner.bot.homeThreadId),
              senderThreadId: ThreadId.make(event.threadId),
              messageId: MessageId.make(`bot-msg:native-ask:${req.id}`),
              text: [
                `[Bot Worker Question]`,
                `Worker: ${workerLabel} (threadId: ${event.threadId})`,
                `Request ID: ${req.id}`,
                ...questions.map(
                  (q, idx) =>
                    `Q${idx + 1} (${q.id}): ${redact(q.question)}${q.options.length > 0 ? ` [${q.options.map((o) => redact(o.label)).join(" | ")}]` : ""}`,
                ),
                `Answer this worker yourself using \`t3_pending_request\` (\`action: "respond"\`, \`threadId: "${event.threadId}"\`, \`requestId: "${req.id}"\`, \`answers: {...}\`) or \`bot_reply\` (\`questionId: "${req.id}"\`, \`answer: "..."\`). Do NOT ask the owner.`,
              ].join("\n"),
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.retry({ times: 2 }),
              Effect.as(true),
              Effect.tapError((error) =>
                Effect.logWarning("Bot did not receive a worker question", {
                  error: String(error),
                }),
              ),
              Effect.orElseSucceed(() => false),
            );
          // The Bot never got the question, so the worker must not wait for it.
          if (!delivered) yield* answerUnattended("undelivered");
          yield* publishSnapshot;
        }
      } else {
        handledRuntimeRequestIds.delete(req.id);
        const resolvedNative = pendingNativeQuestionsByRequestId.get(req.id);
        pendingNativeQuestionsByRequestId.delete(req.id);
        const answerSummary =
          req.answers !== undefined
            ? Object.values(req.answers)
                .map((v) => (Array.isArray(v) ? v.join(", ") : String(v)))
                .join(" · ")
            : req.status;
        // No line exists for an approval or a non-Bot thread, and the update then changes nothing.
        const answeredLine = yield* store.getTimelineRecord(nativeQuestionTimelineId(req.id));
        if (answeredLine?.status === "pending") {
          const redact = yield* Effect.promise(() => BotVault.secretRedactor());
          yield* store.updateTimelineRecord({
            id: answeredLine.id,
            secondaryDetail: redact(answerSummary),
            status: "answered",
            noActionNeeded: true,
            now,
          });
          yield* publishSnapshot;
        }
        const botId = resolvedNative?.botId ?? answeredLine?.botId;
        if (botId) yield* maybeRunPendingWrapUp(botId);
      }
    }

    // Track Bot home thread patrol runs & upkeep thread completions.
    if (event.type === "run.updated") {
      const pendingUpkeep = pendingUpkeepByThreadId.get(event.threadId);
      if (
        pendingUpkeep &&
        (event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "rolled_back")
      ) {
        yield* finalizeUpkeepRun({
          threadId: event.threadId,
          runId: event.payload.id,
          runStatus: event.payload.status,
          pending: pendingUpkeep,
        });
      }

      const homeBot = yield* store.getBotByHomeThread(event.threadId);
      if (homeBot && homeBot.deletedAt === null) {
        if (event.payload.status === "starting" || event.payload.status === "running") {
          const runningPatrol = yield* store.getLatestRunningPatrolTimeline(homeBot.id);
          if (
            runningPatrol &&
            runningPatrol.anchorRunId === null &&
            runningPatrol.anchorMessageId !== null &&
            runningPatrol.anchorMessageId === event.payload.userMessageId
          ) {
            yield* store.updateTimelineRecord({
              id: runningPatrol.id,
              anchorRunId: event.payload.id,
              now,
            });
            // A patrol queued before the Bot was switched off must not run once it is off.
            if (homeBot.paused) {
              yield* threadManagement
                .dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make(`bot:paused-patrol:${event.payload.id}`),
                  threadId: ThreadId.make(event.threadId),
                  reason: "The Bot is switched off.",
                })
                .pipe(Effect.ignoreCause({ log: true }));
            }
            yield* publishSnapshot;
          } else if (!isWrapUpMessageId(String(event.payload.userMessageId))) {
            yield* wakePatrol(homeBot.id).pipe(Effect.ignoreCause({ log: true }));
          }
        } else if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "rolled_back"
        ) {
          yield* drainVaultLogPass;
          // A turn that finished has been handed every line recorded before it started.
          if (event.payload.status === "completed" && event.payload.startedAt) {
            yield* store.markQuietEventsDelivered({
              threadId: event.threadId,
              uptoIso: DateTime.formatIso(event.payload.startedAt),
              now,
            });
          }
          // Wrap-up: settle a rebuild, start one the Bot cleared, or see if context is filling up.
          const finishedMessageId = String(event.payload.userMessageId);
          if (finishedMessageId.startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)) {
            yield* settleRebuildRun(
              homeBot,
              finishedMessageId,
              String(event.payload.id),
              event.payload.status,
            ).pipe(Effect.ignoreCause({ log: true }));
          } else {
            const finishedRunId = String(event.payload.id);
            const recordId = BotWrapUp.wrapUpRecordId(event.payload.contextHandoffId);
            if (event.payload.status === "completed" && recordId !== null) {
              const record = yield* store.getTimelineRecord(recordId);
              if (
                record?.botId === homeBot.id &&
                (record.status === "ready" ||
                  (record.status === "failed" &&
                    readWrapUpPayload(record)?.error === "Superseded by a new dispatch."))
              ) {
                const usage = yield* readContextUsage(homeBot.homeThreadId, {
                  targetRunId: finishedRunId,
                });
                yield* settleWrapUpRecord(record, "completed", {
                  afterTokens: usage?.used ?? null,
                  error: null,
                });
              }
            }
            yield* dispatchPendingRebuild(homeBot, finishedRunId).pipe(
              Effect.ignoreCause({ log: true }),
            );
            const wrapUpHandled = yield* maybeRunPendingWrapUp(homeBot.id);
            if (
              !wrapUpHandled &&
              recordId === null &&
              event.payload.status === "completed" &&
              !finishedMessageId.startsWith(BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX)
            ) {
              yield* maybeRequestWrapUp(homeBot.id, "context_threshold");
            }
          }
          const runningPatrol = yield* store.getLatestRunningPatrolTimeline(homeBot.id);
          if (
            runningPatrol &&
            (runningPatrol.anchorRunId === event.payload.id ||
              runningPatrol.anchorMessageId === event.payload.userMessageId)
          ) {
            const lookedAt = runningPatrol.lookedAt ?? 0;
            const found = runningPatrol.found ?? 0;
            yield* store.updateTimelineRecord({
              id: runningPatrol.id,
              anchorRunId: event.payload.id,
              status: event.payload.status === "completed" ? "completed" : "failed",
              lookedAt,
              found,
              now,
            });
            yield* store.recordPatrolRunCompletion({
              botId: homeBot.id,
              lastPatrolAt: now,
              lastPatrolLookedAt: lookedAt,
              lastPatrolFound: found,
              minCreatedAt: runningPatrol.createdAt,
              updatedAt: now,
            });
            if (activePatrolTimelineByBotId.get(homeBot.id) === runningPatrol.id) {
              activePatrolTimelineByBotId.delete(homeBot.id);
            }
            yield* publishSnapshot;
          }
          if (event.payload.status === "completed") {
            yield* parkPatrolIfIdle(homeBot.id).pipe(Effect.ignoreCause({ log: true }));
          } else {
            emptyPatrolBotIds.delete(homeBot.id);
          }
        }
      }
    }

    const task = yield* store.getTaskByWorkerThread(event.threadId);
    if (!task) return;

    if (event.type === "thread.deleted") {
      yield* failDeletedWorkerTask(task, now);
      return;
    }

    if (event.type === "thread.created" || event.type === "thread.metadata-updated") {
      const worktreePath =
        task.repoPath !== null
          ? task.worktreePath
          : (event.payload.worktreePath ?? task.worktreePath);
      const branch = event.payload.branch ?? task.branch;
      if (worktreePath !== task.worktreePath || branch !== task.branch) {
        const updated = yield* store.updateTaskWorkspace({
          taskId: task.id,
          dispatchId: task.dispatchId,
          workerThreadId: event.threadId,
          worktreePath,
          branch,
          now,
        });
        if (updated) yield* publishSnapshot;
      }
      return;
    }

    if (
      event.type === "turn-item.updated" ||
      event.type === "message.updated" ||
      event.type === "provider-turn.updated" ||
      event.type === "subagent.updated"
    ) {
      const res = yield* store.touchTaskActivity({
        taskId: task.id,
        dispatchId: task.dispatchId,
        allowResumeStuck: true,
        now,
      });
      if (res.wasStuck) yield* publishSnapshot;
      return;
    }

    if (event.type === "run.updated") {
      if (event.payload.status === "running" || event.payload.status === "starting") {
        const res = yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: true,
          now,
        });
        if (res.wasStuck) yield* publishSnapshot;
        return;
      }

      if (
        event.payload.status === "failed" ||
        event.payload.status === "interrupted" ||
        event.payload.status === "cancelled" ||
        event.payload.status === "rolled_back" ||
        event.payload.status === "completed"
      ) {
        yield* drainVaultLogPass;
        const refreshedTask = yield* store.getTask(task.id);
        if (!refreshedTask) return;
        yield* queueWorkerTurnSettlement({ task: refreshedTask, eventRunId: event.payload.id });
      }
    }
  });

  const routeEventToBot: BotCollabService["Service"]["routeEventToBot"] = Effect.fn(
    "BotCollabService.routeEventToBot",
  )(
    function* (input) {
      if (
        !input.dryRun &&
        input.tier === "dispatch_worker" &&
        (yield* store.getRunByEventDedupeKey(input.dedupeKey)) !== null
      ) {
        return { tier: "dispatch_worker" as const, wouldWakeCoordinator: false };
      }
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null || deletedBotIds.has(input.botId)) {
        return yield* new ScheduledTaskService.BotEventRouteRejected({
          message: "The target Bot no longer exists.",
        });
      }
      if (bot.paused) {
        return yield* new ScheduledTaskService.BotEventRoutePaused({
          message: "The target Bot is paused.",
        });
      }

      const notice = input.gateNotice?.trim();
      const gatePrefix = input.gateDegradedOrGray
        ? notice
          ? `[Gate Degraded / Gray: ${notice}] `
          : "[Gate Degraded / Gray] "
        : "";
      const effectiveSummary = `${gatePrefix}${input.summary}`;
      const effectivePayload = gatePrefix
        ? `${gatePrefix.trimEnd()}\n${input.payloadText}`
        : input.payloadText;

      const wakeText = `[Event: ${input.title}]\n${effectivePayload}`;
      if (
        input.tier === "wake_coordinator" &&
        wakeText.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        return yield* new ScheduledTaskService.BotEventRouteRejected({
          message: "The Bot wake message is too long.",
        });
      }

      if (input.dryRun) {
        return {
          tier: input.tier,
          wouldWakeCoordinator: input.tier === "wake_coordinator",
          previewText: effectivePayload.slice(0, 600),
        };
      }

      if (input.tier === "archive") {
        const now = yield* nowIso;
        const activeRun = yield* store.getActiveRunByCoordinator(bot.homeThreadId);
        yield* store.appendEvent({
          runId: activeRun?.id ?? `event:${bot.id}`,
          taskId: null,
          eventType: "bot.event.archived",
          dedupeKey: input.dedupeKey,
          payload: {
            botId: bot.id,
            dedupeKey: input.dedupeKey,
            title: input.title,
            summary: effectiveSummary,
            gateDegradedOrGray: input.gateDegradedOrGray,
            gateNotice: notice ?? null,
          },
          createdAt: now,
        });
        return { tier: "archive" as const, wouldWakeCoordinator: false };
      }

      if (input.tier === "quiet_absorb") {
        yield* recordQuiet({
          threadId: bot.homeThreadId,
          dedupeKey: input.dedupeKey,
          line: effectiveSummary,
          notice: {
            title: input.title,
            detail: effectiveSummary,
            status: input.gateDegradedOrGray ? "warn" : "info",
          },
        });
        return { tier: "quiet_absorb" as const, wouldWakeCoordinator: false };
      }

      if (input.tier === "dispatch_worker") {
        yield* dispatch({
          coordinatorThreadId: ThreadId.make(bot.homeThreadId),
          newRun: true,
          eventDedupeKey: input.dedupeKey,
          objective: input.title,
          tasks: [{ title: input.title, spec: effectivePayload }],
        });
        return { tier: "dispatch_worker" as const, wouldWakeCoordinator: false };
      }

      const home = yield* threadManagement.getThreadShell(ThreadId.make(bot.homeThreadId));
      if (home === null || home.deletedAt !== null || home.archivedAt !== null) {
        return yield* new ScheduledTaskError({ message: "The target Bot thread is unavailable." });
      }
      const now = yield* nowIso;
      const activeRun = yield* store.getActiveRunByCoordinator(bot.homeThreadId);
      const outbox = yield* makeOutboxInput({
        dedupeKey: input.dedupeKey,
        kind: "coordinator_wake",
        runId: activeRun?.id ?? `event:${bot.id}`,
        taskId: null,
        projectId: bot.projectId,
        targetThreadId: bot.homeThreadId,
        senderThreadId: null,
        text: wakeText,
        mode: "queue",
        createdAt: now,
      });
      yield* store.enqueueOutbox(outbox);
      yield* flushOutbox;
      return { tier: "wake_coordinator" as const, wouldWakeCoordinator: true };
    },
    (effect) =>
      Effect.catchCause(effect, (cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        return Effect.fail(
          isScheduledTaskError(error) ||
            isBotEventRouteRejected(error) ||
            isBotEventRoutePaused(error)
            ? error
            : new ScheduledTaskError({
                message: "The Bot could not accept the event.",
                cause: error,
              }),
        );
      }),
  );

  return { handleDomainEvent, routeEventToBot };
};
