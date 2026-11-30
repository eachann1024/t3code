import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as BotCollabService from "./BotCollabService.ts";
import * as BotCollabStore from "./BotCollabStore.ts";

function makeTestLayer() {
  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  const baseInfra = Layer.mergeAll(
    db,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-routine-test-" }),
    Layer.mock(Scheduler.Scheduler)({
      register: () => Effect.void,
    }),
    ManagedPolicy.layerTest(),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ProjectService.ProjectService)({
      getShell: (id: ProjectId) =>
        Effect.succeedSome({
          id,
          title: "Test project",
          workspaceRoot: process.cwd(),
        } as never),
      listShells: () => Effect.succeed([]),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: "codex",
          provider: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false }],
        } as never,
      ]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed(["codex" as never]),
      getMetadata: () =>
        Effect.succeed({ capabilities: { context: { supportsBotCoordinator: true } } } as never),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id: ThreadId) =>
        Effect.succeed({
          ...liveThreadShell(id),
          projectId: ProjectId.make("proj_1"),
        }),
      listActiveShellIndex: () => Effect.succeed([]),
      dispatch: (() => Effect.succeed({ sequence: 1 })) as never,
      sendToThread: (() =>
        Effect.succeed({
          delivery: "started",
          run: { id: "run-1", status: "running", userMessageId: "msg-1" },
          message: { id: "msg-1" },
        })) as never,
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: ((input: { readonly title?: string }) =>
        Effect.succeed({
          threadId: ThreadId.make("thread-bot-home"),
          title: input.title ?? "Bot",
        })) as never,
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(TaskFolders.TaskFolders)({}),
    Layer.mock(EventSink.EventSinkV2)({
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.empty,
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const scheduledTaskLayer = ScheduledTaskService.layer.pipe(Layer.provideMerge(baseInfra));
  const botCollabLayer = BotCollabService.layerForTest().pipe(
    Layer.provideMerge(scheduledTaskLayer),
  );
  return botCollabLayer;
}

it.effect("honors custom patrol intervals, fixed times, days, tidy time, and stale days", () =>
  Effect.gen(function* () {
    // 2026-07-01 09:00 local is Wednesday (weekDay = 3).
    const baseLocal = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(baseLocal));

    yield* runMigrations();
    const service = yield* BotCollabService.BotCollabService;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const store = yield* BotCollabStore.BotCollabStore;
    const sql = yield* SqlClient.SqlClient;

    const bot = yield* service.createBot({
      name: "RoutineBot",
      projectId: "proj_1",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    });

    // 1. Custom patrol interval (every 3h from 08:30 to 17:30 on Mon/Fri).
    yield* service.updateBot({
      botId: bot.id,
      patrol: {
        on: true,
        mode: "interval",
        intervalHours: 3,
        from: "08:30",
        to: "17:30",
        days: [1, 5],
      },
      tidy: {
        on: true,
        timeOfDay: "04:15",
        days: [2, 4],
      },
      staleAfterDays: 12,
    });

    let tasks = (yield* scheduledTasks.list()).tasks;
    let patrolTask = tasks.find((task) => task.id === ScheduledTaskId.make(`bot-patrol:${bot.id}`));
    let tidyTask = tasks.find((task) => task.id === ScheduledTaskId.make(`bot-tidy:${bot.id}`));
    assert.ok(patrolTask);
    assert.ok(tidyTask);
    expect(patrolTask.enabled).toBe(true);
    expect(patrolTask.schedule).toEqual({
      type: "fixed_times",
      timesOfDay: ["08:30", "11:30", "14:30", "17:30"],
      weekdays: [1, 5],
    });
    // Next Friday (July 3) at 08:30 local.
    const nextPatrolLocal = DateTime.toParts(
      DateTime.setZone(DateTime.makeUnsafe(patrolTask.nextRunAt!), DateTime.zoneMakeLocal()),
    );
    expect(nextPatrolLocal.weekDay).toBe(5);
    expect(nextPatrolLocal.hour).toBe(8);
    expect(nextPatrolLocal.minute).toBe(30);

    expect(tidyTask.enabled).toBe(true);
    expect(tidyTask.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "04:15",
      weekdays: [2, 4],
    });
    // Next Thursday (July 2) at 04:15 local.
    const nextTidyLocal = DateTime.toParts(
      DateTime.setZone(DateTime.makeUnsafe(tidyTask.nextRunAt!), DateTime.zoneMakeLocal()),
    );
    expect(nextTidyLocal.weekDay).toBe(4);
    expect(nextTidyLocal.hour).toBe(4);
    expect(nextTidyLocal.minute).toBe(15);

    // 2. Custom patrol fixed times on Wednesday (same day after 09:00 -> 13:45).
    yield* service.updateBot({
      botId: bot.id,
      patrol: {
        on: true,
        mode: "times",
        times: ["07:00", "13:45", "19:20"],
        days: [3],
      },
    });
    tasks = (yield* scheduledTasks.list()).tasks;
    patrolTask = tasks.find((task) => task.id === ScheduledTaskId.make(`bot-patrol:${bot.id}`));
    assert.ok(patrolTask);
    expect(patrolTask.schedule).toEqual({
      type: "fixed_times",
      timesOfDay: ["07:00", "13:45", "19:20"],
      weekdays: [3],
    });
    const nextWedLocal = DateTime.toParts(
      DateTime.setZone(DateTime.makeUnsafe(patrolTask.nextRunAt!), DateTime.zoneMakeLocal()),
    );
    expect(nextWedLocal.weekDay).toBe(3);
    expect(nextWedLocal.hour).toBe(13);
    expect(nextWedLocal.minute).toBe(45);

    // 3. Clearing all weekdays disables the scheduled task and clears nextRunAt.
    yield* service.updateBot({
      botId: bot.id,
      patrol: { days: [] },
      tidy: { days: [] },
    });
    const snapshotAfterPause = yield* service.getSnapshot();
    expect(snapshotAfterPause.patrolNextRunByBotId[bot.id]).toBeNull();
    expect(snapshotAfterPause.tidyNextRunByBotId[bot.id]).toBeNull();

    // 4. Custom staleAfterDays = 12 vs null (off).
    const refreshed = yield* store.getBot(bot.id);
    expect(refreshed?.staleAfterDays).toBe(12);
    yield* service.updateBot({ botId: bot.id, staleAfterDays: null });
    expect((yield* store.getBot(bot.id))?.staleAfterDays).toBeNull();

    // 5. Legacy SQLite row decoding migrates presets cleanly.
    yield* sql`
      INSERT INTO bot_collab_bots (
        id, name, avatar_json, description, instructions, project_id, home_thread_id,
        home_dir, tidy_json, patrol_json, stale_after_days, next_item_number,
        paused, created_at, updated_at, deleted_at
      ) VALUES (
        'bot_legacy', 'Legacy', '{"color":"indigo"}', '', '', 'proj_1', 'thread-legacy',
        '', '{"on":true,"every":"weekly","modelSelection":null,"taskId":null}',
        '{"on":true,"every":"twice_daily","days":"weekdays","focus":"","taskId":null}',
        14, 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
      )
    `;
    const legacy = yield* store.getBot("bot_legacy");
    expect(legacy?.tidy).toMatchObject({
      on: true,
      timeOfDay: "03:00",
      days: [0],
    });
    expect(legacy?.patrol).toMatchObject({
      on: true,
      mode: "times",
      times: ["09:00", "18:00"],
      days: [1, 2, 3, 4, 5],
    });
    expect(legacy?.staleAfterDays).toBe(14);
  }).pipe(Effect.provide(makeTestLayer())),
);
