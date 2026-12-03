import * as Effect from "effect/Effect";
import { allowTaskTransition } from "../orchestration-v2/taskLifecycle.ts";
import { type BotReclaimState, type BotTaskRecord, EMPTY_RECLAIM_STATE } from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { enqueuePostMergePending } from "./BotCollabStorePostMerge.ts";
import {
  type RawTaskRow,
  type NewOutboxInput,
  SETTLED_BEFORE_REPLY_ANSWER,
  botTaskLifecycleState,
  encodeJson,
  decodeTask,
  parseJson,
} from "./BotCollabStoreShared.ts";

export const makeTaskLifecycleOps = (
  ctx: StoreCtx,
  deps: { readonly getTask: BotCollabStore["Service"]["getTask"] },
) => {
  const { sql, bumpSnapshotIf, bumpVersion, insertEventRow, insertOutboxRow } = ctx;
  const { getTask } = deps;

  const recordTaskTerminal = Effect.fn("BotCollabStore.recordTaskTerminal")(function* (
    row: Pick<
      RawTaskRow,
      "id" | "run_id" | "dispatch_id" | "title" | "status" | "summary" | "worker_thread_id"
    >,
    now: string,
    payload: Record<string, unknown>,
    outbox?: NewOutboxInput,
  ) {
    yield* insertEventRow({
      runId: row.run_id,
      taskId: row.id,
      eventType: "task.terminal",
      payload: { ...payload, status: row.status, dispatchId: row.dispatch_id },
      createdAt: now,
    });
    if (outbox) {
      yield* insertOutboxRow(outbox);
      return;
    }
    const [run] = yield* sql<{
      readonly project_id: string;
      readonly coordinator_thread_id: string;
    }>`
      SELECT project_id, coordinator_thread_id FROM bot_collab_runs WHERE id = ${row.run_id}
    `;
    if (!run) return;
    const dedupeKey = `task-terminal:${row.id}:${row.dispatch_id ?? "queued"}`;
    yield* insertOutboxRow({
      id: `botout:${dedupeKey}`,
      dedupeKey,
      kind: "coordinator_wake",
      runId: row.run_id,
      taskId: row.id,
      projectId: run.project_id,
      targetThreadId: run.coordinator_thread_id,
      senderThreadId: row.worker_thread_id,
      waitForRunId: null,
      text: `[Bot Worker Done] ${row.id} (${row.title}): ${row.status}\n${row.summary ?? ""}`,
      commandId: `bot:${dedupeKey}`,
      messageId: `bot-msg:${dedupeKey}`,
      mode: "queue",
      nextAttemptAtMs: Date.parse(now),
      createdAt: now,
    });
  });

  const attachWorkerThread: BotCollabStore["Service"]["attachWorkerThread"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        worker_thread_id = ${input.workerThreadId},
        provider_instance_id = ${input.providerInstanceId},
        model = ${input.model},
        model_fallback_to = CASE
          WHEN COALESCE(model_fallback_count, 0) > 0
          THEN ${`${input.providerInstanceId} / ${input.model}`}
          ELSE model_fallback_to
        END,
        worktree_path = COALESCE(${input.worktreePath}, worktree_path),
        branch = COALESCE(${input.branch}, branch),
        last_activity_at = ${input.now},
        stuck_notified_at = NULL,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND dispatch_id = ${input.dispatchId}
        AND worker_thread_id IS NULL
        AND status IN ('running', 'stuck', 'waiting_reply')
      RETURNING *
    `.pipe(
      Effect.tap((rows) =>
        rows[0]
          ? insertEventRow({
              runId: rows[0].run_id,
              taskId: rows[0].id,
              eventType: "task.dispatched",
              payload: {
                dispatchId: input.dispatchId,
                workerThreadId: input.workerThreadId,
                providerInstanceId: input.providerInstanceId,
                model: input.model,
              },
              createdAt: input.now,
            })
          : Effect.void,
      ),
      Effect.map((rows) => {
        if (rows[0]) bumpVersion();
        return rows[0] ? decodeTask(rows[0]) : null;
      }),
      Effect.orDie,
    );

  const updateTaskWorkspace: BotCollabStore["Service"]["updateTaskWorkspace"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        worktree_path = COALESCE(${input.worktreePath}, worktree_path),
        branch = COALESCE(${input.branch}, branch),
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND worker_thread_id IS ${input.workerThreadId}
        AND status IN ('running', 'stuck', 'waiting_reply')
        AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
      RETURNING *
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) bumpVersion();
        return rows[0] ? decodeTask(rows[0]) : null;
      }),
      Effect.orDie,
    );

  const markTaskWaitingGate: BotCollabStore["Service"]["markTaskWaitingGate"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (
            !task ||
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), "waiting_gate"))
          )
            return false;
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET status = 'waiting_gate', updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND run_id = ${input.runId}
              AND gate_id = ${input.gateId}
              AND status = 'queued'
            RETURNING *
          `;
          if (!rows[0]) return false;
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.taskId,
            eventType: "task.waiting_gate",
            payload: input.payload,
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const settleWorkElapsedMs = (
    currentElapsedMs: number | null,
    countingSince: string | null,
    now: string,
  ): number => {
    let elapsed = currentElapsedMs ?? 0;
    const sinceMs = countingSince ? Date.parse(countingSince) : Number.NaN;
    const nowMs = Date.parse(now);
    if (Number.isFinite(sinceMs) && Number.isFinite(nowMs) && nowMs > sinceMs) {
      elapsed += nowMs - sinceMs;
    }
    return elapsed;
  };

  const failTaskFromNonTerminal: BotCollabStore["Service"]["failTaskFromNonTerminal"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (
            !task ||
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), "failed"))
          )
            return null;
          const clockRows = yield* sql<{
            readonly work_elapsed_ms: number | null;
            readonly work_counting_since: string | null;
          }>`
            SELECT work_elapsed_ms, work_counting_since
            FROM bot_collab_tasks
            WHERE id = ${input.taskId}
            LIMIT 1
          `;
          const settledElapsedMs = settleWorkElapsedMs(
            clockRows[0]?.work_elapsed_ms ?? null,
            clockRows[0]?.work_counting_since ?? null,
            input.now,
          );
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'failed',
              result_status = 'failed',
              summary = ${input.summary},
              error_message = ${input.errorMessage},
              stuck_notified_at = NULL,
              work_elapsed_ms = ${settledElapsedMs},
              work_counting_since = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND ${sql.in("status", [...input.expectedStatuses])}
              AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
              AND (${input.expectedWorkerThreadId ?? null} IS NULL OR worker_thread_id = ${input.expectedWorkerThreadId ?? null})
              AND takeover_state IS NULL
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, ${SETTLED_BEFORE_REPLY_ANSWER}),
              answered_by = COALESCE(answered_by, 'coordinator'),
              answered_at = COALESCE(answered_at, ${input.now})
            WHERE task_id = ${input.taskId} AND status = 'pending'
          `;
          yield* sql`
            UPDATE bot_collab_outbox
            SET status = 'dead', last_error = ${input.errorMessage}
            WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
          `;
          if (input.eventType) {
            yield* insertEventRow({
              runId: row.run_id,
              taskId: row.id,
              eventType: input.eventType,
              payload: input.payload ?? { summary: input.summary },
              createdAt: input.now,
            });
          }
          yield* recordTaskTerminal(row, input.now, { summary: input.summary }, input.outbox);
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const touchTaskActivity: BotCollabStore["Service"]["touchTaskActivity"] = Effect.fn(
    "BotCollabStore.touchTaskActivity",
  )(function* (input) {
    const current = yield* getTask(input.taskId);
    if (!current || (current.status !== "running" && current.status !== "stuck")) {
      return { updated: false, wasStuck: false };
    }
    if (input.dispatchId !== null && current.dispatchId !== input.dispatchId) {
      return { updated: false, wasStuck: false };
    }
    // A conflict the owner has to settle stays put. A trailing worker message is not a decision.
    if (current.status === "stuck" && current.mergeState === "conflict") {
      return { updated: false, wasStuck: false };
    }
    const resumeStuck = input.allowResumeStuck && current.status === "stuck";
    const rows = yield* sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        status = CASE
          WHEN ${resumeStuck ? 1 : 0} = 1 AND status = 'stuck' AND COALESCE(merge_state, '') != 'conflict'
          THEN 'running'
          ELSE status
        END,
        last_activity_at = ${input.now},
        stuck_notified_at = CASE
          WHEN ${resumeStuck ? 1 : 0} = 1 AND status = 'stuck' AND COALESCE(merge_state, '') != 'conflict'
          THEN NULL
          ELSE stuck_notified_at
        END,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
        AND status IN ('running', 'stuck')
      RETURNING *
    `;
    if (rows[0]) {
      bumpVersion();
      return {
        updated: true,
        wasStuck: resumeStuck && rows[0].status === "running",
      };
    }
    return { updated: false, wasStuck: false };
  }, Effect.orDie);

  // Stuck with a conflict means the owner decides. A worker gone quiet while fixing one is only
  // idle, so the conflict is dropped: activity resumes it and `worker_done` merges it again.
  const markTaskStuckIfIdle: BotCollabStore["Service"]["markTaskStuckIfIdle"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'stuck',
              stuck_notified_at = ${input.now},
              worker_done_submitted_at = CASE WHEN merge_state = 'conflict' THEN NULL ELSE worker_done_submitted_at END,
              result_status = CASE WHEN merge_state = 'conflict' THEN NULL ELSE result_status END,
              merge_state = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_state END,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND dispatch_id = ${input.dispatchId}
              AND status = 'running'
              AND takeover_state IS NULL
              AND COALESCE(last_activity_at, updated_at) = ${input.expectedActivityAt}
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.stuck",
            payload: { idleMs: input.idleMs },
            createdAt: input.now,
          });
          if (input.outbox) {
            yield* insertOutboxRow(input.outbox);
          }
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const syncWorkClock: BotCollabStore["Service"]["syncWorkClock"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly run_id: string;
            readonly dispatch_id: string | null;
            readonly work_elapsed_ms: number | null;
            readonly work_counting_since: string | null;
            readonly work_alerts_sent: number | null;
          }>`
            SELECT run_id, dispatch_id, work_elapsed_ms, work_counting_since, work_alerts_sent
            FROM bot_collab_tasks
            WHERE id = ${input.taskId}
            LIMIT 1
          `;
          const row = rows[0];
          if (!row) return null;
          if (input.dispatchId !== null && row.dispatch_id !== input.dispatchId) return null;
          let elapsed = row.work_elapsed_ms ?? 0;
          const sinceMs = row.work_counting_since
            ? Date.parse(row.work_counting_since)
            : Number.NaN;
          if (input.countable && Number.isFinite(sinceMs) && input.nowMs > sinceMs) {
            elapsed += input.nowMs - sinceMs;
          }
          const nextSince = input.countable ? input.now : null;
          const alerts = row.work_alerts_sent ?? 0;
          const bucket = input.thresholdMs > 0 ? Math.floor(elapsed / input.thresholdMs) : 0;
          const alerted = input.outbox !== null && bucket > alerts;
          const nextAlerts = alerted ? bucket : alerts;
          const updated = yield* sql<{ readonly id: string }>`
            UPDATE bot_collab_tasks
            SET
              work_elapsed_ms = ${elapsed},
              work_counting_since = ${nextSince},
              work_alerts_sent = ${nextAlerts}
            WHERE id = ${input.taskId}
              AND COALESCE(work_alerts_sent, 0) = ${alerts}
              AND dispatch_id IS ${input.dispatchId}
              AND takeover_state IS NULL
              AND COALESCE(merge_state, '') != 'merging'
              AND (status IN ('running', 'stuck') OR (${input.countable ? 1 : 0} = 0 AND status IN ('queued', 'waiting_reply', 'waiting_gate')))
            RETURNING id
          `;
          if (!updated[0]) return { elapsedMs: elapsed, alerted: false };
          if (alerted && input.outbox) {
            yield* insertOutboxRow(input.outbox);
            yield* insertEventRow({
              runId: row.run_id,
              taskId: input.taskId,
              eventType: "task.work_limit",
              payload: { elapsedMs: elapsed, bucket },
              createdAt: input.now,
            });
          }
          return { elapsedMs: elapsed, alerted };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res?.alerted === true)),
        Effect.orDie,
      );

  const noteMergeStarted: BotCollabStore["Service"]["noteMergeStarted"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET merge_started_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND merge_state = 'merging'
        AND merge_started_at IS NULL
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const claimMergeLimit: BotCollabStore["Service"]["claimMergeLimit"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET merge_alerts_sent = ${input.nextAlerts}
            WHERE id = ${input.taskId}
              AND status = 'running'
              AND merge_state = 'merging'
              AND COALESCE(merge_alerts_sent, 0) = ${input.expectedAlerts}
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertOutboxRow(input.outbox);
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merge_limit",
            payload: { alerts: input.nextAlerts },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const beginTakeover: BotCollabStore["Service"]["beginTakeover"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        takeover_state = 'stopping',
        work_elapsed_ms = COALESCE(work_elapsed_ms, 0) + COALESCE(
          MAX(0, round((julianday(${input.now}) - julianday(work_counting_since)) * 86400000)), 0),
        work_counting_since = NULL,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status IN ('running', 'stuck', 'waiting_reply')
        AND worker_thread_id IS NOT NULL
        AND (merge_state IS NULL OR merge_state != 'merging')
        AND takeover_state IS NULL
      RETURNING *
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const clearTakeover: BotCollabStore["Service"]["clearTakeover"] = (taskId) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET takeover_state = NULL
      WHERE id = ${taskId}
        AND takeover_state = 'stopping'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const releaseTakeoverForRelaunch: BotCollabStore["Service"]["releaseTakeoverForRelaunch"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (
            !task ||
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), "queued"))
          )
            return null;
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'queued',
              dispatch_id = NULL,
              worker_thread_id = NULL,
              takeover_state = NULL,
              stuck_notified_at = NULL,
              queue_json = NULL,
              worker_done_submitted_at = NULL,
              result_status = NULL,
              summary = NULL,
              result = NULL,
              board_json = NULL,
              changed_files_json = '[]',
              needs_coordinator = 0,
              needs_coordinator_reason = NULL,
              error_message = NULL,
              work_counting_since = NULL,
              spec = ${input.spec},
              merge_state = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_state END,
              merge_stage = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_stage END,
              merge_expected_tip = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_expected_tip END,
              merge_verified_sha = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_verified_sha END,
              merge_note = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_note END,
              merge_retry_at = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_retry_at END,
              merge_blocked_since = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_blocked_since END,
              merge_blocked_count = CASE WHEN merge_state = 'conflict' THEN 0 ELSE merge_blocked_count END,
              merge_attempts = CASE WHEN merge_state = 'conflict' THEN 0 ELSE merge_attempts END,
              merge_started_at = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merge_started_at END,
              merge_alerts_sent = CASE WHEN merge_state = 'conflict' THEN 0 ELSE merge_alerts_sent END,
              merged_commit_sha = CASE WHEN merge_state = 'conflict' THEN NULL ELSE merged_commit_sha END,
              pre_commit_exit_code = CASE WHEN merge_state = 'conflict' THEN NULL ELSE pre_commit_exit_code END,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND takeover_state = 'stopping'
              AND status IN ('running', 'stuck', 'waiting_reply')
              AND dispatch_id = ${input.expectedDispatchId}
              AND (merge_state IS NULL OR merge_state != 'merging')
            RETURNING *
          `;
          const row = rows[0];
          if (!row) {
            const cleared = yield* sql<{ readonly id: string }>`
              UPDATE bot_collab_tasks
              SET takeover_state = NULL
              WHERE id = ${input.taskId}
                AND takeover_state = 'stopping'
              RETURNING id
            `;
            if (cleared[0]) bumpVersion();
            return null;
          }
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, '[takeover]'),
              answered_by = COALESCE(answered_by, 'coordinator'),
              answered_at = COALESCE(answered_at, ${input.now})
            WHERE task_id = ${input.taskId} AND status = 'pending'
          `;
          yield* sql`
            UPDATE bot_collab_outbox
            SET status = 'dead', last_error = 'Worker replaced by takeover.'
            WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
          `;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.takeover",
            payload: { worktreePath: row.worktree_path },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const cancelTaskAtomically: BotCollabStore["Service"]["cancelTaskAtomically"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (
            !task ||
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), "cancelled"))
          )
            return { updated: false, task };
          const clockRows = yield* sql<{
            readonly work_elapsed_ms: number | null;
            readonly work_counting_since: string | null;
          }>`
            SELECT work_elapsed_ms, work_counting_since
            FROM bot_collab_tasks
            WHERE id = ${input.taskId}
            LIMIT 1
          `;
          const settledElapsedMs = settleWorkElapsedMs(
            clockRows[0]?.work_elapsed_ms ?? null,
            clockRows[0]?.work_counting_since ?? null,
            input.now,
          );
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'cancelled',
              result_status = NULL,
              summary = 'Cancelled.',
              error_message = 'Cancelled.',
              queue_json = NULL,
              merge_state = NULL,
              merge_stage = NULL,
              merge_retry_at = NULL,
              merge_blocked_since = NULL,
              merge_blocked_count = 0,
              takeover_state = NULL,
              stuck_notified_at = NULL,
              work_elapsed_ms = ${settledElapsedMs},
              work_counting_since = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status IN ('queued', 'waiting_gate', 'running', 'waiting_reply', 'stuck')
              AND (COALESCE(merge_state, '') != 'merging' OR merge_retry_at IS NOT NULL)
            RETURNING *
          `;
          const row = rows[0];
          if (!row) {
            const existing = yield* getTask(input.taskId);
            return { updated: false, task: existing };
          }
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, '[task cancelled]'),
              answered_by = COALESCE(answered_by, 'coordinator'),
              answered_at = COALESCE(answered_at, ${input.now})
            WHERE task_id = ${input.taskId} AND status = 'pending'
          `;
          yield* sql`
            UPDATE bot_collab_outbox
            SET status = 'dead', last_error = 'Task cancelled.'
            WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
          `;
          yield* recordTaskTerminal(row, input.now, { reason: "cancelled" });
          return { updated: true, task: decodeTask(row) };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

  const amendQueuedTaskAtomically: BotCollabStore["Service"]["amendQueuedTaskAtomically"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              title = ${input.title},
              spec = ${input.spec},
              scope_json = ${input.scope.length > 0 ? encodeJson(input.scope) : null},
              depends_on_json = ${encodeJson(input.dependsOn)},
              target_json = ${input.target ? encodeJson(input.target) : null},
              target_reason = ${input.targetReason},
              runtime_mode = ${input.runtimeMode},
              interaction_mode = ${input.interactionMode},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            RETURNING *
          `;
          const row = rows[0];
          if (!row) {
            const existing = yield* getTask(input.taskId);
            return { updated: false, task: existing };
          }
          yield* sql`DELETE FROM bot_collab_task_deps WHERE task_id = ${input.taskId}`;
          for (const depTaskId of input.dependsOn) {
            yield* sql`
              INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
              VALUES (${input.taskId}, ${depTaskId}, ${input.runId})
            `;
          }
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.taskId,
            eventType: "task.amended",
            payload: input.eventPayload,
            createdAt: input.now,
          });
          return { updated: true, task: decodeTask(row) };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

  const cancelQueuedTaskAtomically: BotCollabStore["Service"]["cancelQueuedTaskAtomically"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'cancelled',
              result_status = NULL,
              summary = ${input.note},
              error_message = ${input.note},
              queue_json = NULL,
              stuck_notified_at = NULL,
              work_counting_since = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            RETURNING *
          `;
          const row = rows[0];
          if (!row) {
            const existing = yield* getTask(input.taskId);
            return { updated: false, task: existing };
          }
          for (const depUpdate of input.dependentUpdates) {
            yield* sql`
              UPDATE bot_collab_tasks
              SET depends_on_json = ${encodeJson(depUpdate.dependsOn)}, updated_at = ${input.now}
              WHERE id = ${depUpdate.taskId} AND run_id = ${input.runId}
            `;
            yield* sql`DELETE FROM bot_collab_task_deps WHERE task_id = ${depUpdate.taskId}`;
            for (const depTaskId of depUpdate.dependsOn) {
              yield* sql`
                INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
                VALUES (${depUpdate.taskId}, ${depTaskId}, ${input.runId})
              `;
            }
          }
          yield* recordTaskTerminal(row, input.now, { detail: input.eventPayload });
          return { updated: true, task: decodeTask(row) };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

  const mergeQueuedTasksAtomically: BotCollabStore["Service"]["mergeQueuedTasksAtomically"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const targetRows = yield* sql<RawTaskRow>`
            SELECT * FROM bot_collab_tasks
            WHERE id = ${input.targetTaskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            LIMIT 1
          `;
          const sourceRows = yield* sql<RawTaskRow>`
            SELECT * FROM bot_collab_tasks
            WHERE id = ${input.sourceTaskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            LIMIT 1
          `;
          if (!targetRows[0] || !sourceRows[0]) {
            const targetTask = yield* getTask(input.targetTaskId);
            const sourceTask = yield* getTask(input.sourceTaskId);
            return { updated: false, targetTask, sourceTask };
          }
          const updatedTargets = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              title = ${input.title},
              spec = ${input.spec},
              scope_json = ${input.scope.length > 0 ? encodeJson(input.scope) : null},
              depends_on_json = ${encodeJson(input.dependsOn)},
              updated_at = ${input.now}
            WHERE id = ${input.targetTaskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            RETURNING *
          `;
          const updatedSources = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'cancelled',
              result_status = NULL,
              summary = ${input.sourceSummary},
              error_message = ${input.sourceSummary},
              queue_json = NULL,
              stuck_notified_at = NULL,
              work_counting_since = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.sourceTaskId}
              AND run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
            RETURNING *
          `;
          yield* sql`DELETE FROM bot_collab_task_deps WHERE task_id = ${input.targetTaskId}`;
          for (const depTaskId of input.dependsOn) {
            yield* sql`
              INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
              VALUES (${input.targetTaskId}, ${depTaskId}, ${input.runId})
            `;
          }
          for (const depUpdate of input.dependentUpdates) {
            yield* sql`
              UPDATE bot_collab_tasks
              SET depends_on_json = ${encodeJson(depUpdate.dependsOn)}, updated_at = ${input.now}
              WHERE id = ${depUpdate.taskId} AND run_id = ${input.runId}
            `;
            yield* sql`DELETE FROM bot_collab_task_deps WHERE task_id = ${depUpdate.taskId}`;
            for (const depTaskId of depUpdate.dependsOn) {
              yield* sql`
                INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
                VALUES (${depUpdate.taskId}, ${depTaskId}, ${input.runId})
              `;
            }
          }
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.targetTaskId,
            eventType: "task.merged",
            payload: input.eventPayload,
            createdAt: input.now,
          });
          if (updatedSources[0]) {
            yield* recordTaskTerminal(updatedSources[0], input.now, {
              reason: "merged",
              mergedIntoTaskId: input.targetTaskId,
            });
          }
          return {
            updated: true,
            targetTask: updatedTargets[0] ? decodeTask(updatedTargets[0]) : null,
            sourceTask: updatedSources[0] ? decodeTask(updatedSources[0]) : null,
          };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

  const reorderQueuedTasksAtomically: BotCollabStore["Service"]["reorderQueuedTasksAtomically"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const eligibleRows = yield* sql<{ readonly id: string }>`
            SELECT id FROM bot_collab_tasks
            WHERE run_id = ${input.runId}
              AND status = 'queued'
              AND dispatch_id IS NULL
              AND worker_thread_id IS NULL
              AND worktree_path IS NULL
          `;
          const eligibleSet = new Set(eligibleRows.map((row) => row.id));
          if (input.orderedTaskIds.some((taskId) => !eligibleSet.has(taskId))) {
            return { updated: false, tasks: [] };
          }
          const updated: Array<BotTaskRecord> = [];
          for (const [index, taskId] of input.orderedTaskIds.entries()) {
            const sortOrder = (index + 1) * 10;
            const rows = yield* sql<RawTaskRow>`
              UPDATE bot_collab_tasks
              SET sort_order = ${sortOrder}, updated_at = ${input.now}
              WHERE id = ${taskId}
                AND run_id = ${input.runId}
                AND status = 'queued'
                AND dispatch_id IS NULL
                AND worker_thread_id IS NULL
                AND worktree_path IS NULL
              RETURNING *
            `;
            if (rows[0]) updated.push(decodeTask(rows[0]));
          }
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.orderedTaskIds[0] ?? null,
            eventType: "task.reordered",
            payload: input.eventPayload,
            createdAt: input.now,
          });
          return { updated: true, tasks: updated };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

  const decodeReclaimState = (raw: string | null): BotReclaimState => ({
    ...EMPTY_RECLAIM_STATE,
    ...parseJson<Partial<BotReclaimState>>(raw, {}),
  });

  const getReclaimState: BotCollabStore["Service"]["getReclaimState"] = (taskId) =>
    sql<{ readonly reclaim_state_json: string | null }>`
      SELECT reclaim_state_json FROM bot_collab_tasks WHERE id = ${taskId}
    `.pipe(
      Effect.map((rows) => decodeReclaimState(rows[0]?.reclaim_state_json ?? null)),
      Effect.orDie,
    );

  const updateReclaimState: BotCollabStore["Service"]["updateReclaimState"] = (taskId, update) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly reclaim_state_json: string | null }>`
            SELECT reclaim_state_json FROM bot_collab_tasks WHERE id = ${taskId}
          `;
          const next = update(decodeReclaimState(rows[0]?.reclaim_state_json ?? null));
          yield* sql`
            UPDATE bot_collab_tasks SET reclaim_state_json = ${encodeJson(next)}
            WHERE id = ${taskId}
          `;
          return next;
        }),
      )
      .pipe(Effect.orDie);

  const markTaskWorktreeCleaned: BotCollabStore["Service"]["markTaskWorktreeCleaned"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              worktree_cleaned_at = COALESCE(worktree_cleaned_at, ${input.now}),
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status IN ('completed', 'failed', 'cancelled')
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.taskId,
            eventType: "task.worktree_cleaned",
            payload: { removedPaths: input.removedPaths },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const idleWorker = (input: {
    taskId: string;
    workerThreadId: string;
    latestRunId: string | null;
  }) => sql`
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${input.workerThreadId}
        AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting'))
    AND (SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = ${input.workerThreadId} ORDER BY ordinal DESC LIMIT 1)
      IS ${input.latestRunId}
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${input.workerThreadId} AND status = 'pending')
    AND NOT EXISTS (SELECT 1 FROM bot_collab_outbox
      WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
        AND target_thread_id = ${input.workerThreadId})
    AND NOT EXISTS (SELECT 1 FROM bot_collab_questions
      WHERE task_id = ${input.taskId} AND status = 'pending')
  `;

  const saveWorkerReport: BotCollabStore["Service"]["saveWorkerReport"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET summary = ${input.summary}, result = ${input.result},
          board_json = ${input.board ? encodeJson(input.board) : null},
          changed_files_json = ${encodeJson(input.changedFiles)},
          needs_coordinator = ${input.needsCoordinator ? 1 : 0},
          needs_coordinator_reason = ${input.needsCoordinatorReason}, updated_at = ${input.now}
      WHERE id = ${input.taskId} AND dispatch_id = ${input.dispatchId}
        AND worker_thread_id = ${input.workerThreadId} AND takeover_state IS NULL
        AND status IN ('running', 'stuck', 'waiting_reply')
        AND COALESCE(merge_state, '') != 'merging'
      RETURNING *
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const beginWorkerLanding: BotCollabStore["Service"]["beginWorkerLanding"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (
            task?.dispatchId !== input.dispatchId ||
            task.workerThreadId !== input.workerThreadId ||
            task.takeoverState === "stopping" ||
            (task.status !== "running" && task.status !== "stuck")
          )
            return false;
          if (
            task.mergeState !== "merging" &&
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), "landing"))
          )
            return false;
          const rows = yield* sql<{ readonly id: string }>`
        UPDATE bot_collab_tasks SET merge_state = 'merging', merge_stage = 'landing',
          merge_started_at = COALESCE(merge_started_at, ${input.now}), merge_retry_at = NULL,
          work_elapsed_ms = ${settleWorkElapsedMs(task.workElapsedMs ?? null, task.workCountingSince ?? null, input.now)},
          work_counting_since = NULL, updated_at = ${input.now}
        WHERE id = ${input.taskId} AND (worker_done_submitted_at IS NULL OR merge_state = 'merging')
          ${idleWorker(input)}
        RETURNING id
      `;
          if (!rows[0]) return false;
          if (task.mergeState !== "merging") {
            yield* insertEventRow({
              runId: task.runId,
              taskId: task.id,
              eventType: "task.landing",
              payload: { dispatchId: input.dispatchId },
              createdAt: input.now,
            });
          }
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const verifyWorkerLanding: BotCollabStore["Service"]["verifyWorkerLanding"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET merge_verified_sha = ${input.commitSha}, merge_expected_tip = ${input.baseSha}, pre_commit_exit_code = 0
      WHERE id = ${input.taskId} AND dispatch_id = ${input.dispatchId}
        AND worker_thread_id = ${input.workerThreadId} AND takeover_state IS NULL AND merge_state = 'merging'
        AND status IN ('running', 'stuck') ${idleWorker(input)}
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const parkWorkerLanding: BotCollabStore["Service"]["parkWorkerLanding"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks SET merge_retry_at = ${input.retryAt},
        merge_blocked_since = COALESCE(merge_blocked_since, ${input.now}),
        merge_blocked_count = COALESCE(merge_blocked_count, 0) + 1,
        merge_note = ${input.note}, updated_at = ${input.now}
      WHERE id = ${input.taskId} AND dispatch_id = ${input.dispatchId} AND merge_state = 'merging'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const returnWorkerLanding: BotCollabStore["Service"]["returnWorkerLanding"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
        UPDATE bot_collab_tasks
        SET status = 'running', merge_state = NULL, merge_stage = NULL,
          merge_attempts = 1, merge_note = ${input.note}, merge_started_at = NULL,
          merge_alerts_sent = 0, stuck_notified_at = NULL, last_activity_at = ${input.now},
          updated_at = ${input.now}
        WHERE id = ${input.taskId} AND dispatch_id = ${input.dispatchId}
          AND worker_thread_id = ${input.workerThreadId} AND takeover_state IS NULL
          AND status IN ('running', 'stuck') AND merge_state = 'merging'
          AND merge_attempts = 0
          ${idleWorker(input)}
        RETURNING *
      `;
          const row = rows[0];
          if (!row) return false;
          yield* insertOutboxRow(input.outbox);
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merge_returned",
            payload: { dispatchId: input.dispatchId },
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const settleWorkerTask: BotCollabStore["Service"]["settleWorkerTask"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.taskId);
          if (!task || (task.status !== "running" && task.status !== "stuck")) return false;
          if (
            !(yield* allowTaskTransition(task.id, botTaskLifecycleState(task), input.resultStatus))
          )
            return false;
          const clockRows = yield* sql<{
            readonly work_elapsed_ms: number | null;
            readonly work_counting_since: string | null;
          }>`
            SELECT work_elapsed_ms, work_counting_since
            FROM bot_collab_tasks
            WHERE id = ${input.taskId}
            LIMIT 1
          `;
          const settledElapsedMs = settleWorkElapsedMs(
            clockRows[0]?.work_elapsed_ms ?? null,
            clockRows[0]?.work_counting_since ?? null,
            input.now,
          );
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = ${input.resultStatus},
              result_status = ${input.resultStatus},
              summary = ${input.summary},
              result = ${input.result},
              board_json = ${input.board ? encodeJson(input.board) : null},
              changed_files_json = ${encodeJson(input.changedFiles)},
              worker_done_submitted_at = ${input.now},
              queue_json = NULL,
              merged_commit_sha = ${input.settlement.commitSha},
              merge_note = ${input.settlement.mergeNote},
              pre_commit_exit_code = ${input.settlement.preCommitExitCode},
              error_message = ${input.resultStatus === "failed" ? input.summary : null},
              last_activity_at = ${input.now},
              stuck_notified_at = NULL,
              work_elapsed_ms = ${settledElapsedMs},
              work_counting_since = NULL,
              merge_started_at = NULL,
              merge_alerts_sent = 0,
              merge_state = NULL,
              merge_stage = NULL,
              merge_expected_tip = NULL,
              merge_verified_sha = NULL,
              merge_blocked_since = NULL,
              merge_retry_at = NULL,
              merge_blocked_count = 0,
              needs_coordinator = ${input.needsCoordinator === true ? 1 : 0},
              needs_coordinator_reason = ${input.needsCoordinator === true ? (input.needsCoordinatorReason ?? null) : null},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND worker_thread_id = ${input.workerThreadId}
              AND dispatch_id = ${input.dispatchId}
              AND status IN ('running', 'stuck')
              AND takeover_state IS NULL
              AND (worker_done_submitted_at IS NULL OR merge_state = 'merging')
              ${idleWorker({ ...input, latestRunId: input.settlement.latestRunId })}
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return false;
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, ${SETTLED_BEFORE_REPLY_ANSWER}),
              answered_by = COALESCE(answered_by, 'coordinator'),
              answered_at = COALESCE(answered_at, ${input.now})
            WHERE task_id = ${input.taskId} AND status = 'pending'
          `;
          yield* sql`
            UPDATE bot_collab_outbox
            SET status = 'dead', last_error = 'Worker already finished.'
            WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
          `;
          yield* recordTaskTerminal(
            row,
            input.now,
            {
              summary: input.summary,
              changedFiles: input.changedFiles,
              commitSha: input.settlement.commitSha,
            },
            input.settlement.outbox,
          );
          if (input.settlement.enqueuePostMerge && input.settlement.commitSha !== null) {
            yield* enqueuePostMergePending(sql, {
              ...input.settlement.enqueuePostMerge,
              runId: row.run_id,
              taskId: row.id,
              sha: input.settlement.commitSha,
              now: input.now,
            });
          }
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const setTaskQueue: BotCollabStore["Service"]["setTaskQueue"] = (input) => {
    const queueJson = input.queue ? encodeJson(input.queue) : null;
    return sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET queue_json = ${queueJson}, updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND COALESCE(queue_json, '') != COALESCE(${queueJson}, '')
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );
  };

  return {
    attachWorkerThread,
    updateTaskWorkspace,
    markTaskWaitingGate,
    failTaskFromNonTerminal,
    touchTaskActivity,
    markTaskStuckIfIdle,
    syncWorkClock,
    noteMergeStarted,
    claimMergeLimit,
    beginTakeover,
    clearTakeover,
    releaseTakeoverForRelaunch,
    cancelTaskAtomically,
    amendQueuedTaskAtomically,
    cancelQueuedTaskAtomically,
    mergeQueuedTasksAtomically,
    reorderQueuedTasksAtomically,
    getReclaimState,
    updateReclaimState,
    markTaskWorktreeCleaned,
    saveWorkerReport,
    beginWorkerLanding,
    verifyWorkerLanding,
    parkWorkerLanding,
    returnWorkerLanding,
    settleWorkerTask,
    setTaskQueue,
  };
};
