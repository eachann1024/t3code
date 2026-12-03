import * as Effect from "effect/Effect";
import * as BotVault from "./BotVault.ts";
import { type BotTimelineRecord } from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { type RawTimelineRow, decodeTimeline } from "./BotCollabStoreShared.ts";

export const makeTimelineOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot, bumpVersion, insertOutboxRow } = ctx;

  const getPendingWrapUp: BotCollabStore["Service"]["getPendingWrapUp"] = (botId) =>
    sql<{ readonly request_id: string }>`
      SELECT request_id FROM bot_collab_pending_wrap_ups
      WHERE bot_id = ${botId} AND ready_record_id IS NULL
    `.pipe(
      Effect.map((rows) => rows[0]?.request_id ?? null),
      Effect.orDie,
    );

  const requestPendingWrapUp: BotCollabStore["Service"]["requestPendingWrapUp"] = (botId) =>
    sql`
      INSERT INTO bot_collab_pending_wrap_ups (bot_id, request_id)
      VALUES (${botId}, lower(hex(randomblob(16))))
      ON CONFLICT(bot_id) DO UPDATE SET request_id = excluded.request_id, ready_record_id = NULL
      WHERE ready_record_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM bot_collab_timeline t
        WHERE t.id = bot_collab_pending_wrap_ups.ready_record_id AND t.status = 'ready'
      )
    `.pipe(Effect.orDie, Effect.andThen(getPendingWrapUp(botId)));

  const discardReadyWrapUp: BotCollabStore["Service"]["discardReadyWrapUp"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const changed = yield* sql`
            UPDATE bot_collab_timeline
            SET status = 'failed', updated_at = ${input.now},
                detail = json_set(COALESCE(detail, '{}'), '$.error', ${input.reason})
            WHERE id = ${input.recordId} AND kind = 'wrap_up' AND status = 'ready'
            RETURNING id
          `;
          yield* sql`
            DELETE FROM bot_collab_pending_wrap_ups WHERE ready_record_id = ${input.recordId}
          `;
          return changed.length > 0;
        }),
      )
      .pipe(
        Effect.tap((changed) => (changed ? bumpSnapshot : Effect.void)),
        Effect.orDie,
      );

  const listPendingWrapUpBotIds = sql<{ readonly bot_id: string }>`
    SELECT bot_id FROM bot_collab_pending_wrap_ups WHERE ready_record_id IS NULL
  `.pipe(
    Effect.map((rows) => rows.map((row) => row.bot_id)),
    Effect.orDie,
  );

  const finishPendingWrapUp = Effect.fn("BotCollabStore.finishPendingWrapUp")(function* (
    input: Parameters<BotCollabStore["Service"]["finishPendingWrapUp"]>[0],
  ) {
    const record = input.record;
    const hide = record === undefined && input.wake === undefined ? null : yield* secretRedactor;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const matched =
            record === undefined
              ? yield* sql`
                DELETE FROM bot_collab_pending_wrap_ups
                WHERE bot_id = ${input.botId} AND request_id = ${input.requestId} AND ready_record_id IS NULL
                RETURNING bot_id
              `
              : yield* sql`
                UPDATE bot_collab_pending_wrap_ups SET ready_record_id = ${record.id}
                WHERE bot_id = ${input.botId} AND request_id = ${input.requestId} AND ready_record_id IS NULL
                RETURNING bot_id
              `;
          if (matched.length === 0) return false;
          if (record !== undefined && hide !== null) {
            yield* insertSafeTimelineRecord({
              ...record,
              detail: record.detail === null ? null : hide(record.detail),
            });
          }
          if (input.wake !== undefined && hide !== null) {
            yield* insertOutboxRow({ ...input.wake, text: hide(input.wake.text) });
          }
          return true;
        }),
      )
      .pipe(Effect.orDie);
  });

  // Timeline records
  // Every conversation line passes here, so a worker's question, an approval or an answer that
  // carries a password is blanked before it is stored or sent to a browser.
  const secretRedactor = Effect.promise(() => BotVault.secretRedactor());

  const insertTimelineRecord: BotCollabStore["Service"]["insertTimelineRecord"] = Effect.fn(
    "BotCollabStore.insertTimelineRecord",
  )(function* (unsafeRecord) {
    const hide = yield* secretRedactor;
    const record = {
      ...unsafeRecord,
      title: hide(unsafeRecord.title),
      detail: unsafeRecord.detail === null ? null : hide(unsafeRecord.detail),
      secondaryDetail:
        unsafeRecord.secondaryDetail === null ? null : hide(unsafeRecord.secondaryDetail),
    };
    return yield* insertSafeTimelineRecord(record);
  });

  const insertSafeTimelineRecord = (record: BotTimelineRecord) =>
    sql`
      INSERT OR IGNORE INTO bot_collab_timeline (
        id, bot_id, thread_id, kind, anchor_run_id, anchor_message_id,
        title, detail, secondary_detail, status, no_action_needed,
        related_task_id, related_peer_bot_id, related_peer_request_id,
        related_batch_id, related_thread_id, looked_at, found, created_at, updated_at
      ) VALUES (
        ${record.id}, ${record.botId}, ${record.threadId}, ${record.kind},
        ${record.anchorRunId}, ${record.anchorMessageId}, ${record.title},
        ${record.detail}, ${record.secondaryDetail}, ${record.status},
        ${record.noActionNeeded ? 1 : 0}, ${record.relatedTaskId},
        ${record.relatedPeerBotId}, ${record.relatedPeerRequestId},
        ${record.relatedBatchId}, ${record.relatedThreadId ?? null}, ${record.lookedAt}, ${record.found},
        ${record.createdAt}, ${record.updatedAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(record),
      Effect.orDie,
    );

  const updateTimelineRecord: BotCollabStore["Service"]["updateTimelineRecord"] = Effect.fn(
    "BotCollabStore.updateTimelineRecord",
  )(function* (unsafeInput) {
    const hide = yield* secretRedactor;
    const hideOptional = <T extends string | null | undefined>(text: T) =>
      (typeof text === "string" ? hide(text) : text) as T;
    return yield* updateSafeTimelineRecord({
      ...unsafeInput,
      title: hideOptional(unsafeInput.title),
      detail: hideOptional(unsafeInput.detail),
      secondaryDetail: hideOptional(unsafeInput.secondaryDetail),
    });
  });

  const updateSafeTimelineRecord = (
    input: Parameters<BotCollabStore["Service"]["updateTimelineRecord"]>[0],
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTimelineRow>`
            UPDATE bot_collab_timeline
            SET anchor_run_id = CASE WHEN ${input.anchorRunId !== undefined ? 1 : 0} = 1 THEN ${input.anchorRunId ?? null} ELSE anchor_run_id END,
                title = COALESCE(${input.title ?? null}, title),
                detail = CASE WHEN ${input.detail !== undefined ? 1 : 0} = 1 THEN ${input.detail ?? null} ELSE detail END,
                secondary_detail = CASE WHEN ${input.secondaryDetail !== undefined ? 1 : 0} = 1 THEN ${input.secondaryDetail ?? null} ELSE secondary_detail END,
                status = COALESCE(${input.status ?? null}, status),
                no_action_needed = CASE WHEN ${input.noActionNeeded !== undefined ? 1 : 0} = 1 THEN ${input.noActionNeeded ? 1 : 0} ELSE no_action_needed END,
                looked_at = CASE WHEN ${input.lookedAt !== undefined ? 1 : 0} = 1 THEN ${input.lookedAt ?? null} ELSE looked_at END,
                found = CASE WHEN ${input.found !== undefined ? 1 : 0} = 1 THEN ${input.found ?? null} ELSE found END,
                related_batch_id = CASE WHEN ${input.relatedBatchId !== undefined ? 1 : 0} = 1 THEN ${input.relatedBatchId ?? null} ELSE related_batch_id END,
                updated_at = ${input.now}
            WHERE id = ${input.id}
            RETURNING *
          `;
          if (input.status !== undefined && input.status !== "ready") {
            yield* sql`
              DELETE FROM bot_collab_pending_wrap_ups WHERE ready_record_id = ${input.id}
            `;
          }
          return rows[0] ? decodeTimeline(rows[0]) : null;
        }),
      )
      .pipe(
        Effect.tap((row) => {
          if (row) bumpVersion();
          return Effect.void;
        }),
        Effect.orDie,
      );

  const findTimelineByTaskAndKind: BotCollabStore["Service"]["findTimelineByTaskAndKind"] = (
    input,
  ) =>
    sql<RawTimelineRow>`
      SELECT * FROM bot_collab_timeline
      WHERE related_task_id = ${input.relatedTaskId} AND kind = ${input.kind}
      ORDER BY created_at DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const findTimelineByPeerRequest: BotCollabStore["Service"]["findTimelineByPeerRequest"] = (
    peerRequestId,
  ) =>
    sql<RawTimelineRow>`
      SELECT * FROM bot_collab_timeline
      WHERE related_peer_request_id = ${peerRequestId}
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTimeline)),
      Effect.orDie,
    );

  const getLatestRunningPatrolTimeline: BotCollabStore["Service"]["getLatestRunningPatrolTimeline"] =
    (botId) =>
      sql<RawTimelineRow>`
        SELECT * FROM bot_collab_timeline
        WHERE bot_id = ${botId} AND kind = 'patrol_divider' AND status = 'running'
        ORDER BY created_at DESC LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
        Effect.orDie,
      );

  const getReadyWrapUpForThread: BotCollabStore["Service"]["getReadyWrapUpForThread"] = (
    threadId,
  ) =>
    sql<RawTimelineRow>`
      SELECT t.* FROM bot_collab_bots b
      JOIN bot_collab_pending_wrap_ups w ON w.bot_id = b.id
      JOIN bot_collab_timeline t ON t.id = w.ready_record_id AND t.status = 'ready'
      WHERE b.home_thread_id = ${threadId} AND b.deleted_at IS NULL AND b.paused = 0
        AND COALESCE(json_extract(b.wrap_up_json, '$.on'), 1) = 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const getTimelineRecord: BotCollabStore["Service"]["getTimelineRecord"] = (id) =>
    sql<RawTimelineRow>`SELECT * FROM bot_collab_timeline WHERE id = ${id}`.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const getLatestTimelineOfKind: BotCollabStore["Service"]["getLatestTimelineOfKind"] = (input) =>
    (input.status === undefined
      ? sql<RawTimelineRow>`
          SELECT * FROM bot_collab_timeline
          WHERE bot_id = ${input.botId} AND kind = ${input.kind}
          ORDER BY created_at DESC LIMIT 1
        `
      : sql<RawTimelineRow>`
          SELECT * FROM bot_collab_timeline
          WHERE bot_id = ${input.botId} AND kind = ${input.kind} AND status = ${input.status}
          ORDER BY created_at DESC LIMIT 1
        `
    ).pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  return {
    getPendingWrapUp,
    requestPendingWrapUp,
    discardReadyWrapUp,
    listPendingWrapUpBotIds,
    finishPendingWrapUp,
    insertTimelineRecord,
    updateTimelineRecord,
    findTimelineByTaskAndKind,
    findTimelineByPeerRequest,
    getLatestRunningPatrolTimeline,
    getReadyWrapUpForThread,
    getTimelineRecord,
    getLatestTimelineOfKind,
  };
};
