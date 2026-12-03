import * as Effect from "effect/Effect";
import { type BotItemRecord } from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { type RawItemRow, encodeJson, decodeItem } from "./BotCollabStoreShared.ts";

export const makeItemsOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshotIf } = ctx;

  const openItem: BotCollabStore["Service"]["openItem"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const botRows = yield* sql<{ readonly next_item_number: number }>`
            SELECT next_item_number FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const number = botRows[0]?.next_item_number;
          if (number === undefined) return null;
          yield* sql`
            UPDATE bot_collab_bots
            SET next_item_number = next_item_number + 1
            WHERE id = ${input.botId}
          `;
          const closedAt = input.state === "done" || input.state === "dropped" ? input.now : null;
          const initialTaskIds = [
            ...new Set(
              input.workerTaskIds ?? (input.workerTaskId !== null ? [input.workerTaskId] : []),
            ),
          ];
          yield* sql`
            INSERT INTO bot_collab_items (
              id, bot_id, number, title, origin, origin_detail, source_bot_id,
              assignee_type, assignee_label, worker_task_id, worker_task_ids_json, auto_close, state, waiting_reason,
              close_note, last_moved_at, created_at, updated_at, closed_at
            ) VALUES (
              ${input.id}, ${input.botId}, ${number}, ${input.title}, ${input.origin},
              ${input.originDetail}, ${input.sourceBotId}, ${input.assigneeType},
              ${input.assigneeLabel}, ${input.workerTaskId},
              ${initialTaskIds.length > 0 ? encodeJson(initialTaskIds) : null},
              ${input.autoClose === true ? 1 : 0}, ${input.state},
              ${input.waitingReason}, NULL, ${input.now}, ${input.now}, ${input.now}, ${closedAt}
            )
          `;
          const rows = yield* sql<RawItemRow>`
            SELECT * FROM bot_collab_items WHERE id = ${input.id} LIMIT 1
          `;
          return rows[0] ? decodeItem(rows[0]) : null;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const updateItem: BotCollabStore["Service"]["updateItem"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<RawItemRow>`
            SELECT * FROM bot_collab_items WHERE id = ${input.itemId} LIMIT 1
          `;
          const existing = existingRows[0] ? decodeItem(existingRows[0]) : null;
          if (
            !existing ||
            (input.expected &&
              (existing.state !== input.expected.state ||
                existing.updatedAt !== input.expected.updatedAt))
          )
            return null;
          const expected = input.expectedOpenUpdate;
          if (expected !== undefined) {
            const linked =
              existing.workerTaskIds ?? (existing.workerTaskId ? [existing.workerTaskId] : []);
            if (
              existing.updatedAt !== expected.at ||
              existing.closedAt !== null ||
              existing.state === "done" ||
              existing.state === "dropped" ||
              existing.autoClose !== true ||
              linked.length !== expected.taskIds.length ||
              linked.some((id, index) => id !== expected.taskIds[index])
            )
              return null;
          }
          const nextState = input.state ?? existing.state;
          const nextClosedAt =
            nextState === "done" || nextState === "dropped"
              ? (existing.closedAt ?? input.now)
              : null;
          const nextLastMovedAt = input.bumpMovedAt === false ? existing.lastMovedAt : input.now;
          const existingTaskIds =
            existing.workerTaskIds ?? (existing.workerTaskId ? [existing.workerTaskId] : []);
          const nextWorkerTaskId =
            input.workerTaskId === undefined ? existing.workerTaskId : input.workerTaskId;
          const nextWorkerTaskIds =
            input.workerTaskIds !== undefined
              ? [...new Set(input.workerTaskIds)]
              : input.workerTaskId !== undefined && input.workerTaskId !== null
                ? [...new Set([...existingTaskIds, input.workerTaskId])]
                : existingTaskIds;
          const next: BotItemRecord = {
            ...existing,
            title: input.title ?? existing.title,
            assigneeType: input.assigneeType ?? existing.assigneeType,
            assigneeLabel:
              input.assigneeLabel === undefined ? existing.assigneeLabel : input.assigneeLabel,
            workerTaskId: nextWorkerTaskId,
            workerTaskIds: nextWorkerTaskIds,
            autoClose: input.autoClose === undefined ? existing.autoClose : input.autoClose,
            state: nextState,
            waitingReason:
              input.waitingReason === undefined ? existing.waitingReason : input.waitingReason,
            closeNote: input.closeNote === undefined ? existing.closeNote : input.closeNote,
            conclusion: input.conclusion === undefined ? existing.conclusion : input.conclusion,
            board: input.board === undefined ? existing.board : input.board,
            // Finishing again after a reopen is a new thing to look at.
            seenAt: nextClosedAt === null || existing.closedAt === null ? null : existing.seenAt,
            lastMovedAt: nextLastMovedAt,
            updatedAt: input.now,
            closedAt: nextClosedAt,
          };
          yield* sql`
            UPDATE bot_collab_items
            SET title = ${next.title},
                assignee_type = ${next.assigneeType},
                assignee_label = ${next.assigneeLabel},
                worker_task_id = ${next.workerTaskId},
                worker_task_ids_json = ${nextWorkerTaskIds.length > 0 ? encodeJson(nextWorkerTaskIds) : null},
                auto_close = ${next.autoClose === true ? 1 : 0},
                state = ${next.state},
                waiting_reason = ${next.waitingReason},
                close_note = ${next.closeNote},
                conclusion = ${next.conclusion ?? null},
                board_json = ${next.board ? encodeJson(next.board) : null},
                seen_at = ${next.seenAt ?? null},
                last_moved_at = ${next.lastMovedAt},
                updated_at = ${next.updatedAt},
                closed_at = ${next.closedAt}
            WHERE id = ${next.id}
          `;
          if (existing.closedAt === null && next.closedAt !== null) {
            yield* sql`
              INSERT INTO bot_collab_pending_wrap_ups (bot_id, request_id)
              SELECT ${next.botId}, lower(hex(randomblob(16))) WHERE true
              ON CONFLICT(bot_id) DO UPDATE SET request_id = excluded.request_id, ready_record_id = NULL
            `;
          } else if (existing.closedAt !== null && next.closedAt === null) {
            // A reopened Item may be inside a ready fold; one that is not ready yet is just recomputed.
            yield* sql`
              DELETE FROM bot_collab_pending_wrap_ups
              WHERE bot_id = ${next.botId} AND ready_record_id IS NOT NULL
            `;
          } else if (
            next.closedAt !== null &&
            (next.closeNote !== existing.closeNote ||
              next.title !== existing.title ||
              next.state !== existing.state ||
              nextWorkerTaskIds.length !== existingTaskIds.length ||
              nextWorkerTaskIds.some((id, index) => id !== existingTaskIds[index]))
          ) {
            yield* sql`
              UPDATE bot_collab_pending_wrap_ups
              SET request_id = lower(hex(randomblob(16))), ready_record_id = NULL
              WHERE bot_id = ${next.botId}
            `;
          }
          return next;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const markItemSeen: BotCollabStore["Service"]["markItemSeen"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_items
      SET seen_at = ${input.now}
      WHERE id = ${input.itemId} AND closed_at IS NOT NULL AND seen_at IS NULL
      RETURNING id
    `.pipe(
      Effect.tap((rows) => bumpSnapshotIf(rows.length > 0)),
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const getItem: BotCollabStore["Service"]["getItem"] = (itemId) =>
    sql<RawItemRow>`SELECT * FROM bot_collab_items WHERE id = ${itemId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeItem(rows[0]) : null)),
      Effect.orDie,
    );

  const getItemByWorkerTask: BotCollabStore["Service"]["getItemByWorkerTask"] = (workerTaskId) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE worker_task_id = ${workerTaskId}
         OR (
           worker_task_ids_json IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
             WHERE json_each.value = ${workerTaskId}
           )
         )
      ORDER BY number DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeItem(rows[0]) : null)),
      Effect.orDie,
    );

  const listOpenItemsForTask: BotCollabStore["Service"]["listOpenItemsForTask"] = (input) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE bot_id = ${input.botId}
        AND state NOT IN ('done', 'dropped')
        AND (
          worker_task_id = ${input.taskId}
          OR (
            worker_task_ids_json IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
              WHERE json_each.value = ${input.taskId}
            )
          )
        )
      ORDER BY number ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeItem)),
      Effect.orDie,
    );

  const listItemsByBot: BotCollabStore["Service"]["listItemsByBot"] = (botId) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE bot_id = ${botId}
      ORDER BY number ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeItem)),
      Effect.orDie,
    );

  const linkItemRun: BotCollabStore["Service"]["linkItemRun"] = (input) =>
    sql`
      INSERT OR IGNORE INTO bot_collab_item_runs (item_id, run_id, bot_id, created_at)
      VALUES (${input.itemId}, ${input.runId}, ${input.botId}, ${input.now})
    `.pipe(Effect.asVoid, Effect.orDie);

  const listItemRunsByBot: BotCollabStore["Service"]["listItemRunsByBot"] = (botId) =>
    sql<{ readonly item_id: string; readonly run_id: string }>`
      SELECT item_id, run_id FROM bot_collab_item_runs WHERE bot_id = ${botId}
    `.pipe(
      Effect.map((rows) => rows.map((row) => ({ itemId: row.item_id, runId: row.run_id }))),
      Effect.orDie,
    );

  const markStaleItems: BotCollabStore["Service"]["markStaleItems"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_items
      SET state = 'stale', updated_at = ${input.now}
      WHERE bot_id = ${input.botId}
        AND state = 'in_progress'
        AND last_moved_at <= ${input.cutoffIso}
        AND NOT EXISTS (
          SELECT 1 FROM bot_collab_tasks t
          JOIN bot_collab_runs r ON r.id = t.run_id
          JOIN bot_collab_bots b ON b.home_thread_id = r.coordinator_thread_id
          WHERE b.id = bot_collab_items.bot_id
            AND t.status IN ('queued', 'running', 'waiting_reply', 'waiting_gate', 'stuck')
            AND (
              t.id = bot_collab_items.worker_task_id
              OR (
                bot_collab_items.worker_task_ids_json IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
                  WHERE json_each.value = t.id
                )
              )
            )
        )
      RETURNING id
    `.pipe(
      Effect.tap((rows) => bumpSnapshotIf(rows.length > 0)),
      Effect.map((rows) => rows.length),
      Effect.orDie,
    );

  return {
    openItem,
    updateItem,
    markItemSeen,
    getItem,
    getItemByWorkerTask,
    listOpenItemsForTask,
    listItemsByBot,
    linkItemRun,
    listItemRunsByBot,
    markStaleItems,
  };
};
