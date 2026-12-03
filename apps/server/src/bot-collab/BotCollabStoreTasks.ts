import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { allowTaskTransition } from "../orchestration-v2/taskLifecycle.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  type RawItemRow,
  type RawRunRow,
  type RawTaskRow,
  botTaskLifecycleState,
  encodeJson,
  decodeItem,
  decodeRun,
  decodeTask,
} from "./BotCollabStoreShared.ts";

class DispatchItemRejected extends Schema.TaggedError<DispatchItemRejected>()(
  "DispatchItemRejected",
  {
    itemId: Schema.String,
    reason: Schema.Literals(["not_found", "closed"]),
  },
) {}

class DuplicateQueuedTask extends Schema.TaggedError<DuplicateQueuedTask>()("DuplicateQueuedTask", {
  itemId: Schema.String,
  taskId: Schema.String,
}) {}

export const makeTasksOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot, bumpSnapshotIf, insertEventRow } = ctx;

  const listTasksByCoordinator: BotCollabStore["Service"]["listTasksByCoordinator"] = (
    coordinatorThreadId,
  ) =>
    sql<RawTaskRow>`
      SELECT t.* FROM bot_collab_tasks t
      JOIN bot_collab_runs r ON r.id = t.run_id
      WHERE r.coordinator_thread_id = ${coordinatorThreadId}
      ORDER BY t.created_at DESC, t.id DESC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const getRun: BotCollabStore["Service"]["getRun"] = (runId) =>
    sql<RawRunRow>`SELECT * FROM bot_collab_runs WHERE id = ${runId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeRun(rows[0]) : null)),
      Effect.orDie,
    );

  const getRunByEventDedupeKey: BotCollabStore["Service"]["getRunByEventDedupeKey"] = Effect.fn(
    "BotCollabStore.getRunByEventDedupeKey",
  )(function* (dedupeKey) {
    const rows = yield* sql<RawRunRow>`
      SELECT * FROM bot_collab_runs WHERE event_dedupe_key = ${dedupeKey}
    `;
    return rows[0] ? decodeRun(rows[0]) : null;
  }, Effect.orDie);

  const getActiveRunByCoordinator: BotCollabStore["Service"]["getActiveRunByCoordinator"] = (
    coordinatorThreadId,
  ) =>
    sql<RawRunRow>`
      SELECT * FROM bot_collab_runs
      WHERE coordinator_thread_id = ${coordinatorThreadId} AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeRun(rows[0]) : null)),
      Effect.orDie,
    );

  const updateRunStatus: BotCollabStore["Service"]["updateRunStatus"] = (
    runId,
    status,
    updatedAt,
  ) =>
    sql`
      UPDATE bot_collab_runs
      SET status = ${status}, updated_at = ${updatedAt}
      WHERE id = ${runId}
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.asVoid,
      Effect.orDie,
    );

  const getTask: BotCollabStore["Service"]["getTask"] = (taskId) =>
    sql<RawTaskRow>`SELECT * FROM bot_collab_tasks WHERE id = ${taskId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.orDie,
    );

  const getTaskWorkspaceBaseline: BotCollabStore["Service"]["getTaskWorkspaceBaseline"] = (
    taskId,
  ) =>
    sql<{ readonly workspace_baseline_json: string | null }>`
      SELECT workspace_baseline_json FROM bot_collab_tasks WHERE id = ${taskId} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0]?.workspace_baseline_json ?? null),
      Effect.orDie,
    );

  const setTaskWorkspaceBaseline: BotCollabStore["Service"]["setTaskWorkspaceBaseline"] = (input) =>
    sql`
      UPDATE bot_collab_tasks
      SET workspace_baseline_json = ${input.baselineJson}, updated_at = ${input.now}
      WHERE id = ${input.taskId}
    `.pipe(Effect.asVoid, Effect.orDie);

  const getTaskByWorkerThread: BotCollabStore["Service"]["getTaskByWorkerThread"] = (threadId) =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE worker_thread_id = ${threadId}
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.orDie,
    );

  const getLaunchedWorker: BotCollabStore["Service"]["getLaunchedWorker"] = (
    taskId,
    dispatchId,
  ) => {
    const prefix = `bot:launch:${taskId}:${dispatchId}`;
    return sql<{ readonly command_id: string; readonly aggregate_id: string }>`
      SELECT command_id, aggregate_id FROM orchestration_command_receipts AS receipt
      WHERE status = 'accepted' AND (
        command_id = ${prefix} OR command_id GLOB ${`${prefix}:attempt:*`}
        OR command_id = ${`${prefix}:initial-message`}
      ) AND command_type IN ('thread.create', 'message.dispatch')
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = receipt.aggregate_id)
      ORDER BY accepted_at DESC LIMIT 1
    `.pipe(
      Effect.map(([row]) =>
        row
          ? {
              threadId: row.aggregate_id,
              commandId: row.command_id.replace(/:initial-message$/, ""),
            }
          : null,
      ),
      Effect.orDie,
    );
  };

  const listTasksByRun: BotCollabStore["Service"]["listTasksByRun"] = (runId) =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE run_id = ${runId}
      ORDER BY sort_order ASC, created_at ASC, id ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const listActiveTasks: BotCollabStore["Service"]["listActiveTasks"] = () =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE status IN ('queued', 'running', 'waiting_reply', 'waiting_gate', 'stuck')
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const listUncleanedFinishedTasks: BotCollabStore["Service"]["listUncleanedFinishedTasks"] = (
    now,
  ) =>
    sql<RawTaskRow>`
        SELECT * FROM bot_collab_tasks
        WHERE status IN ('completed', 'failed', 'cancelled')
          AND worktree_path IS NOT NULL
          AND worktree_cleaned_at IS NULL
          AND (repo_path IS NULL OR worktree_path != repo_path)
          AND CASE WHEN json_valid(reclaim_state_json) THEN
            json_extract(reclaim_state_json, '$.gaveUpAt') IS NULL
            AND COALESCE(json_extract(reclaim_state_json, '$.nextAttemptAt') <= ${now}, 1)
          ELSE 1 END
        ORDER BY updated_at ASC
      `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const listArchivableThreadIds: BotCollabStore["Service"]["listArchivableThreadIds"] = (before) =>
    sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.archived_at IS NULL
        AND t.deleted_at IS NULL
        AND t.updated_at <= ${before}
        AND (
          (
            substr(t.title, 1, 6) = '[Bot] '
            AND json_extract(t.payload_json, '$.createdBy') = 'agent'
            AND json_extract(t.payload_json, '$.creationSource') = 'mcp'
          )
          OR t.thread_id IN (
            SELECT worker_thread_id FROM bot_collab_tasks WHERE worker_thread_id IS NOT NULL
          )
          OR t.thread_id IN (
            SELECT related_thread_id FROM bot_collab_timeline
            WHERE kind = 'upkeep_run' AND related_thread_id IS NOT NULL
          )
          -- Upkeep threads from before the run rows existed.
          OR (
            t.title LIKE '% · Memory upkeep'
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages m
              WHERE m.thread_id = t.thread_id
                AND json_extract(m.payload_json, '$.scheduledTaskId') LIKE 'bot-tidy:%'
            )
          )
        )
        AND t.thread_id NOT IN (SELECT home_thread_id FROM bot_collab_bots)
        AND NOT EXISTS (
          SELECT 1 FROM bot_collab_tasks active
          WHERE active.worker_thread_id = t.thread_id
            AND active.status NOT IN ('completed', 'failed', 'cancelled')
        )
      ORDER BY t.updated_at ASC
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.thread_id)),
      Effect.orDie,
    );

  const listInterruptedLaunches: BotCollabStore["Service"]["listInterruptedLaunches"] = () =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE status IN ('running', 'stuck')
        AND worker_thread_id IS NULL
        AND dispatch_id IS NOT NULL
        AND takeover_state IS NULL
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const createDispatchBatch: BotCollabStore["Service"]["createDispatchBatch"] = Effect.fn(
    "BotCollabStore.createDispatchBatch",
  )(function (input) {
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const eventDedupeKey = input.createRun?.eventDedupeKey;
          if (eventDedupeKey !== undefined) {
            const run = yield* getRunByEventDedupeKey(eventDedupeKey);
            if (run !== null) return { outcome: "existing" as const, run };
          }
          const itemLinks = yield* input.prepareItemLinks;
          for (const link of itemLinks) {
            const itemRows = yield* sql<RawItemRow>`
              SELECT * FROM bot_collab_items WHERE id = ${link.itemId} LIMIT 1
            `;
            const item = itemRows[0];
            if (!item || item.bot_id !== link.botId) {
              return yield* new DispatchItemRejected({ itemId: link.itemId, reason: "not_found" });
            }
            if (item.state === "done" || item.state === "dropped") {
              return yield* new DispatchItemRejected({ itemId: link.itemId, reason: "closed" });
            }
            const duplicate = yield* sql<{ readonly id: string }>`
              SELECT task.id
              FROM bot_collab_tasks task
              WHERE task.status IN ('queued', 'waiting_gate')
                AND (task.id = ${item.worker_task_id}
                  OR task.id IN (SELECT value FROM json_each(${item.worker_task_ids_json ?? "[]"})))
                AND EXISTS (
                  SELECT 1 FROM json_each(${encodeJson(
                    input.tasks.filter((task) => link.taskIds.includes(task.id)),
                  )}) requested
                  WHERE json_extract(requested.value, '$.title') = task.title
                    AND json_extract(requested.value, '$.spec') = task.spec
                )
              ORDER BY task.created_at, task.id
              LIMIT 1
            `;
            if (duplicate[0]) {
              return yield* new DuplicateQueuedTask({
                itemId: link.itemId,
                taskId: duplicate[0].id,
              });
            }
          }
          if (input.createRun) {
            const run = input.createRun;
            yield* sql`
              INSERT INTO bot_collab_runs (
                id, project_id, coordinator_thread_id, objective, status, created_at, updated_at, event_dedupe_key
              ) VALUES (
                ${run.id}, ${run.projectId}, ${run.coordinatorThreadId}, ${run.objective},
                ${run.status}, ${run.createdAt}, ${run.updatedAt}, ${eventDedupeKey ?? null}
              )
            `;
            yield* insertEventRow({
              runId: run.id,
              eventType: "run.created",
              payload: { objective: run.objective, coordinatorThreadId: run.coordinatorThreadId },
              createdAt: input.now,
            });
          } else if (input.reactivateRunId) {
            yield* sql`
              UPDATE bot_collab_runs
              SET status = 'active', updated_at = ${input.now}
              WHERE id = ${input.reactivateRunId}
            `;
          }

          for (const gate of input.gates) {
            yield* sql`
              INSERT INTO bot_collab_gates (
                id, run_id, title, question, blocked_task_ids_json,
                status, resolution_note, resolved_by, created_at, resolved_at
              ) VALUES (
                ${gate.id}, ${gate.runId}, ${gate.title}, ${gate.question},
                ${encodeJson(gate.blockedTaskIds)}, ${gate.status},
                ${gate.resolutionNote}, ${gate.resolvedBy}, ${gate.createdAt}, ${gate.resolvedAt}
              )
            `;
            yield* insertEventRow({
              runId: gate.runId,
              taskId: gate.blockedTaskIds[0] ?? null,
              eventType: "gate.created",
              payload: { gateId: gate.id, title: gate.title },
              createdAt: input.now,
            });
          }

          const runIdForOrder =
            input.createRun?.id ?? input.reactivateRunId ?? input.tasks[0]?.runId ?? null;
          let nextSortOrder = 0;
          if (runIdForOrder !== null) {
            const maxRows = yield* sql<{ readonly max_sort: number | null }>`
              SELECT MAX(sort_order) AS max_sort FROM bot_collab_tasks WHERE run_id = ${runIdForOrder}
            `;
            nextSortOrder = maxRows[0]?.max_sort ?? 0;
          }

          for (const task of input.tasks) {
            nextSortOrder += 10;
            const sortOrder = task.sortOrder ?? nextSortOrder;
            yield* sql`
              INSERT INTO bot_collab_tasks (
                id, run_id, title, spec, depends_on_json, gate_id, target_json,
                runtime_mode, interaction_mode, link_origin_json,
                status, dispatch_id, worker_thread_id, provider_instance_id, model,
                worktree_path, branch, worktree_cleaned_at, result_status, summary, result,
                changed_files_json, worker_done_submitted_at, error_message, last_activity_at,
                stuck_notified_at, repo_path, repo_key, target_branch, scope_json, target_reason, kind, sort_order, created_at, updated_at
              ) VALUES (
                ${task.id}, ${task.runId}, ${task.title}, ${task.spec},
                ${encodeJson(task.dependsOn)}, ${task.gateId},
                ${task.target ? encodeJson(task.target) : null},
                ${task.runtimeMode}, ${task.interactionMode},
                ${task.linkOrigin ? encodeJson(task.linkOrigin) : null},
                ${task.status}, ${task.dispatchId}, ${task.workerThreadId},
                ${task.providerInstanceId}, ${task.model}, ${task.worktreePath}, ${task.branch},
                ${task.worktreeCleanedAt}, ${task.resultStatus}, ${task.summary}, ${task.result},
                ${encodeJson(task.changedFiles)}, ${task.workerDoneSubmittedAt},
                ${task.errorMessage}, ${task.lastActivityAt}, ${task.stuckNotifiedAt},
                ${task.repoPath}, ${task.repoKey ?? null}, ${task.targetBranch},
                ${task.scope.length > 0 ? encodeJson(task.scope) : null},
                ${task.targetReason ?? null},
                ${task.kind ?? null},
                ${sortOrder},
                ${task.createdAt}, ${task.updatedAt}
              )
            `;
            for (const depTaskId of task.dependsOn) {
              yield* sql`
                INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
                VALUES (${task.id}, ${depTaskId}, ${task.runId})
              `;
            }
            yield* insertEventRow({
              runId: task.runId,
              taskId: task.id,
              eventType: "task.queued",
              payload: { title: task.title, dependsOn: task.dependsOn, gateId: task.gateId },
              createdAt: input.now,
            });
          }

          for (const link of itemLinks) {
            const itemRows = yield* sql<RawItemRow>`
              SELECT * FROM bot_collab_items WHERE id = ${link.itemId} LIMIT 1
            `;
            const item = itemRows[0] ? decodeItem(itemRows[0]) : null;
            if (!item) continue;
            const taskIds = [...new Set([...(item.workerTaskIds ?? []), ...link.taskIds])];
            const earlier = item.iterations ?? [];
            const last = earlier.at(-1);
            const sameTurn =
              last && link.originRunId !== null && last.originRunId === link.originRunId;
            const iterations = sameTurn
              ? [
                  ...earlier.slice(0, -1),
                  { ...last, taskIds: [...new Set([...last.taskIds, ...link.taskIds])] },
                ]
              : [
                  ...earlier,
                  {
                    number: earlier.length + 1,
                    title: link.iterationTitle,
                    taskIds: link.taskIds,
                    originRunId: link.originRunId,
                    createdAt: input.now,
                  },
                ];
            yield* sql`
              UPDATE bot_collab_items
              SET assignee_type = 'worker',
                  assignee_label = ${link.assigneeLabel},
                  worker_task_id = ${link.workerTaskId},
                  worker_task_ids_json = ${encodeJson(taskIds)},
                  iterations_json = ${encodeJson(iterations)},
                  auto_close = CASE WHEN ${link.autoClose ? 1 : 0} = 1 THEN 1 ELSE auto_close END,
                  waiting_reason = CASE WHEN state = 'waiting' THEN NULL ELSE waiting_reason END,
                  state = CASE WHEN state IN ('stale', 'waiting') THEN 'in_progress' ELSE state END,
                  last_moved_at = ${input.now},
                  updated_at = ${input.now}
              WHERE id = ${link.itemId}
            `;
          }
          return { outcome: "created" as const, itemLinks };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.outcome === "created")),
        Effect.catchTags({
          DispatchItemRejected: ({ itemId, reason }) =>
            Effect.succeed({ outcome: "rejected" as const, itemId, reason }),
          DuplicateQueuedTask: ({ itemId, taskId }) =>
            Effect.succeed({ outcome: "duplicate" as const, itemId, taskId }),
        }),
        Effect.orDie,
      );
  });

  const claimTaskForLaunch: BotCollabStore["Service"]["claimTaskForLaunch"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const candidate = yield* getTask(input.taskId);
          if (
            !candidate ||
            !(yield* allowTaskTransition(candidate.id, botTaskLifecycleState(candidate), "running"))
          )
            return null;
          const rows = yield* sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        status = 'running',
        dispatch_id = ${input.dispatchId},
        last_activity_at = ${input.now},
        stuck_notified_at = NULL,
        queue_json = NULL,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND run_id = ${input.runId}
        AND status = 'queued'
        AND dispatch_id IS NULL
        AND worker_thread_id IS NULL
        AND (
          gate_id IS NULL
          OR EXISTS (
            SELECT 1 FROM bot_collab_gates g
            WHERE g.id = bot_collab_tasks.gate_id
              AND g.run_id = bot_collab_tasks.run_id
              AND g.status = 'approved'
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM bot_collab_task_deps d
          LEFT JOIN bot_collab_tasks dep ON dep.id = d.dep_task_id
          WHERE d.task_id = bot_collab_tasks.id
            AND (
              dep.id IS NULL
              OR d.run_id != bot_collab_tasks.run_id
              OR dep.run_id != bot_collab_tasks.run_id
              OR dep.status != 'completed'
            )
        )
      RETURNING *
    `;
          return rows[0] ? decodeTask(rows[0]) : null;
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );

  return {
    listTasksByCoordinator,
    getRun,
    getRunByEventDedupeKey,
    getActiveRunByCoordinator,
    updateRunStatus,
    getTask,
    getTaskWorkspaceBaseline,
    setTaskWorkspaceBaseline,
    getTaskByWorkerThread,
    getLaunchedWorker,
    listTasksByRun,
    listActiveTasks,
    listUncleanedFinishedTasks,
    listArchivableThreadIds,
    listInterruptedLaunches,
    createDispatchBatch,
    claimTaskForLaunch,
  };
};
