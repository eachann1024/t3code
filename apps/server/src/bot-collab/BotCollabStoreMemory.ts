import * as Effect from "effect/Effect";
import { isProtectedMemoryLine } from "./BotHome.ts";
import {
  type BotMemoryBatchRecord,
  type BotMemoryChangeItem,
  type BotMemoryKind,
  type BotMemoryLineRecord,
  type BotMemorySource,
} from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  type RawMemoryLineRow,
  type RawMemoryBatchRow,
  MEMORY_SUGGESTED_REASON,
  encodeJson,
  decodeMemoryLine,
  decodeMemoryBatch,
} from "./BotCollabStoreShared.ts";

export const makeMemoryOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshotIf } = ctx;

  const readMemoryLines = Effect.fnUntraced(function* (botId: string) {
    const pageSize = 500;
    const lines: Array<BotMemoryLineRecord> = [];
    let after: RawMemoryLineRow | undefined;
    for (;;) {
      const cursor =
        after === undefined
          ? sql`1 = 1`
          : sql`(created_at, id) > (${after.created_at}, ${after.id})`;
      const rows: ReadonlyArray<RawMemoryLineRow> = yield* sql<RawMemoryLineRow>`
        SELECT * FROM bot_collab_memory_lines
        WHERE bot_id = ${botId} AND ${cursor}
        ORDER BY created_at ASC, id ASC LIMIT ${pageSize}
      `;
      lines.push(...rows.map(decodeMemoryLine));
      if (rows.length < pageSize) return lines;
      after = rows.at(-1);
    }
  });
  const listMemoryLines: BotCollabStore["Service"]["listMemoryLines"] = (botId) =>
    sql.withTransaction(readMemoryLines(botId)).pipe(Effect.orDie);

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
          const [state] = yield* sql<{ readonly seeded: number }>`
            SELECT EXISTS (SELECT 1 FROM bot_collab_memory_lines WHERE bot_id = ${botId})
              OR EXISTS (SELECT 1 FROM bot_collab_memory_batches WHERE bot_id = ${botId}) AS seeded
          `;
          const seeded = !state?.seeded && initialLines.length > 0;
          if (seeded) {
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
          return { lines: yield* readMemoryLines(botId), seeded };
        }),
      )
      .pipe(
        Effect.tap(({ seeded }) => bumpSnapshotIf(seeded)),
        Effect.map(({ lines }) => lines),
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
                kind = CASE WHEN kind = 'archived' THEN kind ELSE ${nextKind!} END,
                topic = ${nextTopic},
                date = CASE WHEN ${change.date === undefined ? 0 : 1} = 1 THEN ${change.date ?? null} ELSE date END,
                topic_title = COALESCE(${change.reason ?? null}, topic_title),
                protected_rule = CASE WHEN ${protectedFlag ? 1 : 0} = 1 THEN 1 ELSE protected_rule END,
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
          SET kind = CASE WHEN kind = 'archived' THEN kind ELSE ${topic ? "topic" : "always"} END,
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
      if (row?.kind !== "archived") return;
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
          const [existing] = yield* sql<RawMemoryBatchRow>`
            SELECT * FROM bot_collab_memory_batches WHERE id = ${batch.id} AND bot_id = ${batch.botId}
          `;
          const changes: Array<BotMemoryChangeItem> = [];
          if (!existing) {
            for (const change of batch.changes) {
              if (change.op !== "add" && batch.source === "upkeep") {
                const line = yield* getMemoryLine(batch.botId, change.lineId);
                if (
                  !line ||
                  line.kind === "archived" ||
                  (change.previousText !== undefined && line.text !== change.previousText)
                )
                  continue;
              }
              yield* applySingleChange(batch.botId, batch.source, batch.id, change, now);
              changes.push(change);
            }
          }
          const fullBatch: BotMemoryBatchRecord = existing
            ? decodeMemoryBatch(existing)
            : { ...batch, changes, undoneByBatchId: null };
          if (!existing) {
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
          }
          return {
            batch: fullBatch,
            lines: yield* readMemoryLines(batch.botId),
            changed: !existing,
          };
        }),
      )
      .pipe(
        Effect.tap(({ changed }) => bumpSnapshotIf(changed)),
        Effect.map(({ batch, lines }) => ({ batch, lines })),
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
            const current = currentRows[0];
            const editedAfterBatch =
              current?.batch_id !== batch.id && current?.batch_id !== input.undoBatchId;
            if (change.op === "forget" ? current !== undefined : editedAfterBatch) continue;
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
              const restored = yield* sql<{ readonly id: string }>`
                INSERT INTO bot_collab_memory_lines (
                  id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
                  source_quote, batch_id, created_at, updated_at, archived_at,
                  archive_reason, archived_from_text
                ) VALUES (
                  ${change.lineId}, ${input.botId}, ${kind}, ${change.previousTopic ?? null},
                  ${change.previousTopicTitle ?? change.previousTopic ?? null}, ${restoredText},
                  ${date}, 'manual', ${protectedFlag ? 1 : 0}, ${change.sourceQuote ?? null},
                  ${input.undoBatchId}, ${input.now}, ${input.now}, NULL, NULL, NULL
                ) ON CONFLICT(id) DO NOTHING RETURNING id
              `;
              if (restored.length === 0) continue;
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
          return { undoBatch, lines: yield* readMemoryLines(input.botId) };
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
