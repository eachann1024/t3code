import * as Effect from "effect/Effect";
import type { PostMergeCommand, PostMergePhase } from "./BotCollabStore.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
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

const decodePhase = (row: RawPostMergeRow): PostMergePhase => ({
  attemptId: row.attempt_id,
  repoPath: row.repo_path,
  runId: row.run_id,
  projectId: row.project_id,
  coordinatorThreadId: row.coordinator_thread_id,
  targetBranch: row.target_branch,
  taskIds: parseJson<string[]>(row.task_ids_json, []).filter((id) => typeof id === "string"),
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

  const finishPostMerge: BotCollabStore["Service"]["finishPostMerge"] = (attemptId) =>
    sql`
      DELETE FROM bot_collab_post_merge
      WHERE attempt_id = ${attemptId}
        AND status = 'running'
    `.pipe(Effect.asVoid, Effect.orDie);

  return {
    savePostMergePhase,
    updatePostMergeLive,
    listRunningPostMerge,
    claimPostMergeAlert,
    interruptPostMerge,
    finishPostMerge,
  };
};
