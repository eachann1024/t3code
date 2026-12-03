import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  redactBotBoard,
  validateBotBoard,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import * as BotVault from "./BotVault.ts";
import type { BotItemOrigin, BotItemRecord, BotRecord, BotTaskRecord } from "./types.ts";
import {
  makeBotCollabError,
  isPatrolWorkerTask,
  isRunningTaskStatus,
  itemWorkerTaskIds,
  OPEN_ITEM_STATES,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";

export const makeBotItems = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly maybeRunPendingWrapUp: (botId: string) => Effect.Effect<boolean>;
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso" | "newId" | "requireBot"> &
    Pick<ReturnType<typeof makeBotActivity>, "reportHandoverClosed" | "recordQuiet"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot">,
) => {
  const {
    store,
    threadManagement,
    nowIso,
    reportHandoverClosed,
    recordQuiet,
    maybeRunPendingWrapUp,
    newId,
    publishSnapshot,
    requireBot,
    random,
  } = deps;

  const pickPrimaryWorkerTask = (
    taskIds: ReadonlyArray<string>,
    taskById: ReadonlyMap<string, BotTaskRecord>,
  ): BotTaskRecord | null => {
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && isRunningTaskStatus(task.status)) return task;
    }
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && (task.status === "queued" || task.status === "waiting_gate")) return task;
    }
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && task.status !== "cancelled") return task;
    }
    return null;
  };

  /** Remembers which Bot turn worked on an Item, so a wrap-up folds exactly those turns. */
  const linkItemToActiveRun = Effect.fn("BotCollabService.linkItemToActiveRun")(function* (
    botId: string,
    itemId: string,
  ) {
    const bot = yield* store.getBot(botId);
    if (!bot) return;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId == null) return;
    yield* store.linkItemRun({
      botId: bot.id,
      itemId,
      runId: String(shell.activeRunId),
      now: yield* nowIso,
    });
  });

  const boardRejectCount = new Map<string, number>();

  const resolveOptionalBoard = Effect.fn("BotCollabService.resolveOptionalBoard")(function* (
    key: string,
    rawBoard: unknown,
    redact: (text: string) => string,
  ) {
    if (rawBoard === undefined) {
      return { provided: false as const, board: undefined };
    }
    if (rawBoard === null) {
      boardRejectCount.delete(key);
      return { provided: true as const, board: null };
    }
    const validated = validateBotBoard(rawBoard);
    if (validated.ok) {
      boardRejectCount.delete(key);
      return { provided: true as const, board: redactBotBoard(validated.board, redact) };
    }
    const prior = boardRejectCount.get(key) ?? 0;
    if (prior === 0) {
      boardRejectCount.set(key, 1);
      return yield* makeBotCollabError(
        "invalid_request",
        `Invalid board: ${validated.error}. Fix the board JSON once and resubmit, or omit board.`,
      );
    }
    boardRejectCount.delete(key);
    return { provided: true as const, board: null };
  });

  /** What an Item ends with: the newest worker summary on it, as the worker wrote it. */
  const latestItemConclusion = Effect.fn("BotCollabService.latestItemConclusion")(function* (
    item: BotItemRecord,
  ) {
    const tasks: Array<BotTaskRecord> = [];
    for (const id of itemWorkerTaskIds(item)) {
      const task = yield* store.getTask(id);
      if (task?.status === "completed" && task.summary?.trim()) tasks.push(task);
    }
    const newest = tasks.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return newest?.summary?.trim().slice(0, 2000) ?? null;
  });

  const latestItemBoard = Effect.fn("BotCollabService.latestItemBoard")(function* (
    item: BotItemRecord,
  ) {
    const tasks: Array<BotTaskRecord> = [];
    for (const id of itemWorkerTaskIds(item)) {
      const task = yield* store.getTask(id);
      if (task?.status === "completed" && task.board) tasks.push(task);
    }
    const newest = tasks.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return newest?.board ?? null;
  });

  /**
   * The Item the owner's quote points at. The owner quoted one of the Bot's earlier messages in
   * the message that started this turn; that message's turn worked on exactly one Item, or none.
   */
  const resolveQuotedItemId = Effect.fn("BotCollabService.resolveQuotedItemId")(function* (
    bot: BotRecord,
    activeRunId: string | null | undefined,
  ) {
    if (activeRunId == null) return null;
    const threadId = ThreadId.make(bot.homeThreadId);
    const turn = yield* threadManagement
      .getThreadRecords(threadId, ["messages"], {
        messageRunIds: [RunId.make(activeRunId)],
        messageRoles: ["user"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const quotedMessageIds = (turn?.messages ?? []).flatMap((message) =>
      (message.context?.records ?? []).flatMap((record) =>
        record.kind === "response" && "citation" in record ? [record.citation.messageId] : [],
      ),
    );
    if (quotedMessageIds.length === 0) return null;
    const quoted = yield* threadManagement
      .getMessagesById(threadId, quotedMessageIds)
      .pipe(Effect.orElseSucceed(() => null));
    const quotedRunIds = new Set(
      [...(quoted?.values() ?? [])].flatMap((message) =>
        message.runId === null ? [] : [String(message.runId)],
      ),
    );
    if (quotedRunIds.size === 0) return null;
    const itemIds = new Set(
      (yield* store.listItemRunsByBot(bot.id))
        .filter((link) => quotedRunIds.has(link.runId))
        .map((link) => link.itemId),
    );
    const [itemId] = itemIds;
    if (itemId === undefined || itemIds.size > 1) return null;
    const item = yield* store.getItem(itemId);
    return item && item.state !== "dropped" ? item.id : null;
  });

  /**
   * A task that names no Item still belongs to one when it builds on a task of that Item or the
   * owner quoted that Item: a revision is another iteration of the same demand, not a new one.
   */
  const inferTaskItemIds = Effect.fn("BotCollabService.inferTaskItemIds")(function* (input: {
    readonly bot: BotRecord;
    readonly activeRunId: string | null | undefined;
    readonly tasks: ReadonlyArray<{
      readonly title: string;
      readonly alias?: string | undefined;
      readonly itemId?: string | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
    }>;
  }) {
    const itemIds: Array<string | undefined> = input.tasks.map((task) => task.itemId);
    const indexByAlias = new Map<string, number>();
    for (const [index, task] of input.tasks.entries()) {
      if (task.alias) indexByAlias.set(task.alias, index);
    }
    let quotedItemId: string | null | undefined;
    for (const [index, task] of input.tasks.entries()) {
      if (itemIds[index] !== undefined || isPatrolWorkerTask(task)) continue;
      let inferred: string | undefined;
      for (const dep of task.dependsOn ?? []) {
        const depIndex = indexByAlias.get(dep);
        if (depIndex !== undefined) {
          inferred = itemIds[depIndex];
        } else {
          const linked = yield* store.getItemByWorkerTask(dep);
          if (linked && linked.botId === input.bot.id && linked.state !== "dropped") {
            inferred = linked.id;
          }
        }
        if (inferred !== undefined) break;
      }
      if (inferred === undefined) {
        quotedItemId ??= yield* resolveQuotedItemId(input.bot, input.activeRunId);
        inferred = quotedItemId ?? undefined;
      }
      itemIds[index] = inferred;
    }
    return itemIds;
  });

  const linkTaskToItem = Effect.fn("BotCollabService.linkTaskToItem")(function* (input: {
    readonly botId: string;
    readonly itemId: string;
    readonly taskId: string;
    readonly taskTitle: string;
    readonly autoClose?: boolean | undefined;
    readonly now: string;
  }) {
    const existing = yield* store.getItem(input.itemId);
    if (!existing || existing.botId !== input.botId) {
      return yield* makeBotCollabError(
        "item_not_found",
        `Item ${input.itemId} was not found for this Bot.`,
      );
    }
    if (!OPEN_ITEM_STATES.has(existing.state)) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Item #${existing.number} is already ${existing.state} and cannot take a new worker.`,
      );
    }
    yield* linkItemToActiveRun(existing.botId, existing.id);
    const nextIds = [...new Set([...itemWorkerTaskIds(existing), input.taskId])];
    const taskById = new Map<string, BotTaskRecord>();
    for (const id of nextIds) {
      const task = yield* store.getTask(id);
      if (task) taskById.set(task.id, task);
    }
    const primary = pickPrimaryWorkerTask(nextIds, taskById);
    return yield* store.updateItem({
      itemId: existing.id,
      assigneeType: "worker",
      assigneeLabel: primary?.title ?? input.taskTitle,
      workerTaskId: primary?.id ?? input.taskId,
      workerTaskIds: nextIds,
      autoClose: input.autoClose === true ? true : existing.autoClose,
      now: input.now,
    });
  });

  /**
   * An Item shows one live worker. When that worker ends, the Item goes to another worker still
   * on it, and back to the Bot only when none is left.
   */
  const releaseItemsFromEndedTask = Effect.fn("BotCollabService.releaseItemsFromEndedTask")(
    function* (task: BotTaskRecord, now: string) {
      const run = yield* store.getRun(task.runId);
      const bot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
      if (!bot) return;
      for (const item of yield* store.listOpenItemsForTask({ botId: bot.id, taskId: task.id })) {
        if (item.workerTaskId !== task.id) continue;
        const alive = new Map<string, BotTaskRecord>();
        for (const id of itemWorkerTaskIds(item)) {
          if (id === task.id) continue;
          const other = yield* store.getTask(id);
          if (
            other &&
            (isRunningTaskStatus(other.status) ||
              other.status === "queued" ||
              other.status === "waiting_gate")
          ) {
            alive.set(id, other);
          }
        }
        const next = pickPrimaryWorkerTask([...alive.keys()], alive);
        yield* store.updateItem({
          itemId: item.id,
          assigneeType: next ? "worker" : "bot",
          assigneeLabel: next ? next.title : null,
          ...(next ? { workerTaskId: next.id } : {}),
          now,
        });
      }
    },
  );

  const syncItemsAfterTaskMutation = Effect.fn("BotCollabService.syncItemsAfterTaskMutation")(
    function* (input: {
      readonly coordinatorThreadId: string;
      readonly affectedTaskId: string;
      readonly addTaskId?: string | undefined;
      readonly now: string;
    }) {
      const bot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const items = yield* store.listItemsByBot(bot.id);
      const matched = items.filter((item) =>
        itemWorkerTaskIds(item).includes(input.affectedTaskId),
      );
      if (matched.length === 0) return;

      const taskById = new Map<string, BotTaskRecord>();
      for (const item of matched) {
        const ids = input.addTaskId
          ? [...new Set([...itemWorkerTaskIds(item), input.addTaskId])]
          : [...itemWorkerTaskIds(item)];
        for (const id of ids) {
          if (!taskById.has(id)) {
            const loaded = yield* store.getTask(id);
            if (loaded) taskById.set(loaded.id, loaded);
          }
        }
        const primary = pickPrimaryWorkerTask(ids, taskById);
        yield* store.updateItem({
          itemId: item.id,
          workerTaskIds: ids,
          workerTaskId: primary?.id ?? null,
          assigneeType: primary
            ? "worker"
            : item.assigneeType === "worker"
              ? "bot"
              : item.assigneeType,
          assigneeLabel: primary
            ? primary.title
            : item.assigneeType === "worker"
              ? null
              : item.assigneeLabel,
          bumpMovedAt: false,
          now: input.now,
        });
      }
    },
  );

  const SETTLED_TASK_STATUSES = new Set<BotTaskRecord["status"]>([
    "completed",
    "failed",
    "cancelled",
  ]);

  /**
   * A dispatch that asked for `autoClose` closes its Item once every linked task has landed
   * (cancelled ones don't count) and no question was left unanswered. A failed task keeps the
   * Item open: the coordinator decides what a failure means. The coordinator only hears about it.
   */
  const maybeAutoCloseItemsForTask = Effect.fn("BotCollabService.maybeAutoCloseItemsForTask")(
    function* (taskId: string) {
      const task = yield* store.getTask(taskId);
      if (!task) return;
      if (!SETTLED_TASK_STATUSES.has(task.status)) return;
      const run = yield* store.getRun(task.runId);
      if (!run) return;
      const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const items = yield* store.listOpenItemsForTask({ botId: bot.id, taskId });
      const closed: Array<BotItemRecord> = [];
      for (const item of items) {
        if (item.autoClose !== true) continue;
        const ids = itemWorkerTaskIds(item);
        if (ids.length === 0) continue;
        let blocked = false;
        const summaries: Array<string> = [];
        for (const id of ids) {
          const linked = id === task.id ? task : yield* store.getTask(id);
          if (!linked) {
            blocked = true;
            break;
          }
          if (
            linked.status === "cancelled" ||
            (linked.status === "failed" && linked.errorMessage === "Cancelled.")
          ) {
            continue;
          }
          if (linked.status !== "completed" || linked.resultStatus === "failed") {
            blocked = true;
            break;
          }
          if (linked.dispatchId) {
            const questions = yield* store.listQuestionsByDispatch({
              taskId: linked.id,
              dispatchId: linked.dispatchId,
            });
            // A worker that finished without waiting had its open question closed by T3, unanswered.
            if (
              questions.some(
                (question) =>
                  question.status === "pending" ||
                  question.answer === BotCollabStore.SETTLED_BEFORE_REPLY_ANSWER,
              )
            ) {
              blocked = true;
              break;
            }
          }
          summaries.push(
            `${linked.id} ${linked.resultStatus ?? linked.status}: ${(linked.summary ?? "").trim().slice(0, 240)}`,
          );
        }
        if (blocked || summaries.length === 0) continue;
        const note =
          `Closed automatically: every linked worker finished. ${summaries.join(" | ")}`.slice(
            0,
            2000,
          );
        const updated = yield* store.updateItem({
          itemId: item.id,
          expectedOpenUpdate: { at: item.updatedAt, taskIds: ids },
          state: "done",
          assigneeType: "bot",
          assigneeLabel: null,
          closeNote: note,
          conclusion: yield* latestItemConclusion(item),
          board: item.board ?? (yield* latestItemBoard(item)),
          now: yield* nowIso,
        });
        if (updated && updated.state === "done") closed.push(updated);
      }
      if (closed.length === 0) return;
      for (const item of closed) yield* reportHandoverClosed(item);
      const itemLines = closed.map(
        (item) =>
          `Item #${item.number} (${item.title}) was closed automatically. Do not close it again.`,
      );
      // This task's own report is usually still queued: say it there, and send nothing extra.
      const attached = yield* store.appendLineToPendingWake({
        dedupeKeys: [
          `task-terminal:${task.id}:${task.dispatchId ?? "queued"}`,
          `done:${task.id}:${task.dispatchId ?? ""}`,
          `done:${task.id}:${task.dispatchId ?? ""}:merged`,
        ],
        line: itemLines.join("\n"),
      });
      // A landing already noted for the Bot's next turn says the same thing.
      const alreadyNoted =
        attached || (yield* store.hasQuietEvent(`done:${task.id}:${task.dispatchId ?? ""}:merged`));
      if (!alreadyNoted) {
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `auto-close:${task.id}:${task.dispatchId ?? ""}:${closed.map((item) => item.id).join(",")}`,
          line: closed
            .map((item) => `Item #${item.number} (${item.title}) closed automatically.`)
            .join(" "),
        });
      }
      yield* maybeRunPendingWrapUp(bot.id);
    },
  );

  const sweepStaleItemsForBot = Effect.fn("BotCollabService.sweepStaleItemsForBot")(function* (
    bot: BotRecord,
  ) {
    if (bot.staleAfterDays === null) return 0;
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs - bot.staleAfterDays * 86_400_000),
    );
    const now = yield* nowIso;
    return yield* store.markStaleItems({
      botId: bot.id,
      cutoffIso,
      now,
    });
  });

  /** A task id on an Item must be a worker of this Bot's own run. A missing task fails the same way. */
  const ownedWorkerTask = Effect.fn("BotCollabService.ownedWorkerTask")(function* (
    bot: BotRecord,
    workerTaskId: string,
  ) {
    const task = yield* store.getTask(workerTaskId);
    const run = task ? yield* store.getRun(task.runId) : null;
    if (!task || run?.coordinatorThreadId !== bot.homeThreadId) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Worker task ${workerTaskId} is not one of your workers.`,
      );
    }
    return task;
  });

  const itemAction: BotCollabService["Service"]["itemAction"] = Effect.fn(
    "BotCollabService.itemAction",
  )(function* (input) {
    const bot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("unauthorized", "Only a Bot conversation owns Items.");
    }
    const now = yield* nowIso;
    if (input.action === "list") {
      return { items: yield* store.listItemsByBot(bot.id) };
    }
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    if (input.action === "open") {
      const title = input.title?.trim();
      if (!title) {
        return yield* makeBotCollabError("invalid_request", "`title` is required to open an Item.");
      }
      if (input.state !== undefined && input.state !== "in_progress" && input.state !== "waiting") {
        return yield* makeBotCollabError(
          "invalid_request",
          "A new Item starts as `in_progress` or `waiting`.",
        );
      }
      if (input.state === "waiting" && !input.waitingReason?.trim()) {
        return yield* makeBotCollabError(
          "invalid_request",
          "A waiting Item needs `waitingReason`: say what it is waiting for.",
        );
      }
      if (input.workerTaskId !== undefined) {
        yield* ownedWorkerTask(bot, input.workerTaskId);
      }
      const runningPatrol = yield* store.getLatestRunningPatrolTimeline(bot.id);
      const origin: BotItemOrigin = input.origin ?? (runningPatrol ? "patrol" : "owner");
      const created = yield* store.openItem({
        id: yield* newId("botitem"),
        botId: bot.id,
        title: redact(title),
        origin,
        originDetail: input.originDetail === undefined ? null : redact(input.originDetail.trim()),
        sourceBotId: null,
        assigneeType: input.assigneeType ?? (input.workerTaskId ? "worker" : "bot"),
        assigneeLabel:
          input.assigneeLabel === undefined ? null : redact(input.assigneeLabel.trim()),
        workerTaskId: input.workerTaskId ?? null,
        state: input.state ?? "in_progress",
        waitingReason:
          input.waitingReason === undefined ? null : redact(input.waitingReason.trim()),
        now,
      });
      if (!created) {
        return yield* makeBotCollabError("orchestration_error", "Could not open Item.");
      }
      yield* linkItemToActiveRun(bot.id, created.id);
      yield* publishSnapshot;
      return { item: created };
    }

    if (!input.itemId) {
      return yield* makeBotCollabError("invalid_request", "`itemId` is required.");
    }
    const existing = yield* store.getItem(input.itemId);
    if (!existing || existing.botId !== bot.id) {
      return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
    }
    let nextState = input.state;
    let waitingReason = input.waitingReason?.trim() || undefined;
    if (input.action === "wait") {
      nextState = "waiting";
      waitingReason ??= input.note?.trim() || undefined;
    } else if (input.action === "close") {
      if (input.state !== undefined && input.state !== "done" && input.state !== "dropped") {
        return yield* makeBotCollabError(
          "invalid_request",
          "Close an Item as `done` or `dropped`.",
        );
      }
      nextState = input.state ?? "done";
    }
    if (existing.closedAt !== null && input.action === "wait") {
      return yield* makeBotCollabError(
        "invalid_state",
        "Reopen the Item before putting it on hold.",
      );
    }
    // Only the server decides an Item went stale, from how long it has sat untouched.
    if (nextState === "stale" && existing.state !== "stale") {
      return yield* makeBotCollabError(
        "invalid_request",
        "An Item cannot be marked stale by hand. Work it, wait on it with a reason, or close it.",
      );
    }
    if (nextState === "waiting" && !waitingReason && !existing.waitingReason) {
      return yield* makeBotCollabError(
        "invalid_request",
        "A waiting Item needs `waitingReason`: say what it is waiting for.",
      );
    }
    const linkedTask =
      input.workerTaskId === undefined ? null : yield* ownedWorkerTask(bot, input.workerTaskId);
    const boardRes = yield* resolveOptionalBoard(`item:${existing.id}`, input.board, redact);
    const nextBoard = boardRes.provided
      ? boardRes.board
      : nextState === "done" && existing.state !== "done" && !existing.board
        ? yield* latestItemBoard(existing)
        : undefined;
    const updated = yield* store.updateItem({
      itemId: existing.id,
      expected: existing,
      title: input.title === undefined ? undefined : redact(input.title.trim()),
      assigneeType: input.assigneeType ?? (linkedTask ? "worker" : undefined),
      assigneeLabel:
        input.assigneeLabel !== undefined
          ? redact(input.assigneeLabel.trim()) || null
          : linkedTask && existing.assigneeLabel === null
            ? redact(linkedTask.title)
            : undefined,
      workerTaskId: input.workerTaskId,
      state: nextState,
      waitingReason:
        waitingReason !== undefined
          ? redact(waitingReason)
          : nextState === "in_progress"
            ? null
            : undefined,
      closeNote: input.note === undefined ? undefined : redact(input.note.trim()),
      ...(nextState === "done" && existing.state !== "done"
        ? { conclusion: yield* latestItemConclusion(existing) }
        : {}),
      ...(nextBoard !== undefined ? { board: nextBoard } : {}),
      bumpMovedAt: true,
      now,
    });
    if (!updated) {
      return yield* makeBotCollabError(
        "invalid_state",
        "The Item changed while you were updating it. Read it again before retrying.",
      );
    }
    yield* linkItemToActiveRun(bot.id, updated.id);
    yield* publishSnapshot;
    const closedNow =
      (updated.state === "done" || updated.state === "dropped") &&
      existing.state !== "done" &&
      existing.state !== "dropped";
    if (closedNow) {
      yield* reportHandoverClosed(updated);
      yield* maybeRunPendingWrapUp(bot.id);
    }
    return { item: updated };
  });

  const continueStaleItem: BotCollabService["Service"]["continueStaleItem"] = Effect.fn(
    "BotCollabService.continueStaleItem",
  )(function* (input) {
    const item = yield* store.getItem(input.itemId);
    if (!item) {
      return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
    }
    const bot = yield* requireBot(item.botId);
    if (bot.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "This Bot is switched off. Switch it on before resuming this item.",
      );
    }
    if (item.state !== "stale" && item.state !== "waiting") {
      return yield* makeBotCollabError(
        "invalid_request",
        `Item #${item.number} is no longer waiting or stale, so there is nothing to continue.`,
      );
    }
    const now = yield* nowIso;
    const uuid = yield* random.uuidV4();
    const note = input.note?.trim();
    const promptText = note
      ? `[Reply to Item #${item.number}] Owner replied to "#${item.number} ${item.title}": ${note}`
      : `[Continue Item #${item.number}] Please pick up "#${item.number} ${item.title}" again: finish it, update its waiting status with a reason, or close it if already handled.`;
    // The item moves back only once the Bot has been told, so it never says "in progress" untruly.
    yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:continue-item:${item.id}:${uuid}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(`bot-msg:continue-item:${item.id}:${uuid}`),
        text: promptText,
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.retry({ times: 2 }),
        Effect.mapError(() =>
          makeBotCollabError(
            "orchestration_error",
            `${bot.name} could not be reached, so the item stays where it is. Try again.`,
          ),
        ),
      );
    const updated = yield* store.updateItem({
      itemId: item.id,
      state: "in_progress",
      waitingReason: null,
      bumpMovedAt: true,
      now,
    });
    yield* publishSnapshot;
    return updated ?? item;
  });

  const dropItem: BotCollabService["Service"]["dropItem"] = Effect.fn("BotCollabService.dropItem")(
    function* (input) {
      const item = yield* store.getItem(input.itemId);
      if (!item) {
        return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
      }
      const now = yield* nowIso;
      const updated = yield* store.updateItem({
        itemId: item.id,
        state: "dropped",
        closeNote: input.note?.trim() ?? null,
        bumpMovedAt: true,
        now,
      });
      yield* publishSnapshot;
      if (updated && item.state !== "done" && item.state !== "dropped") {
        yield* reportHandoverClosed(updated);
      }
      return updated ?? item;
    },
  );

  const markItemSeen: BotCollabService["Service"]["markItemSeen"] = Effect.fn(
    "BotCollabService.markItemSeen",
  )(function* (input) {
    const marked = yield* store.markItemSeen({ itemId: input.itemId, now: yield* nowIso });
    if (marked) yield* publishSnapshot;
  });

  return {
    pickPrimaryWorkerTask,
    linkItemToActiveRun,
    resolveOptionalBoard,
    inferTaskItemIds,
    linkTaskToItem,
    releaseItemsFromEndedTask,
    syncItemsAfterTaskMutation,
    maybeAutoCloseItemsForTask,
    sweepStaleItemsForBot,
    itemAction,
    continueStaleItem,
    dropItem,
    markItemSeen,
  };
};
