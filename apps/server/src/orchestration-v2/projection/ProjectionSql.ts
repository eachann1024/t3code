import { DEFERRED_WORK_ITEM_TYPES } from "../threadHistoryPaging.ts";
import { ThreadId, IDLE_COMPACTION_TEXT } from "@t3tools/contracts";
import type * as Statement from "effect/sql/Statement";
import type * as SqlClient from "effect/sql/SqlClient";

export const makeProjectionSql = ({ sql }: { readonly sql: SqlClient.SqlClient }) => {
  // SQLite uses the partial conversation index of migration 082 only for this exact predicate.
  const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
    `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
  );

  // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
  // nodes through one of them and fetches every node of the thread to check its status. The
  // query must filter on the same status list as the index of migration 060.
  const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");

  // Start from the few owned provider threads; a thread can have a large settled node history.
  const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owner.node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      CROSS JOIN orchestration_v2_projection_nodes AS owner
        ON owner.node_id = owned.owner_node_id
      WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
    `;

  // Mirror idleCompactionOf, including JavaScript trim whitespace.
  const isIdleCompactionMessage = (alias: string) => {
    const payload = sql.literal(`${alias}.payload_json`);
    return sql`(
        ${sql.literal(`${alias}.role`)} = 'user'
        AND lower(trim(json_extract(${payload}, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = ${IDLE_COMPACTION_TEXT}
        AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
        AND (
          json_extract(${payload}, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract(${payload}, '$.createdBy') = 'agent'
            AND json_extract(${payload}, '$.creationSource') = 'server'
          )
        )
      )`;
  };

  // Mirrors isSilentRunForShell.
  const isSilentShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`(
        ${run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
            AND ${isIdleCompactionMessage("prompt")}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items compaction
          WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
            AND compaction.type = 'compaction'
            AND compaction.status = 'failed'
        )
      )`;
  };

  // The newest run not held or outlived before it started, matching latestUnheldRun.
  const presentedShellRunId = (threadId: Statement.Fragment) => sql`(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = ${threadId}
        AND NOT (
          candidate.status = 'queued'
          AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
          AND candidate.completed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status <> 'queued'
              AND NOT ${isSilentShellRun("earlier")}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
          )
        )
        AND NOT ${isSilentShellRun("candidate")}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

  return {
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    LIVE_NODES_INDEX,
    nodesOwningProviderThreads,
    isIdleCompactionMessage,
    isSilentShellRun,
    presentedShellRunId,
  };
};
