import { CommandId, MessageId, ProjectId, ThreadId, type ModelSelection } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { isModelUnavailableFailure } from "../orchestration-v2/BotTurnPolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ServerConfig from "../config.ts";
import * as BotHome from "./BotHome.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import type { BotRecord } from "./types.ts";
import {
  makeBotCollabError,
  fileFailure,
  itemWorkerTaskIds,
  ACTIVE_TASK_STATUSES,
  withKeyedLock,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { isWrapUpMessageId } from "./BotCollabServiceWrapUp.ts";
import {
  workerModelKey,
  formatWorkerModelLabel,
  extractErrorMessageChain,
  classifyRetryableModelError,
  type makeBotWorkerModels,
} from "./BotCollabServiceWorkerModels.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";

export const makeBotQuickAsk = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly textGenerationOption: Option.Option<TextGeneration.TextGeneration["Service"]>;
    readonly pathService: Path.Path;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
    readonly fs: FileSystem.FileSystem;
  } & Pick<ReturnType<typeof makeBotCollabContext>, "newId" | "store" | "nowIso" | "ensureHome"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotWorkerModels>, "selectBotFallback" | "modelUnavailableReason"> &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet">,
) => {
  const {
    threadManagement,
    newId,
    store,
    textGenerationOption,
    nowIso,
    publishSnapshot,
    ensureHome,
    selectBotFallback,
    pathService,
    serverConfig,
    fs,
    recordQuiet,
    modelUnavailableReason,
  } = deps;

  const QuickAskStructuredOutput = Schema.Struct({
    answer: Schema.String,
    needsMainBot: Schema.optional(Schema.Boolean),
  });

  const queueOwnerFollowUpToMainBot = Effect.fn("BotCollabService.queueOwnerFollowUpToMainBot")(
    function* (input: {
      readonly bot: BotRecord;
      readonly prompt: string;
      readonly quickAnswer: string;
      readonly askId: string;
    }) {
      const text = [
        "[Bot Owner Follow-up]",
        "The owner sent this message while you were busy:",
        input.prompt,
        "",
        "You already gave them this immediate brief reply:",
        input.quickAnswer,
        "",
        "Now carry out their request directly. Do not repeat the acknowledgement above.",
      ].join("\n");
      yield* threadManagement
        .sendToThread({
          projectId: ProjectId.make(input.bot.projectId),
          commandId: CommandId.make(yield* newId("botcmd")),
          threadId: ThreadId.make(input.bot.homeThreadId),
          messageId: MessageId.make(yield* newId("botmsg")),
          text,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError((err) =>
            makeBotCollabError("invalid_state", `Failed to queue follow-up to main bot: ${err}`),
          ),
        );
    },
  );

  const quickAsk: BotCollabService["Service"]["quickAsk"] = Effect.fn("BotCollabService.quickAsk")(
    function* (input) {
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
      }
      if (Option.isNone(textGenerationOption)) {
        return yield* makeBotCollabError(
          "invalid_state",
          "Text generation is unavailable for quick ask.",
        );
      }
      const homeThreadId = ThreadId.make(bot.homeThreadId);
      const shell = yield* threadManagement
        .getThreadShell(homeThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Bot home thread ${bot.homeThreadId} was not found.`,
        );
      }

      const askId = yield* newId("botqa");
      const createdAt = yield* nowIso;
      yield* store.insertTimelineRecord({
        id: askId,
        botId: bot.id,
        threadId: bot.homeThreadId,
        kind: "quick_ask",
        anchorRunId: null,
        anchorMessageId: null,
        title: input.prompt,
        detail: null,
        secondaryDetail: null,
        status: "loading",
        noActionNeeded: true,
        relatedTaskId: null,
        relatedPeerBotId: null,
        relatedPeerRequestId: null,
        relatedBatchId: null,
        lookedAt: null,
        found: null,
        createdAt,
        updatedAt: createdAt,
      });
      yield* publishSnapshot;

      let timelineSettled = false;
      const markQuickAskErrorIfUnsettled = Effect.fnUntraced(
        function* (detail: string) {
          if (timelineSettled) return;
          timelineSettled = true;
          yield* store.updateTimelineRecord({
            id: askId,
            status: "error",
            detail,
            now: yield* nowIso,
          });
          yield* publishSnapshot;
        },
        (effect) => Effect.ignore(effect),
      );

      return yield* Effect.gen(function* () {
        const ensured = yield* ensureHome(bot);
        const files = yield* Effect.tryPromise({
          try: () => BotHome.readBotFiles(ensured.homeDir),
          catch: fileFailure("read"),
        });
        const [memoryLines, items, tasks, records, unreadQuietEvents, storeSnapshot] =
          yield* Effect.all([
            store.listMemoryLines(bot.id),
            store.listItemsByBot(bot.id),
            store.listTasksByCoordinator(bot.homeThreadId),
            threadManagement
              .getThreadRecords(homeThreadId, ["runs", "messages"], { latestRunLimit: 24 })
              .pipe(Effect.orElseSucceed(() => null)),
            store.listUndeliveredQuietEvents(bot.homeThreadId),
            store.getSnapshot({ coordinatorThreadId: bot.homeThreadId }),
          ]);

        const recentQuickAsks = storeSnapshot.timelineRecords
          .filter(
            (row) =>
              row.kind === "quick_ask" &&
              row.id !== askId &&
              (row.status === "done" || row.status === "escalated") &&
              row.detail !== null &&
              row.detail.trim().length > 0,
          )
          .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
          .slice(-4)
          .map((row) => ({
            prompt: row.title,
            answer: row.detail ?? "",
            escalated: row.status === "escalated",
          }));

        const activeItems = items
          .filter((item) => item.state !== "done" && item.state !== "dropped")
          .map((item) => ({
            number: item.number,
            state: item.state,
            title: item.title,
            workerLabel: item.assigneeLabel,
          }));
        const itemNumberByTaskId = new Map<string, number>();
        for (const item of items) {
          for (const taskId of itemWorkerTaskIds(item)) {
            itemNumberByTaskId.set(taskId, item.number);
          }
        }
        const activeTasks = tasks
          .filter((task) => ACTIVE_TASK_STATUSES.has(task.status))
          .map((task) => ({
            title: task.title,
            status: task.status,
            itemNumber: itemNumberByTaskId.get(task.id) ?? null,
          }));

        const completedRuns = (records?.runs ?? [])
          .filter(
            (run) =>
              run.status === "completed" &&
              !isWrapUpMessageId(String(run.userMessageId)) &&
              !String(run.userMessageId).startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX),
          )
          .toSorted((a, b) => a.ordinal - b.ordinal)
          .slice(-6);
        const messagesByRunId = new Map<
          string,
          Array<{ readonly role: string; readonly text: string }>
        >();
        for (const msg of records?.messages ?? []) {
          if (msg.runId === null) continue;
          const key = String(msg.runId);
          const list = messagesByRunId.get(key) ?? [];
          list.push({ role: msg.role, text: msg.text });
          messagesByRunId.set(key, list);
        }
        const recentTurns = completedRuns.map((run) => {
          const msgs = messagesByRunId.get(String(run.id)) ?? [];
          const userText = msgs
            .filter((m) => m.role === "user")
            .map((m) => m.text)
            .join("\n");
          const assistantText = msgs
            .filter((m) => m.role === "assistant")
            .map((m) => m.text)
            .join("\n");
          return { userText, assistantText };
        });

        const snapshotAt = yield* nowIso;
        const snapshot = BotHome.buildQuickAskContextSnapshot({
          botName: bot.name,
          snapshotAt,
          mainSessionRunning: shell.activeRunId !== null,
          soul: files.soul,
          memoryLines,
          activeItems,
          activeTasks,
          recentTurns,
          unreadQuietEvents,
          recentQuickAsks,
        });

        const projectId = ProjectId.make(bot.projectId);
        const requested = bot.workerModelSelection ?? shell.modelSelection;
        const chooseFallback = (selection: ModelSelection, startupFailed: boolean) =>
          selectBotFallback({
            bot,
            projectId,
            selection,
            startupFailed,
            requireTextGeneration: true,
            ...(startupFailed ? { excluded: [workerModelKey(requested)] } : {}),
          });
        const primary = (yield* chooseFallback(requested, false)) ?? requested;
        const cwd = pathService.join(serverConfig.stateDir, "bot-collab", "quick-ask-cwd");
        yield* fs
          .makeDirectory(cwd, { recursive: true })
          .pipe(Effect.mapError(fileFailure("create")));
        const fullPrompt = [
          snapshot,
          "",
          "Owner's quick question:",
          input.prompt,
          "",
          "Reply concisely in first person in the Bot's voice (matching SOUL and the owner's language), like a responsive teammate chatting directly in the same dialog.",
          '- If the owner is asking a read-only question, status check, or clarification answerable from the snapshot: answer directly and set "needsMainBot": false.',
          '- If the owner is asking you to DO something that requires tools/execution (edit files, run commands, log in, inspect live files/terminal, change or cancel ongoing work, dispatch workers, save memory): STILL reply naturally in one short friendly sentence first acknowledging what you\'ll do right after the current step finishes, and set "needsMainBot": true.',
          'Return ONLY JSON: {"answer": "...", "needsMainBot": false} (or true). Do not include Markdown fences or commentary.',
        ].join("\n");

        let lastErrorSummary: string | null = null;
        const announceFallback = (selection: ModelSelection) => {
          const line = `Quick ask switched to ${formatWorkerModelLabel(selection)}.`;
          return recordQuiet({
            threadId: bot.homeThreadId,
            dedupeKey: `quick-ask-model:${askId}:${workerModelKey(selection)}`,
            line,
            notice: { title: line, status: "info" },
          });
        };
        const generate = (modelSelection: ModelSelection) =>
          textGenerationOption.value
            .generateStructured(
              {
                cwd,
                prompt: fullPrompt,
                outputSchema: QuickAskStructuredOutput,
                modelSelection,
                projectId,
              },
              { allowModelFallback: false },
            )
            .pipe(Effect.result);
        const generated = yield* Effect.gen(function* () {
          const unavailable = yield* modelUnavailableReason(projectId, primary, true);
          if (unavailable !== null) {
            lastErrorSummary = unavailable;
            return null;
          }
          let selection = primary;
          if (!modelSelectionsEqual(selection, requested)) yield* announceFallback(selection);
          let result = yield* generate(selection);
          if (Result.isFailure(result)) {
            const error = extractErrorMessageChain(result.failure);
            if (
              classifyRetryableModelError(error) !== null ||
              /provider could not start this turn/i.test(error) ||
              isModelUnavailableFailure(error)
            ) {
              const fallback = yield* chooseFallback(selection, true);
              if (fallback !== null) {
                selection = fallback;
                yield* announceFallback(selection);
                result = yield* generate(selection);
              }
            }
          }
          if (Result.isFailure(result)) {
            lastErrorSummary = extractErrorMessageChain(result.failure).slice(0, 200);
            return null;
          }
          const answer = result.success.answer.trim();
          if (answer.length === 0) {
            lastErrorSummary = "model returned an empty answer";
            return null;
          }
          return {
            answer,
            needsMainBot: result.success.needsMainBot === true,
            modelLabel: selection.model,
          };
        }).pipe(
          Effect.timeout(Duration.seconds(60)),
          Effect.catchCause((cause) =>
            Effect.logWarning("bot quick ask failed", { botId: bot.id, cause }).pipe(
              Effect.as(null),
            ),
          ),
        );

        if (generated === null) {
          const errorMessage = lastErrorSummary
            ? `Quick ask could not generate an answer right now: ${lastErrorSummary}`
            : "Quick ask could not generate an answer right now.";
          timelineSettled = true;
          yield* store.updateTimelineRecord({
            id: askId,
            status: "error",
            detail: errorMessage,
            now: yield* nowIso,
          });
          yield* publishSnapshot;
          return yield* makeBotCollabError("invalid_state", errorMessage);
        }

        const shouldEscalate = generated.needsMainBot && input.autoEscalate !== false;
        let escalated = false;
        if (shouldEscalate) {
          escalated = yield* queueOwnerFollowUpToMainBot({
            bot,
            prompt: input.prompt,
            quickAnswer: generated.answer,
            askId,
          }).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to auto-escalate quick ask to main bot", {
                botId: bot.id,
                askId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        }

        const summarySynced = escalated
          ? true
          : yield* recordQuiet({
              threadId: bot.homeThreadId,
              dedupeKey: `quick-ask:${askId}`,
              line: BotHome.formatQuickAskDigestLine({
                question: input.prompt,
                answer: generated.answer,
              }),
            }).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to record quick ask quiet digest", {
                  botId: bot.id,
                  askId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );

        timelineSettled = true;
        yield* store.updateTimelineRecord({
          id: askId,
          status: escalated ? "escalated" : "done",
          detail: generated.answer,
          secondaryDetail: generated.modelLabel,
          noActionNeeded: !escalated,
          now: yield* nowIso,
        });
        yield* publishSnapshot;

        return {
          askId,
          snapshotAt,
          answer: generated.answer,
          summarySynced,
          modelLabel: generated.modelLabel,
          escalated,
          timelineRecordId: askId,
        };
      }).pipe(
        Effect.tapCause((cause) => {
          const message = extractErrorMessageChain(cause);
          return markQuickAskErrorIfUnsettled(
            message.length > 0 ? `Quick ask failed: ${message.slice(0, 200)}` : "Quick ask failed.",
          );
        }),
        Effect.onInterrupt(() => markQuickAskErrorIfUnsettled("Quick ask was interrupted.")),
      );
    },
  );

  const quickAskEscalateLocks = new Map<string, Semaphore.Semaphore>();

  const escalateQuickAsk: BotCollabService["Service"]["escalateQuickAsk"] = Effect.fn(
    "BotCollabService.escalateQuickAsk",
  )(function* (input) {
    return yield* withKeyedLock(
      quickAskEscalateLocks,
      input.timelineRecordId,
      Effect.gen(function* () {
        const bot = yield* store.getBot(input.botId);
        if (!bot || bot.deletedAt !== null) {
          return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
        }
        const record = yield* store.getTimelineRecord(input.timelineRecordId);
        if (!record || record.botId !== bot.id || record.kind !== "quick_ask") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Quick ask record ${input.timelineRecordId} was not found for bot ${bot.id}.`,
          );
        }
        if (record.status === "escalated") {
          return { ok: true, alreadyEscalated: true };
        }
        if (record.status === "loading") {
          return yield* makeBotCollabError("invalid_state", "Quick reply is still in progress.");
        }
        yield* queueOwnerFollowUpToMainBot({
          bot,
          prompt: record.title,
          quickAnswer: record.status === "done" ? (record.detail ?? "") : "",
          askId: record.id,
        });
        yield* store.updateTimelineRecord({
          id: record.id,
          status: "escalated",
          noActionNeeded: false,
          now: yield* nowIso,
        });
        yield* publishSnapshot;
        return { ok: true, alreadyEscalated: false };
      }),
    );
  });

  return { quickAsk, escalateQuickAsk };
};
