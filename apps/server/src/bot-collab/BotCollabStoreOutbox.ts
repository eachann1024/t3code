import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  OUTBOX_QUEUE_NOTICE_PREFIX,
  type RawOutboxRow,
  type RawCheckpointRow,
  decodeOutbox,
} from "./BotCollabStoreShared.ts";

export const makeOutboxOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot, insertEventRow, insertOutboxRow } = ctx;

  const appendEvent: BotCollabStore["Service"]["appendEvent"] = (input) =>
    insertEventRow(input).pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.orDie,
    );

  const enqueueOutbox: BotCollabStore["Service"]["enqueueOutbox"] = (input) =>
    insertOutboxRow(input).pipe(Effect.orDie);

  const enqueueWakeMerging: BotCollabStore["Service"]["enqueueWakeMerging"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const same = yield* sql<{ readonly outbox_id: string }>`
            SELECT outbox_id FROM bot_collab_outbox_keys
            WHERE dedupe_key = ${input.dedupeKey}
            LIMIT 1
          `;
          if (same.length > 0) return;
          if (input.taskId !== null) {
            const merged = yield* sql<{ readonly id: string }>`
              UPDATE bot_collab_outbox
              SET text = text || char(10) || char(10) || ${input.text}
              WHERE id = (
                SELECT id FROM bot_collab_outbox
                WHERE kind = 'coordinator_wake'
                  AND status = 'pending'
                  AND send_attempted = 0
                  AND target_thread_id = ${input.targetThreadId}
                  AND task_id = ${input.taskId}
                  -- A done: letter may be held for batching; anything else must not ride along and wait.
                  AND (${input.dedupeKey.startsWith("done:") ? 1 : 0} = 1
                    OR substr(dedupe_key, 1, 5) <> 'done:')
                ORDER BY created_at ASC
                LIMIT 1
              )
              RETURNING id
            `;
            const mergedId = merged[0]?.id;
            if (mergedId !== undefined) {
              yield* sql`
                INSERT INTO bot_collab_outbox_keys (dedupe_key, outbox_id)
                VALUES (${input.dedupeKey}, ${mergedId})
              `;
              return;
            }
          }
          yield* insertOutboxRow(input);
        }),
      )
      .pipe(Effect.orDie);

  const addQuietEvent: BotCollabStore["Service"]["addQuietEvent"] = (input) =>
    sql<{ readonly id: string }>`
      INSERT OR IGNORE INTO bot_collab_quiet_events (id, thread_id, dedupe_key, text, created_at)
      VALUES (${input.id}, ${input.threadId}, ${input.dedupeKey}, ${input.text}, ${input.createdAt})
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const hasQuietEvent: BotCollabStore["Service"]["hasQuietEvent"] = (dedupeKey) =>
    sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM bot_collab_quiet_events WHERE dedupe_key = ${dedupeKey} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const hasQuietEventLike: BotCollabStore["Service"]["hasQuietEventLike"] = (prefix) =>
    sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM bot_collab_quiet_events
      WHERE substr(dedupe_key, 1, ${prefix.length}) = ${prefix}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const listUndeliveredQuietEvents: BotCollabStore["Service"]["listUndeliveredQuietEvents"] = (
    threadId,
  ) =>
    sql<{ readonly text: string; readonly created_at: string }>`
      SELECT text, created_at FROM bot_collab_quiet_events
      WHERE thread_id = ${threadId} AND delivered_at IS NULL AND text <> ''
      ORDER BY created_at ASC
      LIMIT 200
    `.pipe(
      Effect.map((rows) => rows.map((row) => ({ text: row.text, createdAt: row.created_at }))),
      Effect.orDie,
    );

  const markQuietEventsDelivered: BotCollabStore["Service"]["markQuietEventsDelivered"] = (input) =>
    sql`
      UPDATE bot_collab_quiet_events
      SET delivered_at = ${input.now}, text = ''
      WHERE thread_id = ${input.threadId}
        AND delivered_at IS NULL
        AND created_at <= ${input.uptoIso}
    `.pipe(Effect.asVoid, Effect.orDie);

  const compressWakeForQuietEvent = (raw: string): string => {
    const singleLine = raw.replace(/\s+/g, " ").trim();
    const prefix = "[Important] ";
    const maxLen = 280;
    const full = `${prefix}${singleLine}`;
    if (full.length <= maxLen) return full;
    const anchors = Array.from(
      new Set(
        singleLine.match(/(?:itemId|taskId|questionId|gateId)\s*[:=]\s*[^\s,;)\]"']+/gi) ?? [],
      ),
    );
    const missingAnchors = anchors.filter((anchor) => !full.slice(0, maxLen - 1).includes(anchor));
    if (missingAnchors.length === 0) {
      return `${full.slice(0, maxLen - 1).trimEnd()}…`;
    }
    const suffix = ` [${missingAnchors.join(", ")}]`;
    const bodyBudget = Math.max(prefix.length + 12, maxLen - suffix.length - 1);
    return `${full.slice(0, bodyBudget).trimEnd()}…${suffix}`.slice(0, maxLen);
  };

  const absorbPendingCoordinatorWakes: BotCollabStore["Service"]["absorbPendingCoordinatorWakes"] =
    (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const pendingRows = yield* sql<{
              readonly id: string;
              readonly text: string;
            }>`
            SELECT id, text FROM bot_collab_outbox
            WHERE target_thread_id = ${input.threadId}
              AND kind = 'coordinator_wake'
              AND status = 'pending'
              AND send_attempted = 0
            ORDER BY created_at ASC
          `;
            for (const row of pendingRows) {
              const line = compressWakeForQuietEvent(row.text);
              yield* sql`
              INSERT OR IGNORE INTO bot_collab_quiet_events (id, thread_id, dedupe_key, text, created_at)
              VALUES (${`absorbed_${row.id}`}, ${input.threadId}, ${`absorbed:${row.id}`}, ${line}, ${input.now})
            `;
              yield* sql`
              UPDATE bot_collab_outbox
              SET status = 'delivered', delivered_at = ${input.now}, last_error = NULL
              WHERE id = ${row.id} AND status = 'pending' AND send_attempted = 0
            `;
            }
            return pendingRows.length;
          }),
        )
        .pipe(Effect.orDie);

  const appendLineToPendingWake: BotCollabStore["Service"]["appendLineToPendingWake"] = Effect.fn(
    "BotCollabStore.appendLineToPendingWake",
  )(function* (input) {
    for (const dedupeKey of input.dedupeKeys) {
      const rows = yield* sql<{ readonly id: string }>`
        UPDATE bot_collab_outbox
        SET text = text || char(10) || ${input.line}
        WHERE id = (
          SELECT k.outbox_id
          FROM bot_collab_outbox_keys k
          JOIN bot_collab_outbox o ON o.id = k.outbox_id
          WHERE k.dedupe_key = ${dedupeKey}
            AND o.kind = 'coordinator_wake'
            AND o.status = 'pending'
            AND o.send_attempted = 0
        )
        RETURNING id
      `;
      if (rows.length > 0) return true;
    }
    return false;
  }, Effect.orDie);

  const listPendingOutbox: BotCollabStore["Service"]["listPendingOutbox"] = (nowMs) =>
    sql<RawOutboxRow>`
      SELECT * FROM bot_collab_outbox
      WHERE status = 'pending' AND next_attempt_at_ms <= ${nowMs}
      ORDER BY next_attempt_at_ms ASC, created_at ASC
      LIMIT 50
    `.pipe(
      Effect.map((rows) => rows.map(decodeOutbox)),
      Effect.orDie,
    );

  const claimOutboxSend: BotCollabStore["Service"]["claimOutboxSend"] = (id) =>
    sql<{ readonly text: string }>`
      UPDATE bot_collab_outbox
      SET send_attempted = 1
      WHERE id = ${id} AND status = 'pending'
      RETURNING text
    `.pipe(
      Effect.map((rows) => rows[0]?.text ?? null),
      Effect.orDie,
    );

  const markOutboxDelivered: BotCollabStore["Service"]["markOutboxDelivered"] = (id, now) =>
    sql`
      UPDATE bot_collab_outbox
      SET status = 'delivered', delivered_at = ${now}, last_error = NULL
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const listStalledOutbox: BotCollabStore["Service"]["listStalledOutbox"] = Effect.fn(
    "BotCollabStore.listStalledOutbox",
  )(function* (before) {
    // The IN clause matches the recovery index so the scan can start with queued runs.
    const rows = yield* sql<{
      readonly id: string;
      readonly task_id: string | null;
      readonly target_thread_id: string;
      readonly notice_thread_id: string;
      readonly notice_run_id: string | null;
      readonly queued_run_id: string;
      readonly active_attempt_id: string;
      readonly already_noticed: 0 | 1;
    }>`
      SELECT o.id, o.task_id, o.target_thread_id,
             COALESCE(coordinator.thread_id, o.target_thread_id) AS notice_thread_id,
             CASE WHEN coordinator.thread_id IS NULL OR coordinator.thread_id = o.target_thread_id
               THEN queued.run_id
               ELSE (
                 SELECT recent.run_id FROM orchestration_v2_projection_runs recent
                 WHERE recent.thread_id = coordinator.thread_id AND recent.status <> 'rolled_back'
                 ORDER BY recent.ordinal DESC LIMIT 1
               )
             END AS notice_run_id,
             queued.run_id AS queued_run_id,
             json_extract(queued.payload_json, '$.activeAttemptId') AS active_attempt_id,
             notice.turn_item_id IS NOT NULL AS already_noticed
      FROM orchestration_v2_projection_runs queued
      CROSS JOIN orchestration_v2_projection_messages m
        ON m.run_id = queued.run_id AND m.thread_id = queued.thread_id
      CROSS JOIN bot_collab_outbox o
        ON o.message_id = m.message_id AND o.target_thread_id = m.thread_id
      JOIN orchestration_v2_projection_threads target
        ON target.thread_id = o.target_thread_id
        AND target.deleted_at IS NULL AND target.archived_at IS NULL
      LEFT JOIN bot_collab_runs batch ON batch.id = o.run_id
      LEFT JOIN orchestration_v2_projection_threads coordinator
        ON coordinator.thread_id = batch.coordinator_thread_id
        AND coordinator.deleted_at IS NULL AND coordinator.archived_at IS NULL
      LEFT JOIN orchestration_v2_projection_turn_items notice
        ON notice.turn_item_id = (${OUTBOX_QUEUE_NOTICE_PREFIX} || o.id)
      WHERE queued.status = 'queued'
        AND queued.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND queued.requested_at <= ${before}
        AND json_type(queued.payload_json, '$.activeAttemptId') = 'text'
        AND o.status = 'delivered' AND o.queue_noticed_at IS NULL
      ORDER BY queued.requested_at ASC, o.id ASC
      LIMIT 50
    `;
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      targetThreadId: row.target_thread_id,
      noticeThreadId: row.notice_thread_id,
      noticeRunId: row.notice_run_id,
      queuedRunId: row.queued_run_id,
      activeAttemptId: row.active_attempt_id,
      alreadyNoticed: row.already_noticed === 1,
    }));
  }, Effect.orDie);

  const markOutboxQueueNoticed: BotCollabStore["Service"]["markOutboxQueueNoticed"] = Effect.fn(
    "BotCollabStore.markOutboxQueueNoticed",
  )(function* (id, now) {
    yield* sql`
      UPDATE bot_collab_outbox SET queue_noticed_at = ${now}
      WHERE id = ${id} AND queue_noticed_at IS NULL
    `;
  }, Effect.orDie);

  const markOutboxRetry: BotCollabStore["Service"]["markOutboxRetry"] = (
    id,
    error,
    nextAttemptAtMs,
  ) =>
    sql`
      UPDATE bot_collab_outbox
      SET attempts = attempts + 1, last_error = ${error}, next_attempt_at_ms = ${nextAttemptAtMs}
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const markOutboxDead: BotCollabStore["Service"]["markOutboxDead"] = (id, error) =>
    sql`
      UPDATE bot_collab_outbox
      SET status = 'dead', last_error = ${error}
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const getCheckpoint: BotCollabStore["Service"]["getCheckpoint"] = (name) =>
    sql<RawCheckpointRow>`
      SELECT last_sequence FROM bot_collab_checkpoints WHERE name = ${name} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? rows[0].last_sequence : null)),
      Effect.orDie,
    );

  const saveCheckpoint: BotCollabStore["Service"]["saveCheckpoint"] = (name, lastSequence, now) =>
    sql`
      INSERT INTO bot_collab_checkpoints (name, last_sequence, updated_at)
      VALUES (${name}, ${lastSequence}, ${now})
      ON CONFLICT(name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  return {
    appendEvent,
    enqueueOutbox,
    enqueueWakeMerging,
    addQuietEvent,
    hasQuietEvent,
    hasQuietEventLike,
    listUndeliveredQuietEvents,
    markQuietEventsDelivered,
    absorbPendingCoordinatorWakes,
    appendLineToPendingWake,
    listPendingOutbox,
    claimOutboxSend,
    markOutboxDelivered,
    listStalledOutbox,
    markOutboxQueueNoticed,
    markOutboxRetry,
    markOutboxDead,
    getCheckpoint,
    saveCheckpoint,
  };
};
