import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { type RawColumnRow, type NewOutboxInput, encodeJson } from "./BotCollabStoreShared.ts";

/** What every part of the store shares: the database, the snapshot version and the two row writers. */
export const makeStoreCtx = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let snapshotVersion = 1;

  const bumpSnapshot = Effect.sync(() => {
    snapshotVersion += 1;
  });

  const bumpSnapshotIf = (cond: unknown) => (cond ? bumpSnapshot : Effect.void);

  const ensureColumn = Effect.fnUntraced(function* (
    table: string,
    column: string,
    definition: string,
  ) {
    const cols = yield* sql<RawColumnRow>`PRAGMA table_info(${sql.literal(table)})`;
    if (!cols.some((c) => c.name === column)) {
      yield* sql`ALTER TABLE ${sql.literal(table)} ADD COLUMN ${sql.literal(column)} ${sql.literal(definition)}`;
    }
  });

  const insertEventRow = (input: {
    readonly runId: string;
    readonly taskId?: string | null;
    readonly eventType: string;
    readonly payload: unknown;
    readonly createdAt: string;
  }) =>
    sql`
      INSERT INTO bot_collab_events (run_id, task_id, event_type, payload_json, created_at)
      VALUES (
        ${input.runId},
        ${input.taskId ?? null},
        ${input.eventType},
        ${encodeJson(input.payload ?? null)},
        ${input.createdAt}
      )
    `.pipe(Effect.asVoid);

  const insertOutboxRow = (input: NewOutboxInput) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const known = yield* sql<{ readonly outbox_id: string }>`
            SELECT outbox_id FROM bot_collab_outbox_keys
            WHERE dedupe_key = ${input.dedupeKey}
            LIMIT 1
          `;
          if (known.length > 0) return;
          yield* sql`
            INSERT OR IGNORE INTO bot_collab_outbox (
              id, dedupe_key, kind, run_id, task_id, project_id, target_thread_id,
              sender_thread_id, wait_for_run_id, text, command_id, message_id, mode,
              status, attempts, last_error, next_attempt_at_ms, created_at, delivered_at
            ) VALUES (
              ${input.id}, ${input.dedupeKey}, ${input.kind}, ${input.runId}, ${input.taskId},
              ${input.projectId}, ${input.targetThreadId}, ${input.senderThreadId},
              ${input.waitForRunId}, ${input.text}, ${input.commandId}, ${input.messageId},
              ${input.mode}, 'pending', 0, NULL, ${input.nextAttemptAtMs}, ${input.createdAt}, NULL
            )
          `;
          yield* sql`
            INSERT OR IGNORE INTO bot_collab_outbox_keys (dedupe_key, outbox_id)
            SELECT dedupe_key, id FROM bot_collab_outbox WHERE dedupe_key = ${input.dedupeKey}
          `;
        }),
      )
      .pipe(Effect.asVoid);

  return {
    sql,
    bumpSnapshot,
    bumpSnapshotIf,
    bumpVersion: () => {
      snapshotVersion += 1;
    },
    version: () => snapshotVersion,
    insertEventRow,
    insertOutboxRow,
    ensureColumn,
  };
});

export type StoreCtx = Effect.Success<typeof makeStoreCtx>;
