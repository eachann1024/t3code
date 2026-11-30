import * as Effect from "effect/Effect";
import { isProtectedMemoryLine } from "./BotHome.ts";
import {
  type BotMemoryBatchRecord,
  type BotMemoryChangeItem,
  type BotMemoryKind,
  type BotMemorySource,
} from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  type RawMemoryLineRow,
  type RawMemoryBatchRow,
  type RawCountRow,
  MEMORY_SUGGESTED_REASON,
  encodeJson,
  decodeMemoryLine,
  decodeMemoryBatch,
} from "./BotCollabStoreShared.ts";

export const makeMemoryOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot, bumpSnapshotIf } = ctx;

  // Memory lines & batches
  const listMemoryLines: BotCollabStore["Service"]["listMemoryLines"] = (botId) =>
    sql<RawMemoryLineRow>`
      SELECT * FROM bot_collab_memory_lines
      WHERE bot_id = ${botId}
      ORDER BY created_at ASC, id ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeMemoryLine)),
      Effect.orDie,
    );

  const getMemoryLine: BotCollabStore["Service"]["getMemoryLine"] = (botId, lineId) =>
    sql<RawMemoryLineRow>`
      SELECT * FROM bot_collab_memory_lines WHERE id = ${lineId} AND bot_id = ${botId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeMemoryLine(rows[0]) : null)),
      Effect.orDie,
    );

  const seedMemoryLinesIfEmpty: BotCollabStore["Service"]["seedMemoryLinesIfEmpty"] = (
    botId,
    initialLines,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const countRows = yield* sql<RawCountRow>`
            SELECT COUNT(*) AS cnt FROM bot_collab_memory_lines WHERE bot_id = ${botId}
          `;
          if ((countRows[0]?.cnt ?? 0) === 0 && initialLines.length > 0) {
            for (const line of initialLines) {
              yield* sql`
                INSERT OR IGNORE INTO bot_collab_memory_lines (
                  id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
                  source_quote, batch_id, created_at, updated_at, archived_at,
                  archive_reason, archived_from_text
                ) VALUES (
                  ${line.id}, ${botId}, ${line.kind}, ${line.topic}, ${line.topicTitle},
                  ${line.text}, ${line.date}, ${line.source}, ${line.protectedRule ? 1 : 0},
                  ${line.sourceQuote}, ${line.batchId}, ${line.createdAt}, ${line.updatedAt},
                  ${line.archivedAt}, ${line.archiveReason}, ${line.archivedFromText}
                )
              `;
            }
          }
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${botId}
            ORDER BY created_at ASC, id ASC
          `;
          return rows.map(decodeMemoryLine);
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );

  const applySingleChange = Effect.fn("applySingleChange")(function* (
    botId: string,
    source: BotMemoryBatchRecord["source"],
    batchId: string,
    change: BotMemoryChangeItem,
    now: string,
  ) {
    const lineSource: BotMemorySource =
      source === "upkeep" || source === "chat" || source === "default" ? source : "manual";
    if (change.op === "add") {
      const topic = change.topic ?? null;
      const kind: BotMemoryKind = change.suggested ? "archived" : topic ? "topic" : "always";
      const date = change.date === undefined ? null : change.date;
      const protectedFlag = date === null;
      yield* sql`
          INSERT INTO bot_collab_memory_lines (
            id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
            source_quote, batch_id, created_at, updated_at, archived_at,
            archive_reason, archived_from_text
          ) VALUES (
            ${change.lineId}, ${botId}, ${kind}, ${topic}, ${change.reason ?? topic},
            ${change.text}, ${date}, ${lineSource}, ${protectedFlag ? 1 : 0},
            ${change.sourceQuote ?? null}, ${batchId}, ${now}, ${now},
            ${change.suggested ? now : null}, ${change.suggested ? MEMORY_SUGGESTED_REASON : null}, NULL
          )
        `;
      return;
    }
    if (change.op === "edit" || change.op === "merge") {
      const nextTopic = change.topic === undefined ? undefined : change.topic;
      const nextKind: BotMemoryKind | undefined =
        nextTopic === undefined ? undefined : nextTopic ? "topic" : "always";
      const protectedFlag = change.date === null;
      if (nextTopic === undefined) {
        yield* sql`
            UPDATE bot_collab_memory_lines
            SET text = ${change.text},
                date = CASE WHEN ${change.date === undefined ? 0 : 1} = 1 THEN ${change.date ?? null} ELSE date END,
                protected_rule = CASE WHEN ${protectedFlag ? 1 : 0} = 1 THEN 1 ELSE protected_rule END,
                batch_id = ${batchId},
                updated_at = ${now}
            WHERE id = ${change.lineId} AND bot_id = ${botId}
          `;
      } else {
        yield* sql`
            UPDATE bot_collab_memory_lines
            SET text = ${change.text},
                kind = ${nextKind!},
                topic = ${nextTopic},
                date = CASE WHEN ${change.date === undefined ? 0 : 1} = 1 THEN ${change.date ?? null} ELSE date END,
                topic_title = COALESCE(${change.reason ?? null}, topic_title),
                batch_id = ${batchId},
                updated_at = ${now}
            WHERE id = ${change.lineId} AND bot_id = ${botId}
          `;
      }
      return;
    }
    if (change.op === "move_to_topic") {
      const topic = change.topic ?? null;
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = ${topic ? "topic" : "always"},
              topic = ${topic},
              topic_title = ${change.reason ?? topic},
              batch_id = ${batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "archive") {
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = 'archived',
              archived_at = ${now},
              archive_reason = ${change.reason ?? null},
              archived_from_text = text,
              batch_id = ${batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "restore") {
      const existingRows = yield* sql<RawMemoryLineRow>`
          SELECT * FROM bot_collab_memory_lines WHERE id = ${change.lineId} AND bot_id = ${botId} LIMIT 1
        `;
      const row = existingRows[0];
      if (!row) return;
      const restoreKind: BotMemoryKind = row.topic ? "topic" : "always";
      // A kept suggestion stays owned by its suggesting batch, so that card's undo still removes it.
      const keepsBatch = row.archive_reason === MEMORY_SUGGESTED_REASON;
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = ${restoreKind},
              text = COALESCE(archived_from_text, text),
              archived_at = NULL,
              archive_reason = NULL,
              batch_id = ${keepsBatch ? row.batch_id : batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "forget") {
      yield* sql`
          DELETE FROM bot_collab_memory_lines
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
    }
  });

  const applyMemoryChanges: BotCollabStore["Service"]["applyMemoryChanges"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { batch, now } = input;
          for (const change of batch.changes) {
            yield* applySingleChange(batch.botId, batch.source, batch.id, change, now);
          }
          const fullBatch: BotMemoryBatchRecord = {
            ...batch,
            undoneByBatchId: null,
          };
          yield* sql`
            INSERT INTO bot_collab_memory_batches (
              id, bot_id, source, summary, thread_id, run_id, message_id,
              changes_json, undone_by_batch_id, reverts_batch_id, created_at
            ) VALUES (
              ${fullBatch.id}, ${fullBatch.botId}, ${fullBatch.source}, ${fullBatch.summary},
              ${fullBatch.threadId}, ${fullBatch.runId}, ${fullBatch.messageId},
              ${encodeJson(fullBatch.changes)}, NULL, ${fullBatch.revertsBatchId}, ${fullBatch.createdAt}
            )
          `;
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${batch.botId}
            ORDER BY created_at ASC, id ASC
          `;
          return { batch: fullBatch, lines: rows.map(decodeMemoryLine) };
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );

  const getMemoryBatch: BotCollabStore["Service"]["getMemoryBatch"] = (batchId) =>
    sql<RawMemoryBatchRow>`
      SELECT * FROM bot_collab_memory_batches WHERE id = ${batchId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeMemoryBatch(rows[0]) : null)),
      Effect.orDie,
    );

  const undoMemoryBatch: BotCollabStore["Service"]["undoMemoryBatch"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const batchRows = yield* sql<RawMemoryBatchRow>`
            SELECT * FROM bot_collab_memory_batches
            WHERE id = ${input.batchId} AND bot_id = ${input.botId}
            LIMIT 1
          `;
          const batch = batchRows[0] ? decodeMemoryBatch(batchRows[0]) : null;
          if (!batch || batch.undoneByBatchId !== null || batch.source === "undo") {
            return null;
          }
          const reverseChanges: Array<BotMemoryChangeItem> = [];
          for (const change of [...batch.changes].reverse()) {
            // A line changed again after this batch keeps its newer state.
            const currentRows = yield* sql<{ readonly batch_id: string | null }>`
              SELECT batch_id FROM bot_collab_memory_lines
              WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              LIMIT 1
            `;
            if (currentRows[0] && currentRows[0].batch_id !== batch.id) continue;
            if (change.op === "add") {
              yield* sql`
                DELETE FROM bot_collab_memory_lines
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "forget",
                lineId: change.lineId,
                text: change.text,
              });
            } else if (change.op === "forget") {
              const kind: BotMemoryKind =
                change.previousKind ?? (change.previousTopic ? "topic" : "always");
              const restoredText = change.previousText ?? change.text;
              const date = change.date === undefined ? null : change.date;
              const protectedFlag = isProtectedMemoryLine({ date });
              yield* sql`
                INSERT OR REPLACE INTO bot_collab_memory_lines (
                  id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
                  source_quote, batch_id, created_at, updated_at, archived_at,
                  archive_reason, archived_from_text
                ) VALUES (
                  ${change.lineId}, ${input.botId}, ${kind}, ${change.previousTopic ?? null},
                  ${change.previousTopicTitle ?? change.previousTopic ?? null}, ${restoredText},
                  ${date}, 'manual', ${protectedFlag ? 1 : 0}, ${change.sourceQuote ?? null},
                  ${input.undoBatchId}, ${input.now}, ${input.now}, NULL, NULL, NULL
                )
              `;
              reverseChanges.push({
                op: "add",
                lineId: change.lineId,
                text: restoredText,
                topic: change.previousTopic ?? null,
              });
            } else if (change.op === "edit" || change.op === "merge") {
              const restoredText = change.previousText ?? change.text;
              const restoredTopic =
                change.previousTopic === undefined ? undefined : change.previousTopic;
              if (restoredTopic === undefined) {
                yield* sql`
                  UPDATE bot_collab_memory_lines
                  SET text = ${restoredText},
                      batch_id = ${input.undoBatchId},
                      updated_at = ${input.now}
                  WHERE id = ${change.lineId} AND bot_id = ${input.botId}
                `;
              } else {
                const kind: BotMemoryKind = restoredTopic ? "topic" : "always";
                yield* sql`
                  UPDATE bot_collab_memory_lines
                  SET text = ${restoredText},
                      kind = ${kind},
                      topic = ${restoredTopic},
                      topic_title = ${change.previousTopicTitle ?? restoredTopic},
                      batch_id = ${input.undoBatchId},
                      updated_at = ${input.now}
                  WHERE id = ${change.lineId} AND bot_id = ${input.botId}
                `;
              }
              reverseChanges.push({
                op: "edit",
                lineId: change.lineId,
                text: restoredText,
                previousText: change.text,
              });
            } else if (change.op === "move_to_topic") {
              const prevTopic = change.previousTopic ?? null;
              const prevKind: BotMemoryKind = prevTopic ? "topic" : "always";
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = ${prevKind},
                    topic = ${prevTopic},
                    topic_title = ${change.previousTopicTitle ?? prevTopic},
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "move_to_topic",
                lineId: change.lineId,
                text: change.text,
                topic: prevTopic,
                previousTopic: change.topic ?? null,
              });
            } else if (change.op === "archive") {
              const prevKind: BotMemoryKind = change.previousTopic ? "topic" : "always";
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = ${prevKind},
                    text = COALESCE(archived_from_text, text),
                    archived_at = NULL,
                    archive_reason = NULL,
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "restore",
                lineId: change.lineId,
                text: change.previousText ?? change.text,
              });
            } else if (change.op === "restore") {
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = 'archived',
                    archived_at = ${input.now},
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "archive",
                lineId: change.lineId,
                text: change.text,
              });
            }
          }
          if (reverseChanges.length === 0) return null;
          yield* sql`
            UPDATE bot_collab_memory_batches
            SET undone_by_batch_id = ${input.undoBatchId}
            WHERE id = ${batch.id}
          `;
          const undoBatch: BotMemoryBatchRecord = {
            id: input.undoBatchId,
            botId: input.botId,
            source: "undo",
            summary: `Reverted: ${batch.summary}`,
            threadId: batch.threadId,
            runId: null,
            messageId: null,
            changes: reverseChanges,
            undoneByBatchId: null,
            revertsBatchId: batch.id,
            createdAt: input.now,
          };
          yield* sql`
            INSERT INTO bot_collab_memory_batches (
              id, bot_id, source, summary, thread_id, run_id, message_id,
              changes_json, undone_by_batch_id, reverts_batch_id, created_at
            ) VALUES (
              ${undoBatch.id}, ${undoBatch.botId}, ${undoBatch.source}, ${undoBatch.summary},
              ${undoBatch.threadId}, NULL, NULL, ${encodeJson(undoBatch.changes)},
              NULL, ${undoBatch.revertsBatchId}, ${undoBatch.createdAt}
            )
          `;
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${input.botId}
            ORDER BY created_at ASC, id ASC
          `;
          return { undoBatch, lines: rows.map(decodeMemoryLine) };
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  return {
    listMemoryLines,
    getMemoryLine,
    seedMemoryLinesIfEmpty,
    applyMemoryChanges,
    getMemoryBatch,
    undoMemoryBatch,
  };
};
