import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { BotRepoSettings } from "./types.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { enqueuePostMergePending } from "./BotCollabStorePostMerge.ts";
import { type RawTaskRow, decodeTask, encodeJson, parseJson } from "./BotCollabStoreShared.ts";

export const makeMergeOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshotIf, insertEventRow } = ctx;

  const recordTaskCommit: BotCollabStore["Service"]["recordTaskCommit"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              merged_commit_sha = ${input.commitSha},
              merge_note = ${input.note},
              changed_files_json = ${encodeJson(input.changedFiles)},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND dispatch_id = ${input.expectedDispatchId}
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.committed",
            payload: {
              commitSha: input.commitSha,
              note: input.note,
              changedFiles: input.changedFiles,
            },
            createdAt: input.now,
          });
          if (input.enqueuePostMerge && input.commitSha) {
            yield* enqueuePostMergePending(sql, {
              repoPath: input.enqueuePostMerge.repoPath,
              runId: input.enqueuePostMerge.runId,
              targetBranch: input.enqueuePostMerge.targetBranch,
              taskId: row.id,
              sha: input.commitSha,
              now: input.now,
            });
          }
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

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
                  AND takeover_state IS NULL
                  AND COALESCE(merge_state, '') != 'merging'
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
        AND status IN ('running', 'stuck')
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
              workspace_baseline_json = NULL,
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
    readonly check_command: string | null;
    readonly install_command: string | null;
    readonly prebuild_command: string | null;
  }
  const decodeRepoSettings = (row: RepoSettingsRow): BotRepoSettings => ({
    repoPath: row.repo_path,
    checkCommand: row.check_command ?? "",
    installCommand: row.install_command ?? "",
    prebuildCommand: row.prebuild_command ?? "",
  });

  const getRepoSettings: BotCollabStore["Service"]["getRepoSettings"] = (repoPath) =>
    sql<RepoSettingsRow>`
      SELECT repo_path, check_command, install_command, prebuild_command
      FROM bot_collab_repo_settings WHERE repo_path = ${repoPath} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeRepoSettings(rows[0]) : null)),
      Effect.orDie,
    );

  const listRepoSettings: BotCollabStore["Service"]["listRepoSettings"] = () =>
    sql<RepoSettingsRow>`
      SELECT repo_path, check_command, install_command, prebuild_command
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
        1,
        '',
        ${settings.checkCommand},
        ${settings.installCommand},
        ${settings.prebuildCommand},
        ${now}
      )
      ON CONFLICT(repo_path) DO UPDATE SET
        post_merge_enabled = excluded.post_merge_enabled,
        auto_merge = 1,
        setup_command = '',
        check_command = excluded.check_command,
        install_command = excluded.install_command,
        prebuild_command = excluded.prebuild_command,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const deleteRepoSettings: BotCollabStore["Service"]["deleteRepoSettings"] = (repoPath) =>
    sql`DELETE FROM bot_collab_repo_settings WHERE repo_path = ${repoPath}`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );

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
    recordTaskCommit,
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
    deleteRepoSettings,
    listLegacyPostMergeFlags,
    setWorkLimitWhereUnset,
    listTaskRepoPaths,
    runMigrationOnce,
    listMergingTasks,
  };
};
