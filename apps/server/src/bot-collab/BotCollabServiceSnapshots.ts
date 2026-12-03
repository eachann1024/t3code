import { ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type { BotCollabSnapshot, BotOwnedThreadRecord, BotTaskStats } from "./types.ts";
import { botTaskStatsFrom, type BotTaskStatsPricing } from "./BotTaskStats.ts";
import * as UsageService from "../usage/UsageService.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  makeBotCollabError,
  itemWorkerTaskIds,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";

export const makeBotSnapshots = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly usageServiceOption: Option.Option<UsageService.UsageService["Service"]>;
    readonly scheduledTasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly updatesPubSub: PubSub.PubSub<BotCollabSnapshot>;
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store">,
) => {
  const { threadManagement, usageServiceOption, scheduledTasks, store, updatesPubSub } = deps;

  // Cache finished task stats keyed by the worker thread's last projection update so late usage writes invalidate it.
  const finishedTaskStats = new Map<
    string,
    { readonly threadUpdatedAtMs: number; readonly stats: BotTaskStats }
  >();
  const readTaskStats = Effect.fn("BotCollabService.readTaskStats")(function* (
    raw: BotCollabSnapshot,
  ) {
    const linked = new Set(raw.items.flatMap((item) => itemWorkerTaskIds(item)));
    // The sidebar's worker rows also show these cards: live workers and the latest run's.
    const latestRunIds = new Set<string>();
    const seenCoordinators = new Set<string>();
    for (const run of raw.runs) {
      if (seenCoordinators.has(run.coordinatorThreadId)) continue;
      seenCoordinators.add(run.coordinatorThreadId);
      latestRunIds.add(run.id);
    }
    const stats: Record<string, BotTaskStats> = {};
    let pricing: BotTaskStatsPricing | undefined;
    let pricingLoaded = false;
    for (const task of raw.tasks) {
      if (task.workerThreadId === null) continue;
      const live =
        task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled";
      if (!linked.has(task.id) && !live && !latestRunIds.has(task.runId)) continue;
      const workerThreadId = ThreadId.make(task.workerThreadId);
      const cached = finishedTaskStats.get(task.id);
      if (cached) {
        const shell = yield* threadManagement
          .getThreadRecords(workerThreadId, [])
          .pipe(Effect.orElseSucceed(() => null));
        if (shell && DateTime.toEpochMillis(shell.thread.updatedAt) === cached.threadUpdatedAtMs) {
          stats[task.id] = cached.stats;
          continue;
        }
      }
      if (!pricingLoaded) {
        pricingLoaded = true;
        if (Option.isSome(usageServiceOption)) {
          pricing = yield* usageServiceOption.value.readPricingRates;
        }
      }
      const records = yield* threadManagement
        .getThreadRecords(workerThreadId, ["providerTurns"])
        .pipe(
          Effect.orElseSucceed(() => null),
          Effect.catchCauseIf(
            (cause) =>
              Cause.prettyErrors(cause).some((error) => error.name === "UnimplementedError"),
            () => Effect.succeed(null),
          ),
        );
      if (!records) continue;
      const next = botTaskStatsFrom(task, records, pricing);
      if (next.endedAt !== null && (next.costUsd !== null || !pricing || pricing.rates.size > 0)) {
        finishedTaskStats.set(task.id, {
          threadUpdatedAtMs: DateTime.toEpochMillis(records.thread.updatedAt),
          stats: next,
        });
      }
      stats[task.id] = next;
    }
    return stats;
  });

  const hydrateSnapshot = Effect.fn("BotCollabService.hydrateSnapshot")(function* (
    raw: BotCollabSnapshot,
  ) {
    const taskStatsByTaskId = yield* readTaskStats(raw);
    const fallbackTimeZone = DateTime.zoneToString(DateTime.zoneMakeLocal());
    const listed = yield* scheduledTasks.list().pipe(
      Effect.orElseSucceed(() => ({
        tasks: [],
        timeZone: fallbackTimeZone,
      })),
    );
    const patrolNextRunByBotId: Record<string, string | null> = {};
    const tidyNextRunByBotId: Record<string, string | null> = {};
    const taskById = new Map(listed.tasks.map((t) => [t.id as string, t]));
    const ownedThreads: Array<BotOwnedThreadRecord> = [...(raw.ownedThreads ?? [])];
    const ownedThreadIds = new Set(ownedThreads.map((entry) => entry.threadId));
    for (const bot of raw.bots) {
      const pTask =
        taskById.get(bot.patrol.taskId ?? `bot-patrol:${bot.id}`) ??
        taskById.get(`bot-patrol:${bot.id}`);
      const tTask =
        taskById.get(bot.tidy.taskId ?? `bot-tidy:${bot.id}`) ?? taskById.get(`bot-tidy:${bot.id}`);
      patrolNextRunByBotId[bot.id] = pTask?.enabled ? (pTask.nextRunAt ?? null) : null;
      tidyNextRunByBotId[bot.id] = tTask?.enabled ? (tTask.nextRunAt ?? null) : null;
      // Upkeep runs before the run rows existed only left their thread bound to the task.
      if (tTask?.threadId && !ownedThreadIds.has(tTask.threadId)) {
        ownedThreadIds.add(tTask.threadId);
        ownedThreads.push({ threadId: tTask.threadId, botId: bot.id, kind: "upkeep" });
      }
    }
    return {
      ...raw,
      ownedThreads,
      patrolNextRunByBotId,
      tidyNextRunByBotId,
      taskStatsByTaskId,
      timeZone: listed.timeZone ?? fallbackTimeZone,
    } satisfies BotCollabSnapshot;
  });

  // Subscribers drop any snapshot whose version they already have, so a publish that changed
  // nothing is skipped before the stats and schedules are read for it.
  let lastPublishedVersion = 0;
  const publishSnapshot = Effect.gen(function* () {
    const raw = yield* store.getSnapshot();
    if (raw.version <= lastPublishedVersion) return;
    const enriched = yield* hydrateSnapshot(raw);
    yield* PubSub.publish(updatesPubSub, enriched);
    lastPublishedVersion = raw.version;
  }).pipe(Effect.ignoreCause({ log: true }));

  const subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updatesPubSub);
      const initial = yield* hydrateSnapshot(yield* store.getSnapshot());
      let lastVersion = initial.version;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.filter((snapshot) => {
          if (snapshot.version <= lastVersion) return false;
          lastVersion = snapshot.version;
          return true;
        }),
      );
      return Stream.concat(Stream.make(initial), live);
    }),
  );

  const getSnapshot: BotCollabService["Service"]["getSnapshot"] = (runId) =>
    store.getSnapshot({ runId }).pipe(Effect.flatMap(hydrateSnapshot));

  const getSnapshotForCaller: BotCollabService["Service"]["getSnapshotForCaller"] = Effect.fn(
    "BotCollabService.getSnapshotForCaller",
  )(function* (input) {
    let runId = input.runId;
    if (input.taskId !== undefined) {
      const task = yield* store.getTask(input.taskId);
      if (!task || (runId !== undefined && task.runId !== runId)) {
        return yield* makeBotCollabError("task_not_found", "No matching Bot task was found.");
      }
      runId = task.runId;
    }
    if (runId !== undefined) {
      const run = yield* store.getRun(runId);
      if (!run || run.coordinatorThreadId !== input.callerThreadId) {
        return yield* input.taskId !== undefined
          ? makeBotCollabError("task_not_found", "No matching Bot task was found.")
          : makeBotCollabError("run_not_found", "No matching Bot run was found.");
      }
    }
    return yield* store.getSnapshot({
      runId,
      taskId: input.taskId,
      coordinatorThreadId: input.callerThreadId,
      statusOnly: true,
    });
  });

  const isCoordinatorThread: BotCollabService["Service"]["isCoordinatorThread"] = (threadId) =>
    store
      .getBotByHomeThread(threadId)
      .pipe(Effect.map((bot) => bot !== null && bot.deletedAt === null));

  return {
    publishSnapshot,
    subscribeWithSnapshot,
    getSnapshot,
    getSnapshotForCaller,
    isCoordinatorThread,
  };
};
