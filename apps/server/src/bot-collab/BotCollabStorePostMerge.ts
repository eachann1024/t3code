import * as Effect from "effect/Effect";
import type {
  BotCollabStore,
  PostMergeCommand,
  PostMergePending,
  PostMergePhase,
} from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { encodeJson, parseJson } from "./BotCollabStoreShared.ts";

interface RawPostMergeRow {
  readonly attempt_id: string;
  readonly repo_path: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly coordinator_thread_id: string;
  readonly target_branch: string;
  readonly task_ids_json: string;
  readonly step: string;
  readonly started_at: string;
  readonly alerts_sent: number | null;
  readonly commands_json: string | null;
  readonly status: string;
}

const decodeCommands = (raw: string | null): ReadonlyArray<PostMergeCommand> => {
  const parsed = parseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const commands: Array<PostMergeCommand> = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const pid = (entry as { readonly pid?: unknown }).pid;
    const command = (entry as { readonly command?: unknown }).command;
    const startedAtMs = (entry as { readonly startedAtMs?: unknown }).startedAtMs;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) continue;
    if (typeof command !== "string" || command.length === 0) continue;
    if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) continue;
    commands.push({ pid, command, startedAtMs });
  }
  return commands;
};

interface RawPostMergePendingRow {
  readonly repo_path: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly coordinator_thread_id: string;
  readonly target_branch: string;
  readonly task_ids_json: string;
  readonly latest_sha: string;
}

const decodeTaskIds = (raw: string): ReadonlyArray<string> => {
  const parsed = parseJson<unknown>(raw, []);
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
};

const decodePending = (row: RawPostMergePendingRow): PostMergePending => ({
  repoPath: row.repo_path,
  runId: row.run_id,
  projectId: row.project_id,
  coordinatorThreadId: row.coordinator_thread_id,
  targetBranch: row.target_branch,
  taskIds: decodeTaskIds(row.task_ids_json),
  latestSha: row.latest_sha,
});

/**
 * Records one merged task on the repo's waiting batch, inside the caller's transaction.
 * A second task keeps the batch's original run.
 */
export const enqueuePostMergePending = Effect.fn("BotCollabStore.enqueuePostMergePending")(
  function* (
    sql: StoreCtx["sql"],
    input: {
      readonly repoPath: string;
      readonly runId: string;
      readonly targetBranch: string;
      readonly taskId: string;
      readonly sha: string;
      readonly now: string;
    },
  ) {
    const runs = yield* sql<{
      readonly project_id: string;
      readonly coordinator_thread_id: string;
    }>`
      SELECT project_id, coordinator_thread_id
      FROM bot_collab_runs
      WHERE id = ${input.runId}
      LIMIT 1
    `;
    const run = runs[0];
    if (!run) return;
    const existing = yield* sql<{ readonly task_ids_json: string }>`
      SELECT task_ids_json
      FROM bot_collab_post_merge_pending
      WHERE repo_path = ${input.repoPath}
      LIMIT 1
    `;
    const row = existing[0];
    if (row) {
      const ids = decodeTaskIds(row.task_ids_json);
      const next = ids.includes(input.taskId) ? ids : [...ids, input.taskId];
      yield* sql`
        UPDATE bot_collab_post_merge_pending
        SET
          task_ids_json = ${encodeJson(next)},
          latest_sha = ${input.sha},
          updated_at = ${input.now}
        WHERE repo_path = ${input.repoPath}
      `;
      return;
    }
    yield* sql`
      INSERT INTO bot_collab_post_merge_pending (
        repo_path, run_id, project_id, coordinator_thread_id, target_branch,
        task_ids_json, latest_sha, updated_at
      ) VALUES (
        ${input.repoPath},
        ${input.runId},
        ${run.project_id},
        ${run.coordinator_thread_id},
        ${input.targetBranch},
        ${encodeJson([input.taskId])},
        ${input.sha},
        ${input.now}
      )
    `;
  },
);

const decodePhase = (row: RawPostMergeRow): PostMergePhase => ({
  attemptId: row.attempt_id,
  repoPath: row.repo_path,
  runId: row.run_id,
  projectId: row.project_id,
  coordinatorThreadId: row.coordinator_thread_id,
  targetBranch: row.target_branch,
  taskIds: decodeTaskIds(row.task_ids_json),
  step: row.step,
  startedAt: row.started_at,
  alertsSent: row.alerts_sent ?? 0,
  commands: decodeCommands(row.commands_json),
});

export const makePostMergeOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshotIf, insertEventRow, insertOutboxRow } = ctx;

  const savePostMergePhase: BotCollabStore["Service"]["savePostMergePhase"] = (input) =>
    sql`
      INSERT INTO bot_collab_post_merge (
        repo_path, attempt_id, run_id, project_id, coordinator_thread_id, target_branch,
        task_ids_json, step, started_at, alerts_sent, commands_json, status, updated_at
      ) VALUES (
        ${input.repoPath},
        ${input.attemptId},
        ${input.runId},
        ${input.projectId},
        ${input.coordinatorThreadId},
        ${input.targetBranch},
        ${encodeJson(input.taskIds)},
        ${input.step},
        ${input.startedAt},
        0,
        ${encodeJson([])},
        'running',
        ${input.now}
      )
      ON CONFLICT(repo_path) DO UPDATE SET
        attempt_id = excluded.attempt_id,
        run_id = excluded.run_id,
        project_id = excluded.project_id,
        coordinator_thread_id = excluded.coordinator_thread_id,
        target_branch = excluded.target_branch,
        task_ids_json = excluded.task_ids_json,
        step = excluded.step,
        started_at = excluded.started_at,
        alerts_sent = 0,
        commands_json = excluded.commands_json,
        status = 'running',
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const updatePostMergeLive: BotCollabStore["Service"]["updatePostMergeLive"] = (input) =>
    sql`
      UPDATE bot_collab_post_merge
      SET
        step = ${input.step},
        commands_json = ${encodeJson(input.commands)},
        updated_at = ${input.now}
      WHERE attempt_id = ${input.attemptId}
        AND status = 'running'
    `.pipe(Effect.asVoid, Effect.orDie);

  const listRunningPostMerge: BotCollabStore["Service"]["listRunningPostMerge"] = () =>
    sql<RawPostMergeRow>`
      SELECT * FROM bot_collab_post_merge WHERE status = 'running' ORDER BY started_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodePhase)),
      Effect.orDie,
    );

  const claimPostMergeAlert: BotCollabStore["Service"]["claimPostMergeAlert"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawPostMergeRow>`
            UPDATE bot_collab_post_merge
            SET alerts_sent = ${input.bucket}, updated_at = ${input.now}
            WHERE attempt_id = ${input.attemptId}
              AND status = 'running'
              AND COALESCE(alerts_sent, 0) < ${input.bucket}
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return false;
          yield* insertOutboxRow(input.outbox);
          yield* insertEventRow({
            runId: row.run_id,
            taskId: decodePhase(row).taskIds[0] ?? null,
            eventType: "post_merge.limit",
            payload: { attemptId: row.attempt_id, step: row.step, bucket: input.bucket },
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const interruptPostMerge: BotCollabStore["Service"]["interruptPostMerge"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawPostMergeRow>`
            UPDATE bot_collab_post_merge
            SET status = 'interrupted', updated_at = ${input.now}
            WHERE attempt_id = ${input.attemptId}
              AND status = 'running'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return false;
          if (input.retrySha !== undefined) {
            yield* sql`
              INSERT INTO bot_collab_post_merge_pending (
                repo_path, run_id, project_id, coordinator_thread_id, target_branch,
                task_ids_json, latest_sha, updated_at
              ) VALUES (
                ${row.repo_path}, ${row.run_id}, ${row.project_id}, ${row.coordinator_thread_id},
                ${row.target_branch}, ${row.task_ids_json}, ${input.retrySha}, ${input.now}
              ) ON CONFLICT(repo_path) DO UPDATE SET task_ids_json = (
                SELECT json_group_array(value) FROM (
                  SELECT value FROM json_each(excluded.task_ids_json)
                  UNION SELECT value FROM json_each(bot_collab_post_merge_pending.task_ids_json)
                )
              ), updated_at = excluded.updated_at
            `;
          }
          yield* insertOutboxRow(input.outbox);
          yield* insertEventRow({
            runId: row.run_id,
            taskId: decodePhase(row).taskIds[0] ?? null,
            eventType: "post_merge.interrupted",
            payload: { attemptId: row.attempt_id, step: row.step, startedAt: row.started_at },
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const finishPostMerge: BotCollabStore["Service"]["finishPostMerge"] = (attemptId, outbox) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly attempt_id: string }>`
        DELETE FROM bot_collab_post_merge WHERE attempt_id = ${attemptId} AND status = 'running'
        RETURNING attempt_id
      `;
          if (rows.length > 0 && outbox !== undefined) yield* insertOutboxRow(outbox);
        }),
      )
      .pipe(Effect.orDie);

  const getPostMergePending: BotCollabStore["Service"]["getPostMergePending"] = (repoPath) =>
    sql<RawPostMergePendingRow>`
      SELECT * FROM bot_collab_post_merge_pending WHERE repo_path = ${repoPath} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodePending(rows[0]) : null)),
      Effect.orDie,
    );

  const listPostMergePending: BotCollabStore["Service"]["listPostMergePending"] = () =>
    sql<RawPostMergePendingRow>`
      SELECT * FROM bot_collab_post_merge_pending ORDER BY updated_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodePending)),
      Effect.orDie,
    );

  const deletePostMergePending: BotCollabStore["Service"]["deletePostMergePending"] = (
    repoPath,
    latestSha,
  ) =>
    sql`
      DELETE FROM bot_collab_post_merge_pending WHERE repo_path = ${repoPath} AND latest_sha = ${latestSha}
    `.pipe(Effect.asVoid, Effect.orDie);

  const claimPostMergePending: BotCollabStore["Service"]["claimPostMergePending"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawPostMergePendingRow>`
            DELETE FROM bot_collab_post_merge_pending
            WHERE repo_path = ${input.repoPath}
              AND NOT EXISTS (
                SELECT 1 FROM bot_collab_post_merge
                WHERE repo_path = ${input.repoPath}
                  AND status = 'running'
              )
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* savePostMergePhase({
            attemptId: input.attemptId,
            repoPath: row.repo_path,
            runId: row.run_id,
            projectId: row.project_id,
            coordinatorThreadId: row.coordinator_thread_id,
            targetBranch: row.target_branch,
            taskIds: decodeTaskIds(row.task_ids_json),
            step: input.step,
            startedAt: input.startedAt,
            now: input.now,
          });
          return decodePending(row);
        }),
      )
      .pipe(Effect.orDie);

  return {
    savePostMergePhase,
    updatePostMergeLive,
    listRunningPostMerge,
    claimPostMergeAlert,
    interruptPostMerge,
    finishPostMerge,
    getPostMergePending,
    listPostMergePending,
    deletePostMergePending,
    claimPostMergePending,
  };
};
