import * as Effect from "effect/Effect";
import { allowTaskTransition } from "../orchestration-v2/taskLifecycle.ts";
import { workIsWithWorker, type BotTaskRecord } from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  type RawTaskRow,
  type RawQuestionRow,
  type RawGateRow,
  botTaskLifecycleState,
  type RawOutboxRow,
  type RawCountRow,
  encodeJson,
  decodeTask,
  decodeQuestion,
  decodeGate,
  decodeOutbox,
} from "./BotCollabStoreShared.ts";

export const makeQuestionsGatesOps = (
  ctx: StoreCtx,
  deps: { readonly getTask: BotCollabStore["Service"]["getTask"] },
) => {
  const { sql, bumpSnapshotIf, insertEventRow, insertOutboxRow } = ctx;
  const { getTask } = deps;

  const getQuestion: BotCollabStore["Service"]["getQuestion"] = (questionId) =>
    sql<RawQuestionRow>`SELECT * FROM bot_collab_questions WHERE id = ${questionId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeQuestion(rows[0]) : null)),
      Effect.orDie,
    );

  const listQuestionsByDispatch: BotCollabStore["Service"]["listQuestionsByDispatch"] = (input) =>
    sql<RawQuestionRow>`
      SELECT * FROM bot_collab_questions
      WHERE task_id = ${input.taskId} AND dispatch_id = ${input.dispatchId}
      ORDER BY created_at DESC, id DESC
    `.pipe(
      Effect.map((rows) => rows.map(decodeQuestion)),
      Effect.orDie,
    );

  const hasPendingWorkerReply: BotCollabStore["Service"]["hasPendingWorkerReply"] = (input) =>
    sql<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt FROM bot_collab_outbox
      WHERE task_id = ${input.taskId}
        AND kind = 'worker_reply'
        AND status = 'pending'
        AND (dedupe_key LIKE ${`reply-batch:${input.taskId}:${input.dispatchId}:%`}
          OR dedupe_key = ${`merge-return:${input.taskId}:${input.dispatchId}`})
    `.pipe(
      Effect.map((rows) => (rows[0]?.cnt ?? 0) > 0),
      Effect.orDie,
    );

  const hasPendingCoordinatorWake: BotCollabStore["Service"]["hasPendingCoordinatorWake"] = (
    targetThreadId,
  ) =>
    sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM bot_collab_outbox
      WHERE kind = 'coordinator_wake'
        AND status = 'pending'
        AND target_thread_id = ${targetThreadId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const hasPendingQuestionsForCoordinator: BotCollabStore["Service"]["hasPendingQuestionsForCoordinator"] =
    (coordinatorThreadId) =>
      sql<{ readonly hit: number }>`
        SELECT 1 AS hit
        FROM bot_collab_questions q
        JOIN bot_collab_runs r ON r.id = q.run_id
        WHERE r.coordinator_thread_id = ${coordinatorThreadId}
          AND q.status = 'pending'
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      );

  const listPendingQuestionsForCoordinator: BotCollabStore["Service"]["listPendingQuestionsForCoordinator"] =
    (coordinatorThreadId) =>
      sql<{
        readonly id: string;
        readonly task_id: string;
        readonly question: string;
        readonly created_at: string;
      }>`
        SELECT q.id, q.task_id, q.question, q.created_at
        FROM bot_collab_questions q
        JOIN bot_collab_runs r ON r.id = q.run_id
        WHERE r.coordinator_thread_id = ${coordinatorThreadId}
          AND q.status = 'pending'
        ORDER BY q.created_at ASC
        LIMIT 20
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            id: row.id,
            taskId: row.task_id,
            question: row.question,
            createdAt: row.created_at,
          })),
        ),
        Effect.orDie,
      );

  const hasPendingGatesForCoordinator: BotCollabStore["Service"]["hasPendingGatesForCoordinator"] =
    (coordinatorThreadId) =>
      sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM bot_collab_gates g
      JOIN bot_collab_runs r ON r.id = g.run_id
      WHERE r.coordinator_thread_id = ${coordinatorThreadId}
        AND g.status = 'pending'
      LIMIT 1
    `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      );

  const getOutboxByDedupeKey: BotCollabStore["Service"]["getOutboxByDedupeKey"] = (dedupeKey) =>
    sql<RawOutboxRow>`
      SELECT o.*
      FROM bot_collab_outbox o
      JOIN bot_collab_outbox_keys k ON k.outbox_id = o.id
      WHERE k.dedupe_key = ${dedupeKey}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeOutbox(rows[0]) : null)),
      Effect.orDie,
    );

  const askQuestionAtomically: BotCollabStore["Service"]["askQuestionAtomically"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = yield* getTask(input.question.taskId);
          if (
            !task ||
            (task.status !== "waiting_reply" &&
              !(yield* allowTaskTransition(
                task.id,
                botTaskLifecycleState(task),
                "waiting_question",
              )))
          ) {
            return { ok: false, task: null, question: input.question };
          }
          const taskRows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'waiting_reply',
              last_activity_at = ${input.now},
              stuck_notified_at = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.question.taskId}
              AND worker_thread_id = ${input.question.workerThreadId}
              AND dispatch_id = ${input.question.dispatchId}
              AND status IN ('running', 'stuck', 'waiting_reply')
              AND takeover_state IS NULL
              AND COALESCE(merge_state, '') != 'merging'
              AND (worker_done_submitted_at IS NULL OR merge_state = 'conflict')
            RETURNING *
          `;
          const taskRow = taskRows[0];
          if (!taskRow) {
            return { ok: false, task: null, question: input.question };
          }
          yield* sql`
            INSERT INTO bot_collab_questions (
              id, run_id, task_id, dispatch_id, worker_thread_id, origin_run_id,
              question, options_json, status, answer, answered_by,
              created_at, answered_at, delivered_at
            ) VALUES (
              ${input.question.id}, ${input.question.runId}, ${input.question.taskId},
              ${input.question.dispatchId}, ${input.question.workerThreadId},
              ${input.question.originRunId}, ${input.question.question},
              ${encodeJson(input.question.options)}, ${input.question.status},
              ${input.question.answer}, ${input.question.answeredBy},
              ${input.question.createdAt}, ${input.question.answeredAt},
              ${input.question.deliveredAt}
            )
          `;
          yield* insertEventRow({
            runId: input.question.runId,
            taskId: input.question.taskId,
            eventType: "task.ask",
            payload: { questionId: input.question.id, question: input.question.question },
            createdAt: input.now,
          });
          yield* insertOutboxRow(input.outbox);
          return { ok: true, task: decodeTask(taskRow), question: input.question };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.ok)),
        Effect.orDie,
      );

  const answerQuestionAtomically: BotCollabStore["Service"]["answerQuestionAtomically"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const answeredRows = yield* sql<RawQuestionRow>`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = ${input.answer},
              answered_by = ${input.answeredBy},
              answered_at = ${input.now}
            WHERE id = ${input.questionId} AND status = 'pending'
            RETURNING *
          `;
          const qRow = answeredRows[0];
          if (!qRow) {
            return {
              answered: false,
              resumed: false,
              remainingPending: 0,
              question: null,
              task: null,
            };
          }
          const remainingRows = yield* sql<RawCountRow>`
            SELECT COUNT(*) AS cnt
            FROM bot_collab_questions
            WHERE task_id = ${qRow.task_id}
              AND dispatch_id = ${qRow.dispatch_id}
              AND status = 'pending'
          `;
          const remainingPending = remainingRows[0]?.cnt ?? 0;

          let resumed = false;
          let updatedTask: BotTaskRecord | null = yield* getTask(qRow.task_id);
          if (
            remainingPending === 0 &&
            updatedTask?.status === "waiting_reply" &&
            workIsWithWorker(updatedTask) &&
            (yield* allowTaskTransition(
              updatedTask.id,
              botTaskLifecycleState(updatedTask),
              "running",
            ))
          ) {
            const batchRows = yield* sql<RawQuestionRow>`
              SELECT * FROM bot_collab_questions
              WHERE task_id = ${qRow.task_id}
                AND dispatch_id = ${qRow.dispatch_id}
                AND status = 'answered'
                AND delivered_at IS NULL
              ORDER BY created_at ASC, rowid ASC
            `;
            const batchQuestions = batchRows.map(decodeQuestion);
            const resumedRows = yield* sql<RawTaskRow>`
              UPDATE bot_collab_tasks
              SET
                status = 'running',
                last_activity_at = ${input.now},
                stuck_notified_at = NULL,
                updated_at = ${input.now}
              WHERE id = ${qRow.task_id}
                AND dispatch_id = ${qRow.dispatch_id}
                AND status = 'waiting_reply'
                AND (worker_done_submitted_at IS NULL OR merge_state = 'conflict')
              RETURNING *
            `;
            if (resumedRows[0]) {
              updatedTask = decodeTask(resumedRows[0]);
              resumed = true;
              if (batchQuestions.length > 0) {
                yield* sql`
                  UPDATE bot_collab_questions
                  SET delivered_at = ${input.now}
                  WHERE task_id = ${qRow.task_id}
                    AND dispatch_id = ${qRow.dispatch_id}
                    AND status = 'answered'
                    AND delivered_at IS NULL
                `;
                yield* insertOutboxRow(input.makeReplyOutbox(batchQuestions, updatedTask));
              }
            }
          }

          yield* insertEventRow({
            runId: qRow.run_id,
            taskId: qRow.task_id,
            eventType: "task.reply",
            payload: {
              questionId: qRow.id,
              answeredBy: input.answeredBy,
              remainingPending,
              resumed,
            },
            createdAt: input.now,
          });
          const refreshedQuestion = (yield* getQuestion(qRow.id)) ?? decodeQuestion(qRow);
          return {
            answered: true,
            resumed,
            remainingPending,
            question: refreshedQuestion,
            task: updatedTask,
          };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.answered)),
        Effect.orDie,
      );

  const getGate: BotCollabStore["Service"]["getGate"] = (gateId) =>
    sql<RawGateRow>`SELECT * FROM bot_collab_gates WHERE id = ${gateId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeGate(rows[0]) : null)),
      Effect.orDie,
    );

  const listGatesByRun: BotCollabStore["Service"]["listGatesByRun"] = (runId) =>
    sql<RawGateRow>`
      SELECT * FROM bot_collab_gates
      WHERE run_id = ${runId}
      ORDER BY created_at DESC
    `.pipe(
      Effect.map((rows) => rows.map(decodeGate)),
      Effect.orDie,
    );

  const createGateAndBlockTasks: BotCollabStore["Service"]["createGateAndBlockTasks"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const gate = input.gate;
          if (gate.blockedTaskIds.length > 0) {
            const [eligible] = yield* sql<RawCountRow>`
              SELECT count(*) AS cnt FROM bot_collab_tasks
              WHERE run_id = ${gate.runId} AND id IN ${sql.in(gate.blockedTaskIds)}
                AND status = 'queued'
            `;
            if (eligible?.cnt !== gate.blockedTaskIds.length) return false;
            yield* sql`
              UPDATE bot_collab_tasks
              SET gate_id = ${gate.id}, status = 'waiting_gate', updated_at = ${input.now}
              WHERE run_id = ${gate.runId} AND id IN ${sql.in(gate.blockedTaskIds)}
            `;
          }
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
            eventType: "gate.created",
            payload: { gateId: gate.id, title: gate.title, blockedTaskIds: gate.blockedTaskIds },
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const resolveGateAndUpdateTasks: BotCollabStore["Service"]["resolveGateAndUpdateTasks"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const gateRows = yield* sql<RawGateRow>`
            UPDATE bot_collab_gates
            SET
              status = ${input.decision},
              resolution_note = ${input.resolutionNote},
              resolved_by = ${input.resolvedBy},
              resolved_at = ${input.now}
            WHERE id = ${input.gateId}
              AND run_id = ${input.runId}
              AND status = 'pending'
            RETURNING *
          `;
          const gateRow = gateRows[0];
          if (!gateRow) return null;
          if (input.decision === "approved") {
            yield* sql`
              UPDATE bot_collab_tasks
              SET status = 'queued', updated_at = ${input.now}
              WHERE gate_id = ${input.gateId}
                AND run_id = ${input.runId}
                AND status = 'waiting_gate'
            `;
          } else {
            const summary = `Gate "${gateRow.title}" was rejected.`;
            const errMsg = input.resolutionNote ?? `Gate ${gateRow.id} rejected.`;
            yield* sql`
              UPDATE bot_collab_tasks
              SET
                status = 'failed',
                result_status = 'failed',
                summary = ${summary},
                error_message = ${errMsg},
                updated_at = ${input.now}
              WHERE gate_id = ${input.gateId}
                AND run_id = ${input.runId}
                AND status IN ('queued', 'waiting_gate')
            `;
          }
          yield* insertEventRow({
            runId: gateRow.run_id,
            eventType: input.decision === "approved" ? "gate.approved" : "gate.rejected",
            payload: {
              gateId: gateRow.id,
              note: input.resolutionNote,
              resolvedBy: input.resolvedBy,
            },
            createdAt: input.now,
          });
          if (input.outbox) {
            yield* insertOutboxRow(input.outbox);
          }
          return decodeGate(gateRow);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  return {
    getQuestion,
    listQuestionsByDispatch,
    hasPendingWorkerReply,
    hasPendingCoordinatorWake,
    hasPendingQuestionsForCoordinator,
    listPendingQuestionsForCoordinator,
    hasPendingGatesForCoordinator,
    getOutboxByDedupeKey,
    askQuestionAtomically,
    answerQuestionAtomically,
    getGate,
    listGatesByRun,
    createGateAndBlockTasks,
    resolveGateAndUpdateTasks,
  };
};
