import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  OUTBOX_QUEUE_NOTICE_PREFIX,
  type RawOutboxRow,
  type RawCheckpointRow,
  decodeOutbox,
  encodeJson,
  taskAlertPrefixes,
} from "./BotCollabStoreShared.ts";

export const makeOutboxOps = (
  ctx: StoreCtx,
  items: Pick<
    BotCollabStore["Service"],
    "getItem" | "getItemByWorkerTask" | "linkItemRun" | "updateItem"
  >,
) => {
  const { sql, bumpSnapshot, bumpSnapshotIf, insertEventRow, insertOutboxRow } = ctx;

  const appendEvent: BotCollabStore["Service"]["appendEvent"] = (input) => {
    const insert = insertEventRow(input);
    if (input.dedupeKey === undefined)
      return insert.pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );
    const { dedupeKey } = input;
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql`
            SELECT 1 FROM bot_collab_events
            WHERE event_type = ${input.eventType}
              AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.dedupeKey') END = ${dedupeKey}
            LIMIT 1
          `;
          if (existing !== undefined) return false;
          yield* insert;
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.asVoid, Effect.orDie);
  };

  const enqueueOutbox: BotCollabStore["Service"]["enqueueOutbox"] = (input) =>
    insertOutboxRow(input).pipe(Effect.orDie);

  const getQueuedWakeSources: BotCollabStore["Service"]["getQueuedWakeSources"] = (messageIds) =>
    messageIds.length === 0
      ? Effect.succeed([])
      : sql<RawOutboxRow & { readonly combined: number }>`
          SELECT o.*, EXISTS (
            SELECT 1 FROM bot_collab_outbox_keys k
            WHERE k.outbox_id = o.id AND k.dedupe_key <> o.dedupe_key
          ) AS combined
          FROM bot_collab_outbox o
          WHERE o.kind = 'coordinator_wake' AND o.message_id IN ${sql.in(messageIds)}
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ ...decodeOutbox(row), combined: row.combined === 1 })),
          ),
          Effect.orDie,
        );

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
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [item] = yield* sql<RawOutboxRow>`
        SELECT * FROM bot_collab_outbox WHERE id = ${id} AND status = 'pending'
      `;
          if (!item) return null;
          if (item.task_id !== null && item.dedupe_key.startsWith("task-terminal:")) {
            const expectedAttempt = item.dedupe_key.split(":")[2];
            const [current] = yield* sql<{ readonly id: string }>`
          SELECT id FROM bot_collab_tasks
          WHERE id = ${item.task_id} AND COALESCE(dispatch_id, 'queued') = ${expectedAttempt ?? null}
            AND status IN ('completed', 'failed', 'cancelled')
        `;
            if (!current) {
              yield* sql`UPDATE bot_collab_outbox SET status = 'dead', last_error = 'Worker attempt superseded.' WHERE id = ${id}`;
              return null;
            }
          }
          const prefixes = taskAlertPrefixes(item.dedupe_key);
          if (item.task_id !== null && prefixes.length > 0) {
            const [kind, , dispatchId] = item.dedupe_key.split(":");
            const keySuffix = item.dedupe_key.slice(
              `${kind}:${item.task_id}:${dispatchId}:`.length,
            );
            const [current] = yield* sql<{ readonly id: string }>`
          SELECT task.id FROM bot_collab_tasks task
          WHERE task.id = ${item.task_id}
            AND task.takeover_state IS NULL
            AND COALESCE(task.merge_state, '') != 'merging'
            AND task.dispatch_id = ${dispatchId ?? null}
            AND (${item.sender_thread_id} IS NULL OR task.worker_thread_id = ${item.sender_thread_id})
            AND CASE ${kind ?? ""}
              WHEN 'fail' THEN task.status = 'failed'
              WHEN 'stuck' THEN task.status = 'stuck'
                AND COALESCE(task.last_activity_at, task.updated_at) = ${keySuffix}
              WHEN 'stuck-rewake' THEN task.status = 'stuck'
                AND ${keySuffix} GLOB task.stuck_notified_at || ':*'
              WHEN 'work-limit' THEN task.status IN ('running', 'stuck')
              ELSE 0
            END
            AND NOT EXISTS (
              SELECT 1 FROM bot_collab_outbox newer
              WHERE newer.task_id = task.id AND newer.kind = 'coordinator_wake'
                AND (newer.created_at, newer.rowid) > (${item.created_at},
                  (SELECT rowid FROM bot_collab_outbox WHERE id = ${id}))
                AND EXISTS (SELECT 1 FROM json_each(${encodeJson(prefixes)})
                  WHERE newer.dedupe_key GLOB value || '*')
                AND substr(newer.dedupe_key, instr(newer.dedupe_key, ':') + 1)
                  GLOB ${`${item.task_id}:${dispatchId ?? ""}:*`}
            )
        `;
            if (!current) {
              yield* sql`
            UPDATE bot_collab_outbox SET status = 'dead', last_error = 'Alert superseded.'
            WHERE id = ${id}
          `;
              return null;
            }
          }
          const rows = yield* sql<{ readonly text: string }>`
        UPDATE bot_collab_outbox SET send_attempted = 1 WHERE id = ${id} RETURNING text
      `;
          const text = rows[0]?.text;
          if (text === undefined) return null;
          // Older versions appended watchdog wakes to other pending messages without their own row.
          return text
            .split(/\n\n(?=\[)/)
            .filter(
              (section, index) =>
                index === 0 || !/^\[Bot (?:Watchdog Alert|Worker Escalation)\]/.test(section),
            )
            .join("\n\n");
        }),
      )
      .pipe(Effect.orDie);

  const acknowledgeOutbox: BotCollabStore["Service"]["acknowledgeOutbox"] = (id, now) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [delivery] = yield* sql<{
            readonly run_id: string;
            readonly task_id: string | null;
            readonly kind: string;
          }>`
        SELECT m.run_id, o.task_id, o.kind
        FROM bot_collab_outbox o
        JOIN orchestration_v2_projection_messages m
          ON m.message_id = o.message_id AND m.thread_id = o.target_thread_id
        WHERE o.id = ${id} AND o.status = 'pending' AND m.run_id IS NOT NULL
      `;
          if (!delivery) return null;
          yield* sql`
        UPDATE bot_collab_outbox
        SET status = 'delivered', delivered_at = ${now}, last_error = NULL, text = ''
        WHERE id = ${id}
      `;
          if (delivery.kind !== "coordinator_wake" || delivery.task_id === null) return false;
          const item = yield* items.getItemByWorkerTask(delivery.task_id);
          if (!item || item.state === "dropped") return false;
          yield* items.linkItemRun({
            botId: item.botId,
            itemId: item.id,
            runId: delivery.run_id,
            now,
          });
          return true;
        }),
      )
      .pipe(
        Effect.tap(bumpSnapshotIf),
        Effect.map((linked) => linked !== null),
        Effect.orDie,
      );

  const deferOutbox: BotCollabStore["Service"]["deferOutbox"] = (id, nextAttemptAtMs) =>
    sql`
      UPDATE bot_collab_outbox SET next_attempt_at_ms = ${nextAttemptAtMs}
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

  const markOutboxDead: BotCollabStore["Service"]["markOutboxDead"] = (id, error, now) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [letter] = yield* sql<{ readonly dedupe_key: string }>`
        UPDATE bot_collab_outbox
        SET status = 'dead', last_error = ${error}
        WHERE id = ${id} AND status = 'pending'
        RETURNING dedupe_key
      `;
          if (!letter?.dedupe_key.startsWith("peer-wake:")) return false;
          const requestId = letter.dedupe_key.slice("peer-wake:".length);
          const [peer] = yield* sql<{ readonly status: string; readonly item_id: string | null }>`
        SELECT status, item_id FROM bot_collab_peer_requests WHERE id = ${requestId}
      `;
          if (!peer || (peer.status !== "pending" && peer.status !== "accepted")) return false;
          if (peer.item_id !== null) {
            const item = yield* items.getItem(peer.item_id);
            if (!item || item.closedAt !== null) return false;
            yield* items.updateItem({ itemId: item.id, state: "dropped", closeNote: error, now });
          }
          yield* sql`
        UPDATE bot_collab_peer_requests
        SET status = 'refused', refusal_reason = ${error}, resolved_at = ${now}
        WHERE id = ${requestId}
      `;
          yield* sql`
        UPDATE bot_collab_timeline
        SET status = 'refused', secondary_detail = ${error}, no_action_needed = 1, updated_at = ${now}
        WHERE related_peer_request_id = ${requestId}
      `;
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.asVoid, Effect.orDie);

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
    getQueuedWakeSources,
    addQuietEvent,
    hasQuietEvent,
    hasQuietEventLike,
    listUndeliveredQuietEvents,
    markQuietEventsDelivered,
    appendLineToPendingWake,
    listPendingOutbox,
    claimOutboxSend,
    acknowledgeOutbox,
    deferOutbox,
    listStalledOutbox,
    markOutboxQueueNoticed,
    markOutboxRetry,
    markOutboxDead,
    getCheckpoint,
    saveCheckpoint,
  };
};
