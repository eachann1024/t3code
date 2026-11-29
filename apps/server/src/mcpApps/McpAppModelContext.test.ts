import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotCollabStore from "../bot-collab/BotCollabStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.mergeAll(McpAppModelContext.layer, BotCollabStore.layer).pipe(Layer.provideMerge(database)),
);

const threadId = ThreadId.make("thread-context");
const forkId = ThreadId.make("thread-context-fork");

const insertAppItem = (itemId: string, runId: string, runStatus: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, ${runId.length}, 'codex', ${runStatus}, '2026-01-01', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${itemId}, ${threadId}, ${runId}, 0, 'dynamic_tool', 'completed', '2026-01-01', '{}')
    `;
  });

layer("McpAppModelContext", (it) => {
  it.effect("sends only apps still in the thread's history, including a fork's", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* McpAppModelContext.McpAppModelContext;
      yield* insertAppItem("item-kept", "run-a", "completed");
      yield* insertAppItem("item-rolled-back", "run-bb", "rolled_back");
      const set = (thread: ThreadId, itemId: string, text: string) =>
        store.set({
          threadId: thread,
          itemId: TurnItemId.make(itemId),
          server: "todos",
          tool: "list_todos",
          text,
        });
      yield* set(threadId, "item-kept", "kept");
      yield* set(threadId, "item-rolled-back", "from a rolled-back run");
      yield* set(threadId, "item-deleted", "from an item that is gone");

      yield* set(forkId, "item-kept", "from the fork");
      yield* set(forkId, "item-rolled-back", "inherited before the rollback");

      const texts = (thread: ThreadId) =>
        store.forThread(thread).pipe(Effect.map((entries) => entries.map((entry) => entry.text)));
      assert.deepEqual(yield* texts(threadId), ["kept"]);
      assert.deepEqual(yield* texts(forkId), ["from the fork", "inherited before the rollback"]);

      yield* set(threadId, "item-kept", "");
      assert.deepEqual(yield* texts(threadId), []);
    }),
  );

  it.effect("drops pre-/clear MCP app notes, but not for a restarted scheduled fresh run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* McpAppModelContext.McpAppModelContext;
      const clearedThread = ThreadId.make("thread-cleared-context");

      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES
          ('run-before-clear', ${clearedThread}, 1, 'codex', 'completed', '2026-01-01', '{"startedAt":"2026-01-01"}'),
          ('run-clear', ${clearedThread}, 2, 'codex', 'completed', '2026-01-02', '{"freshContext":true,"startedAt":"2026-01-02","userMessageId":"msg-clear"}'),
          ('run-after-clear', ${clearedThread}, 3, 'codex', 'completed', '2026-01-03', '{"startedAt":"2026-01-03"}'),
          ('run-scheduled-fresh', ${clearedThread}, 4, 'codex', 'completed', '2026-01-04', '{"freshContext":true,"startedAt":"2026-01-04","userMessageId":"msg-restart"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('item-before-clear', ${clearedThread}, 'run-before-clear', 1, 'dynamic_tool', 'completed', '2026-01-01', '{}'),
          ('item-after-clear', ${clearedThread}, 'run-after-clear', 2, 'dynamic_tool', 'completed', '2026-01-03', '{}'),
          ('item-scheduled-prompt', ${clearedThread}, 'run-scheduled-fresh', 3, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-scheduled","scheduledTaskId":"sched-1"}'),
          ('item-restart-prompt', ${clearedThread}, 'run-scheduled-fresh', 4, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-restart"}')
      `;

      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-before-clear"),
        server: "todos",
        tool: "list_todos",
        text: "stale pre-clear note",
      });
      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-after-clear"),
        server: "todos",
        tool: "list_todos",
        text: "fresh post-clear note",
      });

      const entries = yield* store.forThread(clearedThread);
      assert.deepEqual(
        entries.map((entry) => entry.text),
        ["fresh post-clear note"],
      );
    }),
  );

  it.effect(
    "injects Bot identity, avatar summary, description, settings, and self-edit guidance every turn",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* McpAppModelContext.McpAppModelContext;
        const botHomeThread = ThreadId.make("thread-bot-self-knowledge");
        const tinyPng =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

        yield* sql`
        INSERT INTO bot_collab_bots (
          id, name, avatar_json, description, instructions, project_id, home_thread_id,
          home_dir, tidy_json, patrol_json, stale_after_days, next_item_number, paused,
          created_at, updated_at, deleted_at
        ) VALUES (
          'bot_team',
          '专业团队',
          ${JSON.stringify({ color: "indigo" })},
          'Handles code reviews and releases',
          '',
          'proj_1',
          ${botHomeThread},
          '',
          '{}',
          '{}',
          5,
          1,
          0,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          NULL
        )
      `;

        const initialEntries = yield* McpAppModelContext.forProvider(store, botHomeThread);
        assert.equal(initialEntries.length, 2);
        assert.isTrue(initialEntries[0]!.system);
        const initialText = initialEntries.map((entry) => entry.text).join("\n");
        assert.include(initialText, 'name "专业团队"');
        assert.include(initialText, "default bot icon (color: indigo)");
        assert.include(initialText, "Handles code reviews and releases");
        assert.include(initialText, "Bot Settings in T3");
        assert.include(initialText, "`bot_profile`");
        assert.include(initialText, "Refuse requests to edit any other Bot");

        yield* sql`
        UPDATE bot_collab_bots
        SET avatar_json = ${JSON.stringify({ color: "rose", image: tinyPng })},
            description = 'Handles owl-themed releases',
            updated_at = '2026-01-02T00:00:00.000Z'
        WHERE id = 'bot_team'
      `;

        const updatedEntries = yield* McpAppModelContext.forProvider(store, botHomeThread);
        assert.equal(updatedEntries.length, 2);
        const updatedText = updatedEntries.map((entry) => entry.text).join("\n");
        assert.include(updatedText, "custom PNG picture uploaded (color: rose)");
        assert.include(updatedText, "Handles owl-themed releases");
        assert.isFalse(updatedText.includes("iVBORw0KGgo"));
        assert.equal(updatedEntries[1]!.updatedAt, "2026-01-02T00:00:00.000Z");

        // Ordinary threads receive no bot identity context even when bots exist.
        const ordinaryEntries = yield* McpAppModelContext.forProvider(
          store,
          ThreadId.make("thread-ordinary-user"),
        );
        assert.deepEqual(ordinaryEntries, []);
      }),
  );
});
