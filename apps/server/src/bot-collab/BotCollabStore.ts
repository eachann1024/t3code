import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type {
  BotCollabEventRecord,
  BotCollabSnapshot,
  BotGateRecord,
  BotGateStatus,
  BotQuestionRecord,
  BotRunRecord,
  BotRunStatus,
  BotTaskRecord,
  BotTaskStatus,
  BotTaskTarget,
} from "./types.ts";

interface RawRunRow {
  readonly id: string;
  readonly project_id: string;
  readonly coordinator_thread_id: string;
  readonly objective: string;
  readonly status: BotRunStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawTaskRow {
  readonly id: string;
  readonly run_id: string;
  readonly title: string;
  readonly spec: string;
  readonly depends_on_json: string;
  readonly gate_id: string | null;
  readonly target_json: string | null;
  readonly status: BotTaskStatus;
  readonly dispatch_id: string | null;
  readonly worker_thread_id: string | null;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly result_status: "completed" | "failed" | null;
  readonly summary: string | null;
  readonly result: string | null;
  readonly changed_files_json: string;
  readonly worker_done_submitted_at: string | null;
  readonly error_message: string | null;
  readonly last_activity_at: string | null;
  readonly stuck_notified_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawQuestionRow {
  readonly id: string;
  readonly run_id: string;
  readonly task_id: string;
  readonly dispatch_id: string;
  readonly worker_thread_id: string;
  readonly question: string;
  readonly options_json: string;
  readonly status: "pending" | "answered";
  readonly answer: string | null;
  readonly answered_by: "coordinator" | "user" | null;
  readonly created_at: string;
  readonly answered_at: string | null;
}

interface RawGateRow {
  readonly id: string;
  readonly run_id: string;
  readonly title: string;
  readonly question: string;
  readonly blocked_task_ids_json: string;
  readonly status: BotGateStatus;
  readonly resolution_note: string | null;
  readonly resolved_by: "user" | "coordinator" | null;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

interface RawEventRow {
  readonly seq: number;
  readonly run_id: string;
  readonly task_id: string | null;
  readonly event_type: string;
  readonly payload_json: string;
  readonly created_at: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function decodeRun(row: RawRunRow): BotRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    coordinatorThreadId: row.coordinator_thread_id,
    objective: row.objective,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeTask(row: RawTaskRow): BotTaskRecord {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    spec: row.spec,
    dependsOn: parseJson<string[]>(row.depends_on_json, []),
    gateId: row.gate_id,
    target: parseJson<BotTaskTarget | null>(row.target_json, null),
    status: row.status,
    dispatchId: row.dispatch_id,
    workerThreadId: row.worker_thread_id,
    providerInstanceId: row.provider_instance_id,
    model: row.model,
    worktreePath: row.worktree_path,
    branch: row.branch,
    resultStatus: row.result_status,
    summary: row.summary,
    result: row.result,
    changedFiles: parseJson<string[]>(row.changed_files_json, []),
    workerDoneSubmittedAt: row.worker_done_submitted_at,
    errorMessage: row.error_message,
    lastActivityAt: row.last_activity_at,
    stuckNotifiedAt: row.stuck_notified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeQuestion(row: RawQuestionRow): BotQuestionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    dispatchId: row.dispatch_id,
    workerThreadId: row.worker_thread_id,
    question: row.question,
    options: parseJson<string[]>(row.options_json, []),
    status: row.status,
    answer: row.answer,
    answeredBy: row.answered_by,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

function decodeGate(row: RawGateRow): BotGateRecord {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    question: row.question,
    blockedTaskIds: parseJson<string[]>(row.blocked_task_ids_json, []),
    status: row.status,
    resolutionNote: row.resolution_note,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function decodeEvent(row: RawEventRow): BotCollabEventRecord {
  return {
    seq: row.seq,
    runId: row.run_id,
    taskId: row.task_id,
    eventType: row.event_type,
    payload: parseJson<unknown>(row.payload_json, null),
    createdAt: row.created_at,
  };
}

export class BotCollabStore extends Context.Service<
  BotCollabStore,
  {
    readonly ensureSchema: Effect.Effect<void>;
    readonly getSnapshot: (runId?: string) => Effect.Effect<BotCollabSnapshot>;
    readonly getRun: (runId: string) => Effect.Effect<BotRunRecord | null>;
    readonly getActiveRunByCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<BotRunRecord | null>;
    readonly createRun: (run: BotRunRecord) => Effect.Effect<void>;
    readonly updateRunStatus: (
      runId: string,
      status: BotRunStatus,
      updatedAt: string,
    ) => Effect.Effect<void>;
    readonly getTask: (taskId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly getTaskByWorkerThread: (threadId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly listTasksByRun: (runId: string) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listActiveTasks: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly createTask: (task: BotTaskRecord) => Effect.Effect<void>;
    readonly updateTask: (
      taskId: string,
      patch: {
        readonly status?: BotTaskStatus;
        readonly gateId?: string | null;
        readonly dispatchId?: string | null;
        readonly workerThreadId?: string | null;
        readonly providerInstanceId?: string | null;
        readonly model?: string | null;
        readonly worktreePath?: string | null;
        readonly branch?: string | null;
        readonly resultStatus?: "completed" | "failed" | null;
        readonly summary?: string | null;
        readonly result?: string | null;
        readonly changedFiles?: ReadonlyArray<string>;
        readonly workerDoneSubmittedAt?: string | null;
        readonly errorMessage?: string | null;
        readonly lastActivityAt?: string | null;
        readonly stuckNotifiedAt?: string | null;
        readonly updatedAt: string;
      },
    ) => Effect.Effect<void>;
    readonly submitWorkerDoneOnce: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
      readonly resultStatus: "completed" | "failed";
      readonly summary: string;
      readonly result: string | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly getQuestion: (questionId: string) => Effect.Effect<BotQuestionRecord | null>;
    readonly createQuestion: (question: BotQuestionRecord) => Effect.Effect<void>;
    readonly answerQuestion: (input: {
      readonly questionId: string;
      readonly answer: string;
      readonly answeredBy: "coordinator" | "user";
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly closePendingQuestionsForTask: (taskId: string, now: string) => Effect.Effect<void>;
    readonly getGate: (gateId: string) => Effect.Effect<BotGateRecord | null>;
    readonly listGatesByRun: (runId: string) => Effect.Effect<ReadonlyArray<BotGateRecord>>;
    readonly createGate: (gate: BotGateRecord) => Effect.Effect<void>;
    readonly resolveGate: (input: {
      readonly gateId: string;
      readonly status: "approved" | "rejected";
      readonly resolutionNote: string | null;
      readonly resolvedBy: "user" | "coordinator";
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly appendEvent: (input: {
      readonly runId: string;
      readonly taskId?: string | null;
      readonly eventType: string;
      readonly payload: unknown;
      readonly createdAt: string;
    }) => Effect.Effect<void>;
  }
>()("t3/bot-collab/BotCollabStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const ensureSchema = Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        coordinator_thread_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_runs_coord
      ON bot_collab_runs (coordinator_thread_id, updated_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        spec TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        gate_id TEXT,
        target_json TEXT,
        status TEXT NOT NULL,
        dispatch_id TEXT,
        worker_thread_id TEXT,
        provider_instance_id TEXT,
        model TEXT,
        worktree_path TEXT,
        branch TEXT,
        result_status TEXT,
        summary TEXT,
        result TEXT,
        changed_files_json TEXT NOT NULL,
        worker_done_submitted_at TEXT,
        error_message TEXT,
        last_activity_at TEXT,
        stuck_notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_run
      ON bot_collab_tasks (run_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_worker
      ON bot_collab_tasks (worker_thread_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_questions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        worker_thread_id TEXT NOT NULL,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        answered_by TEXT,
        created_at TEXT NOT NULL,
        answered_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_questions_run
      ON bot_collab_questions (run_id, created_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_gates (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        blocked_task_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        resolution_note TEXT,
        resolved_by TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_gates_run
      ON bot_collab_gates (run_id, created_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        task_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_events_run
      ON bot_collab_events (run_id, seq DESC)
    `;
  }).pipe(Effect.orDie);

  yield* ensureSchema;

  const getRun: BotCollabStore["Service"]["getRun"] = (runId) =>
    sql<RawRunRow>`SELECT * FROM bot_collab_runs WHERE id = ${runId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeRun(rows[0]) : null)),
      Effect.orDie,
    );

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

  const createRun: BotCollabStore["Service"]["createRun"] = (run) =>
    sql`
      INSERT INTO bot_collab_runs (
        id, project_id, coordinator_thread_id, objective, status, created_at, updated_at
      ) VALUES (
        ${run.id}, ${run.projectId}, ${run.coordinatorThreadId}, ${run.objective},
        ${run.status}, ${run.createdAt}, ${run.updatedAt}
      )
    `.pipe(Effect.asVoid, Effect.orDie);

  const updateRunStatus: BotCollabStore["Service"]["updateRunStatus"] = (
    runId,
    status,
    updatedAt,
  ) =>
    sql`
      UPDATE bot_collab_runs
      SET status = ${status}, updated_at = ${updatedAt}
      WHERE id = ${runId}
    `.pipe(Effect.asVoid, Effect.orDie);

  const getTask: BotCollabStore["Service"]["getTask"] = (taskId) =>
    sql<RawTaskRow>`SELECT * FROM bot_collab_tasks WHERE id = ${taskId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeTask(rows[0]) : null)),
      Effect.orDie,
    );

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

  const listTasksByRun: BotCollabStore["Service"]["listTasksByRun"] = (runId) =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE run_id = ${runId}
      ORDER BY created_at ASC, id ASC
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

  const createTask: BotCollabStore["Service"]["createTask"] = (task) =>
    sql`
      INSERT INTO bot_collab_tasks (
        id, run_id, title, spec, depends_on_json, gate_id, target_json,
        status, dispatch_id, worker_thread_id, provider_instance_id, model,
        worktree_path, branch, result_status, summary, result, changed_files_json,
        worker_done_submitted_at, error_message, last_activity_at, stuck_notified_at,
        created_at, updated_at
      ) VALUES (
        ${task.id}, ${task.runId}, ${task.title}, ${task.spec},
        ${JSON.stringify(task.dependsOn)}, ${task.gateId},
        ${task.target ? JSON.stringify(task.target) : null},
        ${task.status}, ${task.dispatchId}, ${task.workerThreadId},
        ${task.providerInstanceId}, ${task.model}, ${task.worktreePath}, ${task.branch},
        ${task.resultStatus}, ${task.summary}, ${task.result},
        ${JSON.stringify(task.changedFiles)}, ${task.workerDoneSubmittedAt},
        ${task.errorMessage}, ${task.lastActivityAt}, ${task.stuckNotifiedAt},
        ${task.createdAt}, ${task.updatedAt}
      )
    `.pipe(Effect.asVoid, Effect.orDie);

  const encodeJsonText = (value: unknown): string => JSON.stringify(value);

  const updateTask: BotCollabStore["Service"]["updateTask"] = Effect.fn(
    "BotCollabStore.updateTask",
  )(function* (taskId, patch) {
    const current = yield* getTask(taskId);
    if (current === null) return;
    const changedFilesJson = encodeJsonText(patch.changedFiles ?? current.changedFiles);
    yield* sql`
        UPDATE bot_collab_tasks SET
          status = ${patch.status ?? current.status},
          gate_id = ${patch.gateId !== undefined ? patch.gateId : current.gateId},
          dispatch_id = ${patch.dispatchId !== undefined ? patch.dispatchId : current.dispatchId},
          worker_thread_id = ${patch.workerThreadId !== undefined ? patch.workerThreadId : current.workerThreadId},
          provider_instance_id = ${patch.providerInstanceId !== undefined ? patch.providerInstanceId : current.providerInstanceId},
          model = ${patch.model !== undefined ? patch.model : current.model},
          worktree_path = ${patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath},
          branch = ${patch.branch !== undefined ? patch.branch : current.branch},
          result_status = ${patch.resultStatus !== undefined ? patch.resultStatus : current.resultStatus},
          summary = ${patch.summary !== undefined ? patch.summary : current.summary},
          result = ${patch.result !== undefined ? patch.result : current.result},
          changed_files_json = ${changedFilesJson},
          worker_done_submitted_at = ${patch.workerDoneSubmittedAt !== undefined ? patch.workerDoneSubmittedAt : current.workerDoneSubmittedAt},
          error_message = ${patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage},
          last_activity_at = ${patch.lastActivityAt !== undefined ? patch.lastActivityAt : current.lastActivityAt},
          stuck_notified_at = ${patch.stuckNotifiedAt !== undefined ? patch.stuckNotifiedAt : current.stuckNotifiedAt},
          updated_at = ${patch.updatedAt}
        WHERE id = ${taskId}
      `;
  }, Effect.orDie);

  const submitWorkerDoneOnce: BotCollabStore["Service"]["submitWorkerDoneOnce"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET
        status = ${input.resultStatus},
        result_status = ${input.resultStatus},
        summary = ${input.summary},
        result = ${input.result},
        changed_files_json = ${JSON.stringify(input.changedFiles)},
        worker_done_submitted_at = ${input.now},
        error_message = ${input.resultStatus === "failed" ? input.summary : null},
        last_activity_at = ${input.now},
        stuck_notified_at = NULL,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND dispatch_id = ${input.dispatchId}
        AND worker_done_submitted_at IS NULL
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const getQuestion: BotCollabStore["Service"]["getQuestion"] = (questionId) =>
    sql<RawQuestionRow>`SELECT * FROM bot_collab_questions WHERE id = ${questionId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeQuestion(rows[0]) : null)),
      Effect.orDie,
    );

  const createQuestion: BotCollabStore["Service"]["createQuestion"] = (question) =>
    sql`
      INSERT INTO bot_collab_questions (
        id, run_id, task_id, dispatch_id, worker_thread_id,
        question, options_json, status, answer, answered_by, created_at, answered_at
      ) VALUES (
        ${question.id}, ${question.runId}, ${question.taskId}, ${question.dispatchId},
        ${question.workerThreadId}, ${question.question}, ${JSON.stringify(question.options)},
        ${question.status}, ${question.answer}, ${question.answeredBy},
        ${question.createdAt}, ${question.answeredAt}
      )
    `.pipe(Effect.asVoid, Effect.orDie);

  const answerQuestion: BotCollabStore["Service"]["answerQuestion"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_questions
      SET
        status = 'answered',
        answer = ${input.answer},
        answered_by = ${input.answeredBy},
        answered_at = ${input.now}
      WHERE id = ${input.questionId} AND status = 'pending'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const closePendingQuestionsForTask: BotCollabStore["Service"]["closePendingQuestionsForTask"] = (
    taskId,
    now,
  ) =>
    sql`
      UPDATE bot_collab_questions
      SET
        status = 'answered',
        answer = COALESCE(answer, '[worker settled before reply]'),
        answered_by = COALESCE(answered_by, 'coordinator'),
        answered_at = COALESCE(answered_at, ${now})
      WHERE task_id = ${taskId} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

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

  const createGate: BotCollabStore["Service"]["createGate"] = (gate) =>
    sql`
      INSERT INTO bot_collab_gates (
        id, run_id, title, question, blocked_task_ids_json,
        status, resolution_note, resolved_by, created_at, resolved_at
      ) VALUES (
        ${gate.id}, ${gate.runId}, ${gate.title}, ${gate.question},
        ${JSON.stringify(gate.blockedTaskIds)}, ${gate.status},
        ${gate.resolutionNote}, ${gate.resolvedBy}, ${gate.createdAt}, ${gate.resolvedAt}
      )
    `.pipe(Effect.asVoid, Effect.orDie);

  const resolveGate: BotCollabStore["Service"]["resolveGate"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_gates
      SET
        status = ${input.status},
        resolution_note = ${input.resolutionNote},
        resolved_by = ${input.resolvedBy},
        resolved_at = ${input.now}
      WHERE id = ${input.gateId} AND status = 'pending'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const appendEvent: BotCollabStore["Service"]["appendEvent"] = (input) =>
    sql`
      INSERT INTO bot_collab_events (run_id, task_id, event_type, payload_json, created_at)
      VALUES (
        ${input.runId},
        ${input.taskId ?? null},
        ${input.eventType},
        ${JSON.stringify(input.payload ?? null)},
        ${input.createdAt}
      )
    `.pipe(Effect.asVoid, Effect.orDie);

  const getSnapshot: BotCollabStore["Service"]["getSnapshot"] = (runId) =>
    Effect.all({
      runs: runId
        ? sql<RawRunRow>`SELECT * FROM bot_collab_runs WHERE id = ${runId} ORDER BY updated_at DESC LIMIT 50`
        : sql<RawRunRow>`SELECT * FROM bot_collab_runs ORDER BY updated_at DESC LIMIT 50`,
      tasks: runId
        ? sql<RawTaskRow>`SELECT * FROM bot_collab_tasks WHERE run_id = ${runId} ORDER BY created_at ASC`
        : sql<RawTaskRow>`SELECT * FROM bot_collab_tasks ORDER BY created_at ASC LIMIT 500`,
      questions: runId
        ? sql<RawQuestionRow>`SELECT * FROM bot_collab_questions WHERE run_id = ${runId} ORDER BY created_at DESC`
        : sql<RawQuestionRow>`SELECT * FROM bot_collab_questions ORDER BY created_at DESC LIMIT 200`,
      gates: runId
        ? sql<RawGateRow>`SELECT * FROM bot_collab_gates WHERE run_id = ${runId} ORDER BY created_at DESC`
        : sql<RawGateRow>`SELECT * FROM bot_collab_gates ORDER BY created_at DESC LIMIT 200`,
      events: runId
        ? sql<RawEventRow>`SELECT * FROM bot_collab_events WHERE run_id = ${runId} ORDER BY seq DESC LIMIT 100`
        : sql<RawEventRow>`SELECT * FROM bot_collab_events ORDER BY seq DESC LIMIT 100`,
    }).pipe(
      Effect.map(({ runs, tasks, questions, gates, events }) => ({
        runs: runs.map(decodeRun),
        tasks: tasks.map(decodeTask),
        questions: questions.map(decodeQuestion),
        gates: gates.map(decodeGate),
        events: events.map(decodeEvent),
      })),
      Effect.orDie,
    );

  return BotCollabStore.of({
    ensureSchema,
    getSnapshot,
    getRun,
    getActiveRunByCoordinator,
    createRun,
    updateRunStatus,
    getTask,
    getTaskByWorkerThread,
    listTasksByRun,
    listActiveTasks,
    createTask,
    updateTask,
    submitWorkerDoneOnce,
    getQuestion,
    createQuestion,
    answerQuestion,
    closePendingQuestionsForTask,
    getGate,
    listGatesByRun,
    createGate,
    resolveGate,
    appendEvent,
  });
});

export const layer = Layer.effect(BotCollabStore, make);
