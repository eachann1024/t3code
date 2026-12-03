import { type ProjectionStoreV2Shape, ProjectionStoreSetupError } from "./ProjectionApi.ts";
import { type PayloadRow, decodeRows, decodeRunPayload, encodeIdList } from "./ProjectionCodecs.ts";
import { RunId, ThreadId, NodeId } from "@t3tools/contracts";
import type { makeProjectionRecords } from "./ProjectionRecords.ts";
import type { makeProjectionThreadReads } from "./ProjectionThreadReads.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const makeProjectionDelegation = ({
  sql,
  getThreadRecords,
  controlReadError,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly getThreadRecords: ReturnType<typeof makeProjectionRecords>["getThreadRecords"];
  readonly controlReadError: ReturnType<typeof makeProjectionThreadReads>["controlReadError"];
}) => {
  const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
    threadId,
    { taskIds, windowSize },
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const records = yield* getThreadRecords(
            threadId,
            ["messages", "subagents", "providerThreads"],
            { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
          );
          // Spells migration 84's order and predicate so the window walks that index.
          const windowRows = yield* sql<PayloadRow & { readonly completed_at: string | null }>`
              SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
              LIMIT ${windowSize}
            `;
          const window = yield* decodeRows(decodeRunPayload, threadId)(windowRows);
          const last = window.length < windowSize ? undefined : window.at(-1);
          const floorCompletedAt = windowRows.at(-1)?.completed_at ?? null;
          // A window ending in unfinished runs bounds nothing, so read the whole thread.
          const floor = floorCompletedAt === null ? undefined : last;
          const rest = yield* (
            last !== undefined && floor === undefined
              ? sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}`
              : sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              UNION
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND json_valid(payload_json)
                AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
                AND json_extract(payload_json, '$.delegatedTaskId')
                  IN (SELECT value FROM json_each(${encodeIdList(taskIds)}))
              UNION
              -- Unstarted cancelled runs are outside the window's index.
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'cancelled'
                ${floor === undefined ? sql`` : sql`AND (completed_at IS NULL OR completed_at >= ${floorCompletedAt})`}`
          ).pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const runs = new Map([...window, ...rest].map((run) => [run.id, run]));
          const requested = new Set<RunId>();
          for (;;) {
            const wakeRunIds = [
              ...new Set(
                records.messages.flatMap((message) =>
                  message.runId !== null &&
                  message.delegatedCompletion !== undefined &&
                  runs.has(message.delegatedCompletion.parentRunId) &&
                  !runs.has(message.runId) &&
                  !requested.has(message.runId)
                    ? [message.runId]
                    : [],
                ),
              ),
            ];
            if (wakeRunIds.length === 0) break;
            for (const id of wakeRunIds) requested.add(id);
            const wakes = yield* getThreadRecords(threadId, ["runs"], { runIds: wakeRunIds });
            for (const run of wakes.runs) runs.set(run.id, run);
          }
          return {
            ...records,
            runs: [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal),
            runsFloor: floor,
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
    threadId,
  ) =>
    sql<{ readonly child_thread_id: string }>`SELECT child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ORDER BY COALESCE(started_at, ''), subagent_id ASC`.pipe(
      Effect.map((rows) => [...new Set(rows.map((row) => ThreadId.make(row.child_thread_id)))]),
      Effect.mapError(controlReadError(threadId)),
    );

  const hasPendingDelegatedCompletion: ProjectionStoreV2Shape["hasPendingDelegatedCompletion"] =
    Effect.fn("ProjectionStore.hasPendingDelegatedCompletion")((childThreadId) =>
      sql`SELECT 1 FROM orchestration_v2_projection_subagents AS task
        LEFT JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
        WHERE task.child_thread_id = ${childThreadId} AND task.origin = 'app_owned'
          AND (json_extract(task.payload_json, '$.result') IS NULL
            OR (task.completion_delivery_state = 'claimed'
              AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
              AND json_type(owner.payload_json, '$.delegatedCompletion.delivery') = 'object'))
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(childThreadId)),
      ),
    );

  const getOpenRemoteDelegatedTasks: ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"] = sql<{
    readonly thread_id: string;
    readonly subagent_id: string;
  }>`
      SELECT thread_id, subagent_id FROM orchestration_v2_projection_subagents
      WHERE origin = 'app_owned'
        AND child_thread_id IS NULL
        AND json_type(payload_json, '$.remoteChild') = 'object'
        AND (
          json_type(payload_json, '$.result') = 'null'
          OR (
            json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
            AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
          )
          OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
        )
    `.pipe(
    Effect.map((rows) =>
      rows.map((row) => ({
        parentThreadId: ThreadId.make(row.thread_id),
        taskId: NodeId.make(row.subagent_id),
      })),
    ),
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  return {
    getDelegatedChildControls,
    listAppOwnedChildThreadIds,
    hasPendingDelegatedCompletion,
    getOpenRemoteDelegatedTasks,
  };
};
