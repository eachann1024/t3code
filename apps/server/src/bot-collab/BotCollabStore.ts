import type {
  OrchestrationV2LinkOrigin,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type {
  BotCollabEventRecord,
  BotCollabSnapshot,
  BotGateRecord,
  BotGateStatus,
  BotOutboxKind,
  BotOutboxRecord,
  BotOutboxStatus,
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
  readonly runtime_mode: RuntimeMode | null;
  readonly interaction_mode: ProviderInteractionMode | null;
  readonly link_origin_json: string | null;
  readonly status: BotTaskStatus;
  readonly dispatch_id: string | null;
  readonly worker_thread_id: string | null;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly worktree_cleaned_at: string | null;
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
  readonly origin_run_id: string | null;
  readonly question: string;
  readonly options_json: string;
  readonly status: "pending" | "answered";
  readonly answer: string | null;
  readonly answered_by: "coordinator" | "user" | null;
  readonly created_at: string;
  readonly answered_at: string | null;
  readonly delivered_at: string | null;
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

interface RawOutboxRow {
  readonly id: string;
  readonly dedupe_key: string;
  readonly kind: BotOutboxKind;
  readonly run_id: string;
  readonly task_id: string | null;
  readonly project_id: string;
  readonly target_thread_id: string;
  readonly sender_thread_id: string | null;
  readonly wait_for_run_id: string | null;
  readonly text: string;
  readonly command_id: string;
  readonly message_id: string;
  readonly mode: "auto" | "queue";
  readonly status: BotOutboxStatus;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly next_attempt_at_ms: number;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

interface RawColumnRow {
  readonly name: string;
}

interface RawCountRow {
  readonly cnt: number;
}

interface RawCheckpointRow {
  readonly last_sequence: number;
}

export interface NewOutboxInput {
  readonly id: string;
  readonly dedupeKey: string;
  readonly kind: BotOutboxKind;
  readonly runId: string;
  readonly taskId: string | null;
  readonly projectId: string;
  readonly targetThreadId: string;
  readonly senderThreadId: string | null;
  readonly waitForRunId: string | null;
  readonly text: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly mode: "auto" | "queue";
  readonly nextAttemptAtMs: number;
  readonly createdAt: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value);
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
    runtimeMode: row.runtime_mode ?? null,
    interactionMode: row.interaction_mode ?? null,
    linkOrigin: parseJson<OrchestrationV2LinkOrigin | null>(row.link_origin_json, null),
    status: row.status,
    dispatchId: row.dispatch_id,
    workerThreadId: row.worker_thread_id,
    providerInstanceId: row.provider_instance_id,
    model: row.model,
    worktreePath: row.worktree_path,
    branch: row.branch,
    worktreeCleanedAt: row.worktree_cleaned_at ?? null,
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
    originRunId: row.origin_run_id ?? null,
    question: row.question,
    options: parseJson<string[]>(row.options_json, []),
    status: row.status,
    answer: row.answer,
    answeredBy: row.answered_by,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    deliveredAt: row.delivered_at ?? null,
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

function decodeOutbox(row: RawOutboxRow): BotOutboxRecord {
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    kind: row.kind,
    runId: row.run_id,
    taskId: row.task_id,
    projectId: row.project_id,
    targetThreadId: row.target_thread_id,
    senderThreadId: row.sender_thread_id,
    waitForRunId: row.wait_for_run_id,
    text: row.text,
    commandId: row.command_id,
    messageId: row.message_id,
    mode: row.mode,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    nextAttemptAtMs: row.next_attempt_at_ms,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

export class BotCollabStore extends Context.Service<
  BotCollabStore,
  {
    readonly ensureSchema: Effect.Effect<void>;
    readonly getSnapshot: (filter?: {
      readonly runId?: string | undefined;
      readonly coordinatorThreadId?: string | undefined;
    }) => Effect.Effect<BotCollabSnapshot>;
    readonly getRun: (runId: string) => Effect.Effect<BotRunRecord | null>;
    readonly getActiveRunByCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<BotRunRecord | null>;
    readonly updateRunStatus: (
      runId: string,
      status: BotRunStatus,
      updatedAt: string,
    ) => Effect.Effect<void>;
    readonly getTask: (taskId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly getTaskByWorkerThread: (threadId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly listTasksByRun: (runId: string) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listActiveTasks: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listInterruptedLaunches: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly createDispatchBatch: (input: {
      readonly createRun?: BotRunRecord | undefined;
      readonly reactivateRunId?: string | undefined;
      readonly gates: ReadonlyArray<BotGateRecord>;
      readonly tasks: ReadonlyArray<BotTaskRecord>;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly claimTaskForLaunch: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly dispatchId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly attachWorkerThread: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
      readonly workerThreadId: string;
      readonly providerInstanceId: string;
      readonly model: string;
      readonly worktreePath: string | null;
      readonly branch: string | null;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly updateTaskWorkspace: (input: {
      readonly taskId: string;
      readonly dispatchId: string | null;
      readonly workerThreadId: string;
      readonly worktreePath: string | null;
      readonly branch: string | null;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly markTaskWaitingGate: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly gateId: string;
      readonly now: string;
      readonly payload: unknown;
    }) => Effect.Effect<boolean>;
    readonly failTaskFromNonTerminal: (input: {
      readonly taskId: string;
      readonly expectedStatuses: ReadonlyArray<BotTaskStatus>;
      readonly dispatchId?: string | undefined;
      readonly summary: string;
      readonly errorMessage: string;
      readonly now: string;
      readonly eventType?: string | undefined;
      readonly payload?: unknown;
      readonly outbox?: NewOutboxInput | undefined;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly touchTaskActivity: (input: {
      readonly taskId: string;
      readonly dispatchId: string | null;
      readonly allowResumeStuck: boolean;
      readonly now: string;
    }) => Effect.Effect<{ readonly updated: boolean; readonly wasStuck: boolean }>;
    readonly markTaskStuckIfIdle: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
      readonly expectedActivityAt: string;
      readonly now: string;
      readonly idleMs: number;
      readonly outbox: NewOutboxInput | null;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly cancelTaskAtomically: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<{ readonly updated: boolean; readonly task: BotTaskRecord | null }>;
    readonly markTaskWorktreeCleaned: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly now: string;
      readonly removedPaths: ReadonlyArray<string>;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly submitWorkerDoneOnce: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly resultStatus: "completed" | "failed";
      readonly summary: string;
      readonly result: string | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly getQuestion: (questionId: string) => Effect.Effect<BotQuestionRecord | null>;
    readonly askQuestionAtomically: (input: {
      readonly question: BotQuestionRecord;
      readonly now: string;
      readonly outbox: NewOutboxInput;
    }) => Effect.Effect<{
      readonly ok: boolean;
      readonly task: BotTaskRecord | null;
      readonly question: BotQuestionRecord;
    }>;
    readonly answerQuestionAtomically: (input: {
      readonly questionId: string;
      readonly answer: string;
      readonly answeredBy: "coordinator" | "user";
      readonly now: string;
      readonly makeReplyOutbox: (
        batch: ReadonlyArray<BotQuestionRecord>,
        task: BotTaskRecord,
      ) => NewOutboxInput;
    }) => Effect.Effect<{
      readonly answered: boolean;
      readonly resumed: boolean;
      readonly remainingPending: number;
      readonly question: BotQuestionRecord | null;
      readonly task: BotTaskRecord | null;
    }>;
    readonly getGate: (gateId: string) => Effect.Effect<BotGateRecord | null>;
    readonly listGatesByRun: (runId: string) => Effect.Effect<ReadonlyArray<BotGateRecord>>;
    readonly createGateAndBlockTasks: (input: {
      readonly gate: BotGateRecord;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly resolveGateAndUpdateTasks: (input: {
      readonly gateId: string;
      readonly runId: string;
      readonly decision: "approved" | "rejected";
      readonly resolutionNote: string | null;
      readonly resolvedBy: "user" | "coordinator";
      readonly now: string;
      readonly outbox: NewOutboxInput | null;
    }) => Effect.Effect<BotGateRecord | null>;
    readonly appendEvent: (input: {
      readonly runId: string;
      readonly taskId?: string | null;
      readonly eventType: string;
      readonly payload: unknown;
      readonly createdAt: string;
    }) => Effect.Effect<void>;
    readonly enqueueOutbox: (input: NewOutboxInput) => Effect.Effect<void>;
    readonly listPendingOutbox: (nowMs: number) => Effect.Effect<ReadonlyArray<BotOutboxRecord>>;
    readonly markOutboxDelivered: (id: string, now: string) => Effect.Effect<void>;
    readonly markOutboxRetry: (
      id: string,
      error: string,
      nextAttemptAtMs: number,
    ) => Effect.Effect<void>;
    readonly markOutboxDead: (id: string, error: string) => Effect.Effect<void>;
    readonly getCheckpoint: (name: string) => Effect.Effect<number | null>;
    readonly saveCheckpoint: (
      name: string,
      lastSequence: number,
      now: string,
    ) => Effect.Effect<void>;
  }
>()("t3/bot-collab/BotCollabStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let snapshotVersion = 1;

  const bumpSnapshot = Effect.sync(() => {
    snapshotVersion += 1;
  });

  const bumpSnapshotIf = (cond: unknown) => (cond ? bumpSnapshot : Effect.void);

  const ensureColumn = Effect.fnUntraced(function* (
    table: string,
    column: string,
    definition: string,
  ) {
    const cols = yield* sql<RawColumnRow>`PRAGMA table_info(${sql.literal(table)})`;
    if (!cols.some((c) => c.name === column)) {
      yield* sql`ALTER TABLE ${sql.literal(table)} ADD COLUMN ${sql.literal(column)} ${sql.literal(definition)}`;
    }
  });

  const insertEventRow = (input: {
    readonly runId: string;
    readonly taskId?: string | null;
    readonly eventType: string;
    readonly payload: unknown;
    readonly createdAt: string;
  }) =>
    sql`
      INSERT INTO bot_collab_events (run_id, task_id, event_type, payload_json, created_at)
      VALUES (
        ${input.runId},
        ${input.taskId ?? null},
        ${input.eventType},
        ${encodeJson(input.payload ?? null)},
        ${input.createdAt}
      )
    `.pipe(Effect.asVoid);

  const insertOutboxRow = (input: NewOutboxInput) =>
    sql`
      INSERT OR IGNORE INTO bot_collab_outbox (
        id, dedupe_key, kind, run_id, task_id, project_id, target_thread_id,
        sender_thread_id, wait_for_run_id, text, command_id, message_id, mode,
        status, attempts, last_error, next_attempt_at_ms, created_at, delivered_at
      ) VALUES (
        ${input.id}, ${input.dedupeKey}, ${input.kind}, ${input.runId}, ${input.taskId},
        ${input.projectId}, ${input.targetThreadId}, ${input.senderThreadId},
        ${input.waitForRunId}, ${input.text}, ${input.commandId}, ${input.messageId},
        ${input.mode}, 'pending', 0, NULL, ${input.nextAttemptAtMs}, ${input.createdAt}, NULL
      )
    `.pipe(Effect.asVoid);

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
        runtime_mode TEXT,
        interaction_mode TEXT,
        link_origin_json TEXT,
        status TEXT NOT NULL,
        dispatch_id TEXT,
        worker_thread_id TEXT,
        provider_instance_id TEXT,
        model TEXT,
        worktree_path TEXT,
        branch TEXT,
        worktree_cleaned_at TEXT,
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
    yield* ensureColumn("bot_collab_tasks", "runtime_mode", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "interaction_mode", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "link_origin_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "worktree_cleaned_at", "TEXT");
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_run
      ON bot_collab_tasks (run_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_worker
      ON bot_collab_tasks (worker_thread_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_task_deps (
        task_id TEXT NOT NULL,
        dep_task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        PRIMARY KEY (task_id, dep_task_id)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_task_deps_run_dep
      ON bot_collab_task_deps (run_id, dep_task_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_questions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        worker_thread_id TEXT NOT NULL,
        origin_run_id TEXT,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        answered_by TEXT,
        created_at TEXT NOT NULL,
        answered_at TEXT,
        delivered_at TEXT
      )
    `;
    yield* ensureColumn("bot_collab_questions", "origin_run_id", "TEXT");
    yield* ensureColumn("bot_collab_questions", "delivered_at", "TEXT");
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_questions_run
      ON bot_collab_questions (run_id, created_at DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_questions_task
      ON bot_collab_questions (task_id, status, delivered_at)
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
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_outbox (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT,
        project_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL,
        sender_thread_id TEXT,
        wait_for_run_id TEXT,
        text TEXT NOT NULL,
        command_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_pending
      ON bot_collab_outbox (status, next_attempt_at_ms ASC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_checkpoints (
        name TEXT PRIMARY KEY,
        last_sequence INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;

    // Backfill normalized dependency rows for tasks created before bot_collab_task_deps existed.
    const existingTasks = yield* sql<Pick<RawTaskRow, "id" | "run_id" | "depends_on_json">>`
      SELECT id, run_id, depends_on_json FROM bot_collab_tasks
    `;
    for (const row of existingTasks) {
      const deps = parseJson<string[]>(row.depends_on_json, []);
      for (const depTaskId of deps) {
        yield* sql`
          INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
          VALUES (${row.id}, ${depTaskId}, ${row.run_id})
        `;
      }
    }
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

  const listInterruptedLaunches: BotCollabStore["Service"]["listInterruptedLaunches"] = () =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE status = 'running' AND worker_thread_id IS NULL AND dispatch_id IS NOT NULL
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

  const createDispatchBatch: BotCollabStore["Service"]["createDispatchBatch"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.createRun) {
            const run = input.createRun;
            yield* sql`
              INSERT INTO bot_collab_runs (
                id, project_id, coordinator_thread_id, objective, status, created_at, updated_at
              ) VALUES (
                ${run.id}, ${run.projectId}, ${run.coordinatorThreadId}, ${run.objective},
                ${run.status}, ${run.createdAt}, ${run.updatedAt}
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

          for (const task of input.tasks) {
            yield* sql`
              INSERT INTO bot_collab_tasks (
                id, run_id, title, spec, depends_on_json, gate_id, target_json,
                runtime_mode, interaction_mode, link_origin_json,
                status, dispatch_id, worker_thread_id, provider_instance_id, model,
                worktree_path, branch, worktree_cleaned_at, result_status, summary, result,
                changed_files_json, worker_done_submitted_at, error_message, last_activity_at,
                stuck_notified_at, created_at, updated_at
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
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.asVoid,
        Effect.orDie,
      );

  const claimTaskForLaunch: BotCollabStore["Service"]["claimTaskForLaunch"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        status = 'running',
        dispatch_id = ${input.dispatchId},
        last_activity_at = ${input.now},
        stuck_notified_at = NULL,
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
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) snapshotVersion += 1;
        return rows[0] ? decodeTask(rows[0]) : null;
      }),
      Effect.orDie,
    );

  const attachWorkerThread: BotCollabStore["Service"]["attachWorkerThread"] = (input) =>
    sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        worker_thread_id = ${input.workerThreadId},
        provider_instance_id = ${input.providerInstanceId},
        model = ${input.model},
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
        if (rows[0]) snapshotVersion += 1;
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
        AND worker_thread_id = ${input.workerThreadId}
        AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
      RETURNING *
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) snapshotVersion += 1;
        return rows[0] ? decodeTask(rows[0]) : null;
      }),
      Effect.orDie,
    );

  const markTaskWaitingGate: BotCollabStore["Service"]["markTaskWaitingGate"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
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

  const failTaskFromNonTerminal: BotCollabStore["Service"]["failTaskFromNonTerminal"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'failed',
              result_status = 'failed',
              summary = ${input.summary},
              error_message = ${input.errorMessage},
              stuck_notified_at = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND ${sql.in("status", [...input.expectedStatuses])}
              AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, '[worker settled before reply]'),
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
          if (input.outbox) {
            yield* insertOutboxRow(input.outbox);
          }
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
    const resumeStuck = input.allowResumeStuck && current.status === "stuck";
    const rows = yield* sql<RawTaskRow>`
      UPDATE bot_collab_tasks
      SET
        status = CASE WHEN ${resumeStuck ? 1 : 0} = 1 AND status = 'stuck' THEN 'running' ELSE status END,
        last_activity_at = ${input.now},
        stuck_notified_at = CASE WHEN ${resumeStuck ? 1 : 0} = 1 AND status = 'stuck' THEN NULL ELSE stuck_notified_at END,
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND (${input.dispatchId ?? null} IS NULL OR dispatch_id = ${input.dispatchId ?? null})
        AND status IN ('running', 'stuck')
      RETURNING *
    `;
    if (rows[0]) {
      snapshotVersion += 1;
      return { updated: true, wasStuck: resumeStuck };
    }
    return { updated: false, wasStuck: false };
  }, Effect.orDie);

  const markTaskStuckIfIdle: BotCollabStore["Service"]["markTaskStuckIfIdle"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'stuck',
              stuck_notified_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND dispatch_id = ${input.dispatchId}
              AND status = 'running'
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

  const cancelTaskAtomically: BotCollabStore["Service"]["cancelTaskAtomically"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'failed',
              result_status = 'failed',
              summary = 'Cancelled.',
              error_message = 'Cancelled.',
              stuck_notified_at = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status IN ('queued', 'waiting_gate', 'running', 'waiting_reply', 'stuck')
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
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.failed",
            payload: { reason: "cancelled" },
            createdAt: input.now,
          });
          return { updated: true, task: decodeTask(row) };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.updated)),
        Effect.orDie,
      );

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
              AND status IN ('completed', 'failed')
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

  const submitWorkerDoneOnce: BotCollabStore["Service"]["submitWorkerDoneOnce"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly id: string; readonly run_id: string }>`
            UPDATE bot_collab_tasks
            SET
              status = ${input.resultStatus},
              result_status = ${input.resultStatus},
              summary = ${input.summary},
              result = ${input.result},
              changed_files_json = ${encodeJson(input.changedFiles)},
              worker_done_submitted_at = ${input.now},
              error_message = ${input.resultStatus === "failed" ? input.summary : null},
              last_activity_at = ${input.now},
              stuck_notified_at = NULL,
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND worker_thread_id = ${input.workerThreadId}
              AND dispatch_id = ${input.dispatchId}
              AND status IN ('running', 'stuck')
              AND worker_done_submitted_at IS NULL
            RETURNING id, run_id
          `;
          const row = rows[0];
          if (!row) return false;
          yield* sql`
            UPDATE bot_collab_questions
            SET
              status = 'answered',
              answer = COALESCE(answer, '[worker settled before reply]'),
              answered_by = COALESCE(answered_by, 'coordinator'),
              answered_at = COALESCE(answered_at, ${input.now})
            WHERE task_id = ${input.taskId} AND status = 'pending'
          `;
          yield* sql`
            UPDATE bot_collab_outbox
            SET status = 'dead', last_error = 'Worker already finished.'
            WHERE task_id = ${input.taskId} AND kind = 'worker_reply' AND status = 'pending'
          `;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.worker_done",
            payload: {
              dispatchId: input.dispatchId,
              status: input.resultStatus,
              summary: input.summary,
              changedFiles: input.changedFiles,
            },
            createdAt: input.now,
          });
          return true;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const getQuestion: BotCollabStore["Service"]["getQuestion"] = (questionId) =>
    sql<RawQuestionRow>`SELECT * FROM bot_collab_questions WHERE id = ${questionId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeQuestion(rows[0]) : null)),
      Effect.orDie,
    );

  const askQuestionAtomically: BotCollabStore["Service"]["askQuestionAtomically"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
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
              AND status IN ('running', 'waiting_reply')
              AND worker_done_submitted_at IS NULL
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
            updatedTask !== null &&
            updatedTask.workerDoneSubmittedAt === null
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
                AND worker_done_submitted_at IS NULL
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
          for (const taskId of gate.blockedTaskIds) {
            yield* sql`
              UPDATE bot_collab_tasks
              SET gate_id = ${gate.id}, status = 'waiting_gate', updated_at = ${input.now}
              WHERE id = ${taskId}
                AND run_id = ${gate.runId}
                AND status IN ('queued', 'waiting_gate')
            `;
          }
          yield* insertEventRow({
            runId: gate.runId,
            eventType: "gate.created",
            payload: { gateId: gate.id, title: gate.title, blockedTaskIds: gate.blockedTaskIds },
            createdAt: input.now,
          });
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.asVoid,
        Effect.orDie,
      );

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

  const appendEvent: BotCollabStore["Service"]["appendEvent"] = (input) =>
    insertEventRow(input).pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.orDie,
    );

  const enqueueOutbox: BotCollabStore["Service"]["enqueueOutbox"] = (input) =>
    insertOutboxRow(input).pipe(Effect.orDie);

  const listPendingOutbox: BotCollabStore["Service"]["listPendingOutbox"] = (nowMs) =>
    sql<RawOutboxRow>`
      SELECT * FROM bot_collab_outbox
      WHERE status = 'pending' AND next_attempt_at_ms <= ${nowMs}
      ORDER BY next_attempt_at_ms ASC, created_at ASC
      LIMIT 50
    `.pipe(
      Effect.map((rows) => rows.map(decodeOutbox)),
      Effect.orDie,
    );

  const markOutboxDelivered: BotCollabStore["Service"]["markOutboxDelivered"] = (id, now) =>
    sql`
      UPDATE bot_collab_outbox
      SET status = 'delivered', delivered_at = ${now}, last_error = NULL
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const markOutboxRetry: BotCollabStore["Service"]["markOutboxRetry"] = (
    id,
    error,
    nextAttemptAtMs,
  ) =>
    sql`
      UPDATE bot_collab_outbox
      SET attempts = attempts + 1, last_error = ${error}, next_attempt_at_ms = ${nextAttemptAtMs}
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const markOutboxDead: BotCollabStore["Service"]["markOutboxDead"] = (id, error) =>
    sql`
      UPDATE bot_collab_outbox
      SET status = 'dead', last_error = ${error}
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid, Effect.orDie);

  const getCheckpoint: BotCollabStore["Service"]["getCheckpoint"] = (name) =>
    sql<RawCheckpointRow>`
      SELECT last_sequence FROM bot_collab_checkpoints WHERE name = ${name} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? rows[0].last_sequence : null)),
      Effect.orDie,
    );

  const saveCheckpoint: BotCollabStore["Service"]["saveCheckpoint"] = (name, lastSequence, now) =>
    sql`
      INSERT INTO bot_collab_checkpoints (name, last_sequence, updated_at)
      VALUES (${name}, ${lastSequence}, ${now})
      ON CONFLICT(name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const getSnapshot: BotCollabStore["Service"]["getSnapshot"] = Effect.fn(
    "BotCollabStore.getSnapshot",
  )(function* (filter) {
    const runId = filter?.runId;
    const coordinatorThreadId = filter?.coordinatorThreadId;
    const { runs, tasks, questions, gates, events } = yield* Effect.all({
      runs: coordinatorThreadId
        ? runId
          ? sql<RawRunRow>`
              SELECT * FROM bot_collab_runs
              WHERE id = ${runId} AND coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY updated_at DESC LIMIT 50
            `
          : sql<RawRunRow>`
              SELECT * FROM bot_collab_runs
              WHERE coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC
              LIMIT 50
            `
        : runId
          ? sql<RawRunRow>`SELECT * FROM bot_collab_runs WHERE id = ${runId} ORDER BY updated_at DESC LIMIT 50`
          : sql<RawRunRow>`
              SELECT * FROM bot_collab_runs
              ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC
              LIMIT 50
            `,
      tasks: coordinatorThreadId
        ? runId
          ? sql<RawTaskRow>`
              SELECT t.* FROM bot_collab_tasks t
              JOIN bot_collab_runs r ON r.id = t.run_id
              WHERE t.run_id = ${runId} AND r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY t.created_at ASC, t.id ASC
            `
          : sql<RawTaskRow>`
              SELECT * FROM (
                SELECT t.* FROM bot_collab_tasks t
                JOIN bot_collab_runs r ON r.id = t.run_id
                WHERE r.coordinator_thread_id = ${coordinatorThreadId}
                ORDER BY
                  CASE WHEN t.status IN ('queued', 'running', 'waiting_reply', 'waiting_gate', 'stuck') THEN 0 ELSE 1 END,
                  t.updated_at DESC,
                  t.created_at DESC
                LIMIT 500
              )
              ORDER BY created_at ASC, id ASC
            `
        : runId
          ? sql<RawTaskRow>`SELECT * FROM bot_collab_tasks WHERE run_id = ${runId} ORDER BY created_at ASC, id ASC`
          : sql<RawTaskRow>`
              SELECT * FROM (
                SELECT * FROM bot_collab_tasks
                ORDER BY
                  CASE WHEN status IN ('queued', 'running', 'waiting_reply', 'waiting_gate', 'stuck') THEN 0 ELSE 1 END,
                  updated_at DESC,
                  created_at DESC
                LIMIT 500
              )
              ORDER BY created_at ASC, id ASC
            `,
      questions: coordinatorThreadId
        ? runId
          ? sql<RawQuestionRow>`
              SELECT q.* FROM bot_collab_questions q
              JOIN bot_collab_runs r ON r.id = q.run_id
              WHERE q.run_id = ${runId} AND r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY CASE WHEN q.status = 'pending' THEN 0 ELSE 1 END, q.created_at DESC
            `
          : sql<RawQuestionRow>`
              SELECT q.* FROM bot_collab_questions q
              JOIN bot_collab_runs r ON r.id = q.run_id
              WHERE r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY CASE WHEN q.status = 'pending' THEN 0 ELSE 1 END, q.created_at DESC
              LIMIT 200
            `
        : runId
          ? sql<RawQuestionRow>`
              SELECT * FROM bot_collab_questions WHERE run_id = ${runId}
              ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
            `
          : sql<RawQuestionRow>`
              SELECT * FROM bot_collab_questions
              ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
              LIMIT 200
            `,
      gates: coordinatorThreadId
        ? runId
          ? sql<RawGateRow>`
              SELECT g.* FROM bot_collab_gates g
              JOIN bot_collab_runs r ON r.id = g.run_id
              WHERE g.run_id = ${runId} AND r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY CASE WHEN g.status = 'pending' THEN 0 ELSE 1 END, g.created_at DESC
            `
          : sql<RawGateRow>`
              SELECT g.* FROM bot_collab_gates g
              JOIN bot_collab_runs r ON r.id = g.run_id
              WHERE r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY CASE WHEN g.status = 'pending' THEN 0 ELSE 1 END, g.created_at DESC
              LIMIT 200
            `
        : runId
          ? sql<RawGateRow>`
              SELECT * FROM bot_collab_gates WHERE run_id = ${runId}
              ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
            `
          : sql<RawGateRow>`
              SELECT * FROM bot_collab_gates
              ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
              LIMIT 200
            `,
      events: coordinatorThreadId
        ? runId
          ? sql<RawEventRow>`
              SELECT e.* FROM bot_collab_events e
              JOIN bot_collab_runs r ON r.id = e.run_id
              WHERE e.run_id = ${runId} AND r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY e.seq DESC LIMIT 100
            `
          : sql<RawEventRow>`
              SELECT e.* FROM bot_collab_events e
              JOIN bot_collab_runs r ON r.id = e.run_id
              WHERE r.coordinator_thread_id = ${coordinatorThreadId}
              ORDER BY e.seq DESC LIMIT 100
            `
        : runId
          ? sql<RawEventRow>`SELECT * FROM bot_collab_events WHERE run_id = ${runId} ORDER BY seq DESC LIMIT 100`
          : sql<RawEventRow>`SELECT * FROM bot_collab_events ORDER BY seq DESC LIMIT 100`,
    });
    return {
      version: snapshotVersion,
      runs: runs.map(decodeRun),
      tasks: tasks.map(decodeTask),
      questions: questions.map(decodeQuestion),
      gates: gates.map(decodeGate),
      events: events.map(decodeEvent),
    } satisfies BotCollabSnapshot;
  }, Effect.orDie);

  return BotCollabStore.of({
    ensureSchema,
    getSnapshot,
    getRun,
    getActiveRunByCoordinator,
    updateRunStatus,
    getTask,
    getTaskByWorkerThread,
    listTasksByRun,
    listActiveTasks,
    listInterruptedLaunches,
    createDispatchBatch,
    claimTaskForLaunch,
    attachWorkerThread,
    updateTaskWorkspace,
    markTaskWaitingGate,
    failTaskFromNonTerminal,
    touchTaskActivity,
    markTaskStuckIfIdle,
    cancelTaskAtomically,
    markTaskWorktreeCleaned,
    submitWorkerDoneOnce,
    getQuestion,
    askQuestionAtomically,
    answerQuestionAtomically,
    getGate,
    listGatesByRun,
    createGateAndBlockTasks,
    resolveGateAndUpdateTasks,
    appendEvent,
    enqueueOutbox,
    listPendingOutbox,
    markOutboxDelivered,
    markOutboxRetry,
    markOutboxDead,
    getCheckpoint,
    saveCheckpoint,
  });
});

export const layer = Layer.effect(BotCollabStore, make);
