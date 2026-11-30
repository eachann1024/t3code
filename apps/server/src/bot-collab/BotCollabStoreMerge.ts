import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { type RawTaskRow, decodeTask } from "./BotCollabStoreShared.ts";

export const makeMergeOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshotIf, insertEventRow, insertOutboxRow } = ctx;

  const markTaskMergeFailed: BotCollabStore["Service"]["markTaskMergeFailed"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = ${input.status},
              merge_state = 'conflict',
              merge_note = ${input.note},
              merge_stage = NULL,
              merge_expected_tip = NULL,
              merge_verified_sha = NULL,
              merge_blocked_since = NULL,
              merge_retry_at = NULL,
              merge_blocked_count = 0,
              merge_attempts = COALESCE(merge_attempts, 0) + 1,
              pre_commit_exit_code = COALESCE(${input.preCommitExitCode ?? null}, pre_commit_exit_code),
              last_activity_at = ${input.now},
              stuck_notified_at = ${input.status === "stuck" ? input.now : null},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'running'
              AND merge_state = 'merging'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merge_conflict",
            payload: {
              note: input.note,
              status: input.status,
              preCommitExitCode: input.preCommitExitCode ?? null,
            },
            createdAt: input.now,
          });
          if (input.outbox) yield* insertOutboxRow(input.outbox);
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const markTaskMerged: BotCollabStore["Service"]["markTaskMerged"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'completed',
              merge_state = 'merged',
              merge_note = ${input.note},
              merged_commit_sha = ${input.mergedCommitSha ?? null},
              pre_commit_exit_code = ${input.preCommitExitCode ?? null},
              merge_stage = NULL,
              worktree_cleaned_at = CASE
                WHEN ${input.removedPaths ? 1 : 0} = 1 THEN COALESCE(worktree_cleaned_at, ${input.now})
                ELSE worktree_cleaned_at
              END,
              last_activity_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'running'
              AND merge_state = 'merging'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merged",
            payload: {
              note: input.note,
              mergedCommitSha: input.mergedCommitSha ?? null,
              preCommitExitCode: input.preCommitExitCode ?? null,
            },
            createdAt: input.now,
          });
          if (input.removedPaths) {
            yield* insertEventRow({
              runId: row.run_id,
              taskId: row.id,
              eventType: "task.worktree_cleaned",
              payload: { removedPaths: input.removedPaths },
              createdAt: input.now,
            });
          }
          if (input.outbox) yield* insertOutboxRow(input.outbox);
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const recordMergeStage: BotCollabStore["Service"]["recordMergeStage"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET
        merge_stage = ${input.stage},
        merge_expected_tip = ${input.expectedTip},
        merge_verified_sha = ${input.verifiedSha},
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND merge_state = 'merging'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const recordMergeBlocked: BotCollabStore["Service"]["recordMergeBlocked"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET
        merge_stage = NULL,
        merge_expected_tip = NULL,
        merge_verified_sha = NULL,
        merge_blocked_since = COALESCE(merge_blocked_since, ${input.since}),
        merge_retry_at = ${input.retryAt},
        merge_blocked_count = COALESCE(merge_blocked_count, 0) + 1,
        merge_note = ${input.note},
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND merge_state = 'merging'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const recordTaskModelFallback: BotCollabStore["Service"]["recordTaskModelFallback"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = input.resetForRelaunch
            ? yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${input.from},
                  model_fallback_reason = ${input.reason},
                  status = 'queued',
                  dispatch_id = NULL,
                  worker_thread_id = NULL,
                  worker_done_submitted_at = NULL,
                  error_message = NULL,
                  stuck_notified_at = NULL,
                  last_activity_at = ${input.now},
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = ${input.expectedCount}
                RETURNING *
              `
            : yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${input.from},
                  model_fallback_reason = ${input.reason},
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = ${input.expectedCount}
                RETURNING *
              `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.model_fallback",
            payload: { from: input.from, reason: input.reason },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const retryFailedTask: BotCollabStore["Service"]["retryFailedTask"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'queued',
              dispatch_id = NULL,
              worker_thread_id = NULL,
              worker_done_submitted_at = NULL,
              worktree_cleaned_at = NULL,
              reclaim_state_json = NULL,
              result_status = NULL,
              summary = NULL,
              result = NULL,
              error_message = NULL,
              stuck_notified_at = NULL,
              merge_state = NULL,
              merge_note = NULL,
              merge_stage = NULL,
              merge_expected_tip = NULL,
              merge_verified_sha = NULL,
              merge_attempts = 0,
              last_activity_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'failed'
              AND COALESCE(error_message, '') != 'Cancelled.'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.retried",
            payload: { by: "user" },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const dismissFailedTask: BotCollabStore["Service"]["dismissFailedTask"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              error_message = 'Cancelled.',
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'failed'
              AND COALESCE(error_message, '') != 'Cancelled.'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.dismissed",
            payload: { by: "user" },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const resumeConflictedTask: BotCollabStore["Service"]["resumeConflictedTask"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'running',
              merge_attempts = 0,
              stuck_notified_at = NULL,
              last_activity_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'stuck'
              AND merge_state = 'conflict'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.conflict_resumed",
            payload: { by: "user" },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const getRepoPostMergeEnabled: BotCollabStore["Service"]["getRepoPostMergeEnabled"] = (
    repoPath,
  ) =>
    sql<{ readonly post_merge_enabled: number }>`
      SELECT post_merge_enabled FROM bot_collab_repo_settings WHERE repo_path = ${repoPath} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? rows[0].post_merge_enabled === 1 : null)),
      Effect.orDie,
    );

  const setRepoPostMergeEnabled: BotCollabStore["Service"]["setRepoPostMergeEnabled"] = (input) =>
    sql`
      INSERT INTO bot_collab_repo_settings (repo_path, post_merge_enabled, updated_at)
      VALUES (${input.repoPath}, ${input.enabled ? 1 : 0}, ${input.now})
      ON CONFLICT(repo_path) DO UPDATE SET
        post_merge_enabled = excluded.post_merge_enabled,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const listMergingTasks: BotCollabStore["Service"]["listMergingTasks"] = () =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE status = 'running' AND merge_state = 'merging'
      ORDER BY updated_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  return {
    markTaskMergeFailed,
    markTaskMerged,
    recordMergeStage,
    recordMergeBlocked,
    recordTaskModelFallback,
    retryFailedTask,
    dismissFailedTask,
    resumeConflictedTask,
    getRepoPostMergeEnabled,
    setRepoPostMergeEnabled,
    listMergingTasks,
  };
};
