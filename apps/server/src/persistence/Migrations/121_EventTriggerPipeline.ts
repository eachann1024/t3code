import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN event_pipeline_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_triggered_at TEXT`;
  yield* sql`ALTER TABLE scheduled_task_webhook_pending ADD COLUMN collected_requests_json TEXT`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_source_state (
      source_id TEXT PRIMARY KEY,
      cursor TEXT,
      watermark TEXT,
      seen_hashes_json TEXT NOT NULL DEFAULT '{}',
      last_snapshot_json TEXT,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      last_healthy_at TEXT,
      truncated INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
});
