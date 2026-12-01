import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { BotRepoSettings } from "./types.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { enqueuePostMergePending } from "./BotCollabStorePostMerge.ts";
import { type RawTaskRow, decodeTask, encodeJson, parseJson } from "./BotCollabStoreShared.ts";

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
              merge_started_at = NULL,
              merge_alerts_sent = 0,
              merge_attempts = COALESCE(merge_attempts, 0) + 1,
              pre_commit_exit_code = COALESCE(${input.preCommitExitCode ?? null}, pre_commit_exit_code),
              last_activity_at = ${input.now},
              stuck_notified_at = ${input.status === "stuck" ? input.now : null},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND dispatch_id = ${input.expectedDispatchId}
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
              merge_started_at = NULL,
              merge_alerts_sent = 0,
              worktree_cleaned_at = CASE
                WHEN ${input.removedPaths ? 1 : 0} = 1 THEN COALESCE(worktree_cleaned_at, ${input.now})
                ELSE worktree_cleaned_at
              END,
              last_activity_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND dispatch_id = ${input.expectedDispatchId}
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
          // Same transaction as the merge: a crash cannot leave the task merged and the check forgotten.
          // A null commit merged nothing, so it does not join a batch.
          if (row.repo_path && row.target_branch && input.mergedCommitSha) {
            yield* enqueuePostMergePending(sql, {
              repoPath: row.repo_path,
              runId: row.run_id,
              targetBranch: row.target_branch,
              taskId: row.id,
              sha: input.mergedCommitSha,
              now: input.now,
            });
          }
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
        AND dispatch_id = ${input.expectedDispatchId}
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
        AND dispatch_id = ${input.expectedDispatchId}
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
          const existingRows = yield* sql<{
            readonly model_tried_json: string | null;
            readonly model_fallback_from: string | null;
          }>`
            SELECT model_tried_json, model_fallback_from FROM bot_collab_tasks WHERE id = ${input.taskId} LIMIT 1
          `;
          const existing = existingRows[0];
          if (!existing) return null;
          const prevTried = parseJson<string[]>(existing.model_tried_json, []);
          const nextTried =
            input.triedKey && !prevTried.includes(input.triedKey)
              ? [...prevTried, input.triedKey]
              : prevTried;
          const nextFrom =
            existing.model_fallback_from && existing.model_fallback_from !== input.from
              ? `${existing.model_fallback_from} -> ${input.from}`.slice(0, 400)
              : input.from;
          const nextTo = input.to ?? null;
          const rows = input.resetForRelaunch
            ? yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${nextFrom},
                  model_fallback_to = ${nextTo},
                  model_fallback_reason = ${input.reason},
                  model_tried_json = ${nextTried.length > 0 ? encodeJson(nextTried) : null},
                  status = 'queued',
                  dispatch_id = NULL,
                  worker_thread_id = NULL,
                  worker_done_submitted_at = NULL,
                  error_message = NULL,
                  stuck_notified_at = NULL,
                  queue_json = NULL,
                  last_activity_at = ${input.now},
                  work_counting_since = NULL,
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = ${input.expectedCount}
                  AND status IN ('running', 'stuck')
                  AND (${input.expectedDispatchId ?? null} IS NULL OR dispatch_id = ${input.expectedDispatchId ?? null})
                RETURNING *
              `
            : yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${nextFrom},
                  model_fallback_to = ${nextTo},
                  model_fallback_reason = ${input.reason},
                  model_tried_json = ${nextTried.length > 0 ? encodeJson(nextTried) : null},
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = ${input.expectedCount}
                  AND (${input.expectedDispatchId ?? null} IS NULL OR dispatch_id = ${input.expectedDispatchId ?? null})
                RETURNING *
              `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.model_fallback",
            payload: { from: input.from, to: nextTo, reason: input.reason },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const requeueTaskForCooldown: BotCollabStore["Service"]["requeueTaskForCooldown"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        status = 'queued',
        dispatch_id = NULL,
        worker_thread_id = NULL,
        queue_json = NULL,
        stuck_notified_at = NULL,
        work_counting_since = NULL,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND dispatch_id = ${input.expectedDispatchId}
        AND worker_thread_id IS NULL
      RETURNING *
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const recordModelCooldown: BotCollabStore["Service"]["recordModelCooldown"] = (input) =>
    sql`
      INSERT INTO bot_collab_model_cooldowns (
        provider_instance_id, model, cooldown_until_ms, reason, updated_at
      ) VALUES (
        ${input.providerInstanceId}, ${input.model}, ${input.cooldownUntilMs}, ${input.reason}, ${input.now}
      )
      ON CONFLICT(provider_instance_id, model) DO UPDATE SET
        cooldown_until_ms = MAX(bot_collab_model_cooldowns.cooldown_until_ms, excluded.cooldown_until_ms),
        reason = CASE
          WHEN excluded.cooldown_until_ms >= bot_collab_model_cooldowns.cooldown_until_ms
          THEN excluded.reason
          ELSE bot_collab_model_cooldowns.reason
        END,
        updated_at = CASE
          WHEN excluded.cooldown_until_ms >= bot_collab_model_cooldowns.cooldown_until_ms
          THEN excluded.updated_at
          ELSE bot_collab_model_cooldowns.updated_at
        END
    `.pipe(Effect.asVoid, Effect.orDie);

  const listActiveModelCooldowns: BotCollabStore["Service"]["listActiveModelCooldowns"] = (nowMs) =>
    sql<{
      readonly provider_instance_id: string;
      readonly model: string;
      readonly cooldown_until_ms: number;
      readonly reason: string;
    }>`
      SELECT provider_instance_id, model, cooldown_until_ms, reason
      FROM bot_collab_model_cooldowns
      WHERE cooldown_until_ms > ${nowMs}
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          providerInstanceId: row.provider_instance_id,
          model: row.model,
          cooldownUntilMs: row.cooldown_until_ms,
          reason: row.reason,
        })),
      ),
      Effect.orDie,
    );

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
              model_fallback_count = 0,
              model_fallback_from = NULL,
              model_fallback_to = NULL,
              model_fallback_reason = NULL,
              model_tried_json = NULL,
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

  interface RepoSettingsRow {
    readonly repo_path: string;
    readonly auto_merge: number | null;
    readonly setup_command: string | null;
    readonly check_command: string | null;
    readonly install_command: string | null;
    readonly prebuild_command: string | null;
  }
  const decodeRepoSettings = (row: RepoSettingsRow): BotRepoSettings => ({
    repoPath: row.repo_path,
    autoMerge: row.auto_merge === 1,
    setupCommand: row.setup_command ?? "",
    checkCommand: row.check_command ?? "",
    installCommand: row.install_command ?? "",
    prebuildCommand: row.prebuild_command ?? "",
  });

  const getRepoSettings: BotCollabStore["Service"]["getRepoSettings"] = (repoPath) =>
    sql<RepoSettingsRow>`
      SELECT repo_path, auto_merge, setup_command, check_command, install_command, prebuild_command
      FROM bot_collab_repo_settings WHERE repo_path = ${repoPath} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeRepoSettings(rows[0]) : null)),
      Effect.orDie,
    );

  const listRepoSettings: BotCollabStore["Service"]["listRepoSettings"] = () =>
    sql<RepoSettingsRow>`
      SELECT repo_path, auto_merge, setup_command, check_command, install_command, prebuild_command
      FROM bot_collab_repo_settings ORDER BY repo_path ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeRepoSettings)),
      Effect.orDie,
    );

  const setRepoSettings: BotCollabStore["Service"]["setRepoSettings"] = ({ settings, now }) =>
    sql`
      INSERT INTO bot_collab_repo_settings (
        repo_path, post_merge_enabled, auto_merge, setup_command, check_command, install_command,
        prebuild_command, updated_at
      ) VALUES (
        ${settings.repoPath},
        ${settings.checkCommand !== "" || settings.installCommand !== "" ? 1 : 0},
        ${settings.autoMerge ? 1 : 0},
        ${settings.setupCommand},
        ${settings.checkCommand},
        ${settings.installCommand},
        ${settings.prebuildCommand},
        ${now}
      )
      ON CONFLICT(repo_path) DO UPDATE SET
        post_merge_enabled = excluded.post_merge_enabled,
        auto_merge = excluded.auto_merge,
        setup_command = excluded.setup_command,
        check_command = excluded.check_command,
        install_command = excluded.install_command,
        prebuild_command = excluded.prebuild_command,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const listLegacyPostMergeFlags: BotCollabStore["Service"]["listLegacyPostMergeFlags"] = () =>
    sql<{ readonly repo_path: string; readonly post_merge_enabled: number }>`
      SELECT repo_path, post_merge_enabled FROM bot_collab_repo_settings WHERE auto_merge IS NULL
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ repoPath: row.repo_path, enabled: row.post_merge_enabled === 1 })),
      ),
      Effect.orDie,
    );

  const setWorkLimitWhereUnset: BotCollabStore["Service"]["setWorkLimitWhereUnset"] = (minutes) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_bots SET work_limit_minutes = ${minutes}
      WHERE work_limit_minutes = 0 AND deleted_at IS NULL
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length),
      Effect.orDie,
    );

  const listTaskRepoPaths: BotCollabStore["Service"]["listTaskRepoPaths"] = () =>
    sql<{ readonly repo_path: string }>`
      SELECT DISTINCT repo_path FROM bot_collab_tasks WHERE repo_path IS NOT NULL
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.repo_path)),
      Effect.orDie,
    );

  const runMigrationOnce: BotCollabStore["Service"]["runMigrationOnce"] = (id, now, apply) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const done = yield* sql<{ readonly id: string }>`
            SELECT id FROM bot_collab_migrations WHERE id = ${id}
          `;
          if (done.length > 0) return false;
          yield* apply;
          yield* sql`INSERT INTO bot_collab_migrations (id, applied_at) VALUES (${id}, ${now})`;
          return true;
        }),
      )
      .pipe(Effect.orDie);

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
    requeueTaskForCooldown,
    recordModelCooldown,
    listActiveModelCooldowns,
    retryFailedTask,
    dismissFailedTask,
    resumeConflictedTask,
    getRepoSettings,
    listRepoSettings,
    setRepoSettings,
    listLegacyPostMergeFlags,
    setWorkLimitWhereUnset,
    listTaskRepoPaths,
    runMigrationOnce,
    listMergingTasks,
  };
};
