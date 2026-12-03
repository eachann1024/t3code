import {
  CommandId,
  DEFAULT_BOT_TIDY,
  ProjectId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
  computePatrolTimesOfDay,
  normalizeBotTimeOfDay,
  normalizeBotWeekdays,
  scheduledTaskThreadMode,
  type BotWeekday,
  type ScheduledTask,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isSameSchedule } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotHome from "./BotHome.ts";
import type { BotRecord, BotRunRecord, BotTaskRecord } from "./types.ts";
import {
  makeBotCollabError,
  BOT_RUNTIME_MODE,
  clipText,
  isPatrolWorkerTask,
  withKeyedLock,
  type KeyedLock,
  ACTIVE_TASK_STATUSES,
  OPEN_ITEM_STATES,
  itemWorkerTaskIds,
  type PendingUpkeepRun,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotWorkerModels } from "./BotCollabServiceWorkerModels.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";

const decodeScheduledTaskInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

export function tidyTaskId(botId: string): ScheduledTaskId {
  return ScheduledTaskId.make(`bot-tidy:${botId}`);
}

export function patrolTaskId(botId: string): ScheduledTaskId {
  return ScheduledTaskId.make(`bot-patrol:${botId}`);
}

export const localWeekdayOfIso = (iso: string): BotWeekday =>
  DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(iso), DateTime.zoneMakeLocal()))
    .weekDay as BotWeekday;

const scheduledTaskMatchesSpec = (
  existing: ScheduledTask | null,
  spec: ScheduledTaskUpsertInput,
  options?: { readonly expectedThreadId?: ThreadId | null | undefined },
): boolean => {
  if (!existing) return false;
  if (existing.title !== spec.title) return false;
  if (existing.prompt !== spec.prompt) return false;
  if (existing.enabled !== spec.enabled) return false;
  if (spec.enabled && existing.nextRunAt === null) return false;
  if (spec.schedule.type === "webhook") return false;
  if (!isSameSchedule(existing.schedule, spec.schedule)) return false;
  if (existing.projectId !== spec.projectId) return false;
  if (options?.expectedThreadId !== undefined && existing.threadId !== options.expectedThreadId) {
    return false;
  }
  if (spec.threadMode !== undefined && scheduledTaskThreadMode(existing) !== spec.threadMode) {
    return false;
  }
  if (!modelSelectionsEqual(existing.modelSelection, spec.modelSelection)) return false;
  if (existing.runtimeMode !== spec.runtimeMode) return false;
  if (existing.interactionMode !== spec.interactionMode) return false;
  if (existing.workspaceStrategy.type !== spec.workspaceStrategy.type) return false;
  return true;
};

export const makeBotRoutines = (
  deps: {
    readonly deletedBotIds: Set<string>;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly scheduledTasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "store" | "nowIso" | "gitText" | "requireBot" | "ensureHome"
  > &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet"> &
    Pick<ReturnType<typeof makeBotWorkerModels>, "modelUnavailableReason" | "selectBotFallback">,
) => {
  const {
    store,
    deletedBotIds,
    threadManagement,
    scheduledTasks,
    nowIso,
    publishSnapshot,
    gitText,
    recordQuiet,
    random,
    requireBot,
    ensureHome,
    modelUnavailableReason,
    selectBotFallback,
  } = deps;

  const activePatrolTimelineByBotId = new Map<string, string>();
  /** Bots whose last patrol reported nothing found; cleared by any later activity. */
  const emptyPatrolBotIds = new Set<string>();
  const pendingUpkeepByThreadId = new Map<string, PendingUpkeepRun>();

  // One sync per Bot at a time. Each reads the settings inside the lock, so the last one to run
  // schedules the latest values.
  const routineSyncLocks = new Map<string, KeyedLock>();
  const scheduleTidyTask = Effect.fn("BotCollabService.syncTidyTask")(function* (bot: BotRecord) {
    const live = yield* store.getBot(bot.id);
    if (!live || live.deletedAt !== null || deletedBotIds.has(bot.id)) return bot;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(live.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    const targetId = tidyTaskId(live.id);
    // Migrate legacy random tidy task IDs onto deterministic `bot-tidy:<botId>`.
    if (live.tidy.taskId !== null && live.tidy.taskId !== targetId) {
      yield* scheduledTasks
        .delete({ id: ScheduledTaskId.make(live.tidy.taskId) }, { allowBotOwned: true })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    const existingTask = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks.find((entry) => entry.id === targetId) ?? null),
      Effect.orElseSucceed(() => null),
    );
    const tidyTimeOfDay = normalizeBotTimeOfDay(live.tidy.timeOfDay) ?? DEFAULT_BOT_TIDY.timeOfDay;
    const tidyDays = normalizeBotWeekdays(live.tidy.days);
    const enabled = live.tidy.on && !live.paused && tidyDays.length > 0;
    const projectId = ProjectId.make(live.projectId);
    const preferredModel =
      live.tidy.modelSelection ?? shell?.modelSelection ?? existingTask?.modelSelection;
    const availableModel =
      preferredModel === undefined
        ? undefined
        : (yield* modelUnavailableReason(projectId, preferredModel)) === null
          ? preferredModel
          : ((yield* selectBotFallback({
              bot: live,
              projectId,
              selection: preferredModel,
              ...(shell ? { preferred: shell.modelSelection } : {}),
              startupFailed: true,
            })) ?? undefined);
    const modelSelection = availableModel;
    if (modelSelection === undefined) {
      if (enabled) {
        return yield* makeBotCollabError(
          "schedule_sync_failed",
          "Could not schedule Bot memory upkeep because no model is available.",
        );
      }
      return live;
    }
    const modelChanged =
      existingTask !== null && !modelSelectionsEqual(existingTask.modelSelection, modelSelection);
    const legacyBoundThread =
      existingTask?.threadId != null
        ? yield* threadManagement.getThreadShell(ThreadId.make(existingTask.threadId)).pipe(
            Effect.map(
              (bound) => bound !== null && bound.lineage.relationshipToParent !== "subagent",
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    const decoded = yield* decodeScheduledTaskInput({
      id: targetId,
      title: `${live.name} · Memory upkeep`,
      prompt: BotHome.buildUpkeepDraftPrompt({
        name: live.name,
        ownerTurns: [],
        activeLines: [],
      }),
      enabled,
      schedule: {
        type: "fixed_time",
        timeOfDay: tidyTimeOfDay,
        ...(tidyDays.length > 0 && tidyDays.length < 7 ? { weekdays: [...tidyDays] } : {}),
      },
      projectId: live.projectId,
      ...(modelChanged || legacyBoundThread ? { unbindThread: true } : {}),
      threadMode: "fresh_session",
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot memory upkeep: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    if (!modelChanged && !legacyBoundThread && scheduledTaskMatchesSpec(existingTask, decoded)) {
      if (live.tidy.taskId === targetId) return live;
      const stored = yield* store.setRoutineTaskId({
        botId: live.id,
        kind: "tidy",
        taskId: targetId,
        updatedAt: yield* nowIso,
      });
      return stored ?? live;
    }
    const saved = yield* scheduledTasks.upsert(decoded, { allowBotOwned: true }).pipe(
      Effect.map((result) => result.task.id as string),
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot memory upkeep: ${error.message}`,
        ),
      ),
    );
    if (saved === live.tidy.taskId) return live;
    const stored = yield* store.setRoutineTaskId({
      botId: live.id,
      kind: "tidy",
      taskId: saved,
      updatedAt: yield* nowIso,
    });
    return stored ?? live;
  });

  const schedulePatrolTask = Effect.fn("BotCollabService.syncPatrolTask")(function* (
    bot: BotRecord,
  ) {
    const live = yield* store.getBot(bot.id);
    if (!live || live.deletedAt !== null || deletedBotIds.has(bot.id)) return bot;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(live.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) return live;
    const targetId = patrolTaskId(live.id);
    const existingTask = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks.find((entry) => entry.id === targetId) ?? null),
      Effect.orElseSucceed(() => null),
    );
    const timesOfDay = computePatrolTimesOfDay(live.patrol);
    const patrolDays = normalizeBotWeekdays(live.patrol.days);
    const enabled =
      live.patrol.on &&
      !live.paused &&
      !live.patrol.parked &&
      patrolDays.length > 0 &&
      timesOfDay.length > 0;
    const decoded = yield* decodeScheduledTaskInput({
      id: targetId,
      title: `${live.name} · Patrol`,
      prompt: BotHome.buildPatrolPrompt({
        botName: live.name,
        focus: live.patrol.focus,
        items: [],
      }),
      enabled,
      schedule: {
        type: "fixed_times",
        timesOfDay: timesOfDay.length > 0 ? [...timesOfDay] : ["09:00"],
        ...(patrolDays.length > 0 && patrolDays.length < 7 ? { weekdays: [...patrolDays] } : {}),
      },
      projectId: live.projectId,
      threadId: live.homeThreadId,
      threadMode: "continue",
      workspaceStrategy: { type: "root" },
      modelSelection: shell.modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot patrol: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    if (
      scheduledTaskMatchesSpec(existingTask, decoded, {
        expectedThreadId: ThreadId.make(live.homeThreadId),
      })
    ) {
      if (live.patrol.taskId === targetId) return live;
      const stored = yield* store.setRoutineTaskId({
        botId: live.id,
        kind: "patrol",
        taskId: targetId,
        updatedAt: yield* nowIso,
      });
      return stored ?? live;
    }
    const saved = yield* scheduledTasks.upsert(decoded, { allowBotOwned: true }).pipe(
      Effect.map((result) => result.task.id as string),
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot patrol: ${error.message}`,
        ),
      ),
    );
    if (saved === live.patrol.taskId) return live;
    const stored = yield* store.setRoutineTaskId({
      botId: live.id,
      kind: "patrol",
      taskId: saved,
      updatedAt: yield* nowIso,
    });
    return stored ?? live;
  });

  const syncTidyTask = (bot: BotRecord) =>
    withKeyedLock(routineSyncLocks, bot.id, scheduleTidyTask(bot));
  const syncPatrolTask = (bot: BotRecord) =>
    withKeyedLock(routineSyncLocks, bot.id, schedulePatrolTask(bot));

  const setPatrolParked = Effect.fn("BotCollabService.setPatrolParked")(function* (
    bot: BotRecord,
    parked: boolean,
  ) {
    if (bot.patrol.parked === parked) return;
    const stored = yield* store.updateBot({
      botId: bot.id,
      patrolPatch: { parked },
      updatedAt: yield* nowIso,
    });
    if (!stored) return;
    yield* syncPatrolTask(stored);
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
  });

  /** Anything new for the Bot puts a parked patrol schedule back. */
  const wakePatrol = Effect.fn("BotCollabService.wakePatrol")(function* (botId: string) {
    emptyPatrolBotIds.delete(botId);
    const bot = yield* store.getBot(botId);
    if (!bot || bot.deletedAt !== null || !bot.patrol.parked) return;
    yield* setPatrolParked(bot, false);
  });

  /** After a patrol that found nothing: park the schedule if no open Item, worker or ask is left. */
  const parkPatrolIfIdle = Effect.fn("BotCollabService.parkPatrolIfIdle")(function* (
    botId: string,
  ) {
    if (!emptyPatrolBotIds.delete(botId)) return;
    const bot = yield* store.getBot(botId);
    if (!bot || bot.deletedAt !== null || bot.paused || !bot.patrol.on || bot.patrol.parked) return;
    const items = yield* store.listItemsByBot(botId);
    if (items.some((item) => item.state !== "done" && item.state !== "dropped")) return;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    if (tasks.some((task) => ACTIVE_TASK_STATUSES.has(task.status))) return;
    const peerRequests = yield* store.listPendingPeerRequests();
    if (peerRequests.some((req) => req.fromBotId === botId || req.toBotId === botId)) return;
    yield* setPatrolParked(bot, true);
  });

  /**
   * The patrol's look around, done by code: open Items nobody is working on, stale ones,
   * unanswered worker questions, dirty repositories and overdue schedules. One line per finding;
   * no lines means the patrol needs no AI turn.
   */
  const patrolCheckup = Effect.fn("BotCollabService.patrolCheckup")(function* (bot: BotRecord) {
    const lines: Array<string> = [];
    const nowMs = yield* Clock.currentTimeMillis;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    const liveTaskIds = new Set(
      tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).map((task) => task.id),
    );
    for (const item of yield* store.listItemsByBot(bot.id)) {
      if (!OPEN_ITEM_STATES.has(item.state)) continue;
      // A worker is on it and the watchdog covers that worker.
      if (item.state !== "stale" && itemWorkerTaskIds(item).some((id) => liveTaskIds.has(id))) {
        continue;
      }
      lines.push(
        `Item #${item.number} "${clipText(item.title, 80)}" is ${item.state}${item.waitingReason ? ` (${clipText(item.waitingReason, 80)})` : ""}, last moved ${item.lastMovedAt.slice(0, 16)}Z`,
      );
    }
    for (const question of yield* store.listPendingQuestionsForCoordinator(bot.homeThreadId)) {
      lines.push(
        `Worker question ${question.id} (task ${question.taskId}) is unanswered: ${clipText(question.question, 120)}`,
      );
    }
    const repos = new Set(
      tasks
        .filter(
          (task) => task.repoPath !== null && Date.parse(task.updatedAt) >= nowMs - 3 * 86_400_000,
        )
        .map((task) => task.repoPath!),
    );
    for (const repo of repos) {
      const status = yield* gitText(repo, ["status", "--porcelain"]);
      const dirty = status === null ? 0 : status.split("\n").filter(Boolean).length;
      if (dirty > 0) lines.push(`Repository ${repo} has ${dirty} uncommitted change(s).`);
    }
    const schedules = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks),
      Effect.orElseSucceed(() => []),
    );
    const routineIds = new Set<string>([patrolTaskId(bot.id), tidyTaskId(bot.id)]);
    for (const scheduled of schedules) {
      if (
        scheduled.threadId !== bot.homeThreadId ||
        !scheduled.enabled ||
        routineIds.has(scheduled.id) ||
        scheduled.nextRunAt === null ||
        Date.parse(scheduled.nextRunAt) > nowMs
      ) {
        continue;
      }
      lines.push(
        `Scheduled task "${clipText(scheduled.title, 80)}" was due at ${scheduled.nextRunAt.slice(0, 16)}Z and has not run.`,
      );
    }
    return lines;
  });

  /** Repositories and leftover worker folders the patrol worker should look at. */
  const patrolWorkerPlaces = Effect.fn("BotCollabService.patrolWorkerPlaces")(function* (
    bot: BotRecord,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    const repos = [
      ...new Set(
        tasks
          .filter(
            (task) =>
              task.repoPath !== null && Date.parse(task.updatedAt) >= nowMs - 3 * 86_400_000,
          )
          .map((task) => task.repoPath!),
      ),
    ].slice(0, 8);
    const folders = tasks
      .filter(
        (task) =>
          task.worktreePath !== null &&
          task.worktreeCleanedAt === null &&
          !ACTIVE_TASK_STATUSES.has(task.status) &&
          Date.parse(task.updatedAt) >= nowMs - 14 * 86_400_000,
      )
      .slice(0, 10)
      .map(
        (task) =>
          `${task.worktreePath} (task ${task.id} "${clipText(task.title, 60)}", ${task.status})`,
      );
    return { repos, folders };
  });

  /** Closes the running patrol line the way a patrol report would; false when none was running. */
  const recordPatrolOutcome = Effect.fn("BotCollabService.recordPatrolOutcome")(function* (input: {
    readonly bot: BotRecord;
    readonly lookedAt: number;
    readonly found: number;
    readonly summary: string | null;
    readonly failed?: boolean | undefined;
  }) {
    const now = yield* nowIso;
    if (input.found === 0 && input.failed !== true) emptyPatrolBotIds.add(input.bot.id);
    else emptyPatrolBotIds.delete(input.bot.id);
    const timelineId =
      activePatrolTimelineByBotId.get(input.bot.id) ??
      (yield* store.getLatestRunningPatrolTimeline(input.bot.id))?.id ??
      null;
    if (timelineId) {
      yield* store.updateTimelineRecord({
        id: timelineId,
        detail: input.summary,
        lookedAt: input.lookedAt,
        found: input.found,
        status: input.failed === true ? "failed" : "completed",
        now,
      });
    }
    yield* store.recordPatrolRunCompletion({
      botId: input.bot.id,
      lastPatrolAt: now,
      lastPatrolLookedAt: input.lookedAt,
      lastPatrolFound: input.found,
      lastPatrolSummary: input.summary,
      updatedAt: now,
    });
    if (timelineId && activePatrolTimelineByBotId.get(input.bot.id) === timelineId) {
      activePatrolTimelineByBotId.delete(input.bot.id);
    }
    yield* publishSnapshot;
    return timelineId;
  });

  /**
   * A patrol worker is done. Only a problem that needs a decision (or the owner) wakes the Bot's
   * AI with one sentence; everything else is a line for its next turn.
   */
  const finishPatrolWorker = Effect.fn("BotCollabService.finishPatrolWorker")(function* (input: {
    readonly task: BotTaskRecord;
    readonly run: BotRunRecord;
    readonly status: "completed" | "failed";
    readonly summary: string;
  }) {
    const { task, run } = input;
    const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (!bot || bot.deletedAt !== null) return;
    const dedupeKey = `done:${task.id}:${task.dispatchId ?? ""}`;
    if ((yield* store.getLatestRunningPatrolTimeline(bot.id)) !== null) {
      // The worker ended without reporting counts.
      yield* recordPatrolOutcome({
        bot,
        lookedAt: 0,
        found: 0,
        summary: clipText(input.summary, 400),
        failed: input.status === "failed",
      });
    }
    if (input.status === "failed") {
      yield* recordQuiet({
        threadId: run.coordinatorThreadId,
        dedupeKey,
        line: `Patrol worker failed: ${input.summary}`,
        notice: {
          title: "Patrol",
          detail: clipText(input.summary, 240),
          status: "failed",
          taskId: task.id,
        },
      });
      return;
    }
    if (task.needsCoordinator !== true)
      yield* parkPatrolIfIdle(bot.id).pipe(Effect.ignoreCause({ log: true }));
  });

  /** Stops the patrol run a Bot has under way in its conversation, if any. */
  const stopPatrolInFlight = Effect.fn("BotCollabService.stopPatrolInFlight")(function* (
    bot: BotRecord,
    reason: string,
  ) {
    const underWay = yield* store.getLatestRunningPatrolTimeline(bot.id);
    if (underWay === null || underWay.anchorRunId === null) return;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId !== underWay.anchorRunId) return;
    yield* threadManagement
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`bot:stop-patrol:${bot.id}:${yield* random.uuidV4()}`),
        threadId: ThreadId.make(bot.homeThreadId),
        reason,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  const tidyNow: BotCollabService["Service"]["tidyNow"] = Effect.fn("BotCollabService.tidyNow")(
    function* (botId) {
      const requested = yield* requireBot(botId);
      if (requested.deletedAt !== null || requested.paused) {
        return yield* makeBotCollabError(
          "bot_paused",
          "This Bot is switched off. Enable it before tidying its memory.",
        );
      }
      const bot = yield* syncTidyTask(yield* ensureHome(requested));
      const targetId = tidyTaskId(bot.id);
      const started = yield* scheduledTasks
        .runNow({ id: targetId })
        .pipe(
          Effect.mapError((error) =>
            makeBotCollabError("tidy_failed", `Memory upkeep did not start: ${error.message}`),
          ),
        );
      if (started.dispatchFailed === true) {
        return yield* makeBotCollabError(
          "tidy_failed",
          "Memory upkeep did not start. Check the upkeep model is available.",
        );
      }
      return bot;
    },
  );

  const patrolNow: BotCollabService["Service"]["patrolNow"] = Effect.fn(
    "BotCollabService.patrolNow",
  )(function* (botId) {
    const requested = yield* requireBot(botId);
    if (requested.deletedAt !== null || requested.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "This Bot is switched off. Switch it on before starting a patrol.",
      );
    }
    const bot = yield* syncPatrolTask(yield* ensureHome(requested));
    const started = yield* scheduledTasks
      .runNow({ id: patrolTaskId(bot.id) })
      .pipe(
        Effect.mapError((error) =>
          makeBotCollabError("patrol_failed", `Patrol did not start: ${error.message}`),
        ),
      );
    if (started.dispatchFailed === true) {
      return yield* makeBotCollabError(
        "patrol_failed",
        "Patrol did not start. Check the conversation model is available.",
      );
    }
    return bot;
  });

  const patrolReport: BotCollabService["Service"]["patrolReport"] = Effect.fn(
    "BotCollabService.patrolReport",
  )(function* (input) {
    const homeBot = yield* store.getBotByHomeThread(input.callerThreadId);
    // A patrol worker reports on behalf of the Bot whose patrol it runs.
    const workerTask = homeBot ? null : yield* store.getTaskByWorkerThread(input.callerThreadId);
    const workerRun =
      workerTask && isPatrolWorkerTask(workerTask) ? yield* store.getRun(workerTask.runId) : null;
    const bot =
      homeBot ??
      (workerRun ? yield* store.getBotByHomeThread(workerRun.coordinatorThreadId) : null);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only a Bot thread or its patrol worker may report patrol counts.",
      );
    }
    const lookedAt = Math.max(0, Math.round(input.lookedAt));
    const found = Math.max(0, Math.round(input.found));
    const summary = input.summary?.trim() || null;
    const timelineId = yield* recordPatrolOutcome({ bot, lookedAt, found, summary });
    return { ok: true, timelineId };
  });

  return {
    activePatrolTimelineByBotId,
    emptyPatrolBotIds,
    pendingUpkeepByThreadId,
    syncTidyTask,
    syncPatrolTask,
    wakePatrol,
    parkPatrolIfIdle,
    patrolCheckup,
    patrolWorkerPlaces,
    finishPatrolWorker,
    stopPatrolInFlight,
    tidyNow,
    patrolNow,
    patrolReport,
  };
};
