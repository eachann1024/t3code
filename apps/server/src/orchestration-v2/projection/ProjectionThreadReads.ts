import {
  type OrchestrationV2ThreadProjection,
  ThreadId,
  type OrchestrationV2Run,
  MessageId,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import {
  type ProjectionStoreV2Shape,
  isProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
} from "./ProjectionApi.ts";
import {
  type PayloadRow,
  decodeRows,
  decodeRunPayload,
  decodeRunAttemptPayload,
  decodeNodePayload,
  decodeSubagentPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeTurnItemPayload,
  decodeProviderSessionPayload,
  decodeMessagePayload,
  decodeThreadPayload,
  decodeRuntimeRequestPayload,
  decodePlanJson,
  encodeIdList,
} from "./ProjectionCodecs.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "../deferredCommandMessage.ts";
import type { makeProjectionSql } from "./ProjectionSql.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// A fork inherits its source's history before it has messages of its own,
// unless a portable handoff's budget left none of that history to deliver.
const inheritsForkConversation = ({
  thread,
  contextTransfers,
  contextHandoffs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers" | "contextHandoffs">) => {
  if (thread.forkedFrom?.type !== "run") return false;
  const resolution = contextTransfers.find(
    (transfer) => transfer.type === "fork" && transfer.targetThreadId === thread.id,
  )?.resolution;
  return (
    resolution?.strategy !== "portable_context" ||
    contextHandoffs.some(
      (handoff) =>
        handoff.id === resolution.contextHandoffId && (handoff.history?.messages.length ?? 0) > 0,
    )
  );
};

export const makeProjectionThreadReads = ({
  sql,
  nodesOwningProviderThreads,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly nodesOwningProviderThreads: ReturnType<
    typeof makeProjectionSql
  >["nodesOwningProviderThreads"];
}) => {
  const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const runs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} ORDER BY ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const attempts = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
          const nodes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              -- Look up the root node by key, not every node in the thread.
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
          // Only the completed provider-native ones are routed. A long thread holds thousands of delegated ones.
          const subagents = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed' ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          const providerThreads = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
          const providerTurns = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
          const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
          const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
          // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
          const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE (target_thread_id = ${threadId} AND type = 'fork')
                OR context_transfer_id IN (
                  SELECT json_extract(payload_json, '$.transferId')
                  FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                )
              ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
          const turnItems = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
          const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
          const run = runs.find((source) => source.id === runId);
          const unsentSource = unsentManualContinuationSource(run, {
            runs,
            attempts,
            providerTurns,
          });
          const messageIds = [run, unsentSource].flatMap((source) =>
            source === undefined ? [] : [source.userMessageId],
          );
          // Earlier slash command turns defer context too; isSlashCommandMessage narrows the match.
          const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM (
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
                UNION
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
              ) ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
          const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
          return {
            hasConversation:
              conversation[0]?.present === 1 ||
              inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
            thread,
            runs,
            attempts,
            nodes,
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            messages,
            checkpointScopes,
            contextHandoffs,
            contextTransfers,
            turnItems,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
    "ProjectionStore.getTurnStartHistory",
  )(
    function* (threadId, runIds) {
      const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND (
              type IN ('user_message','assistant_message','command_execution','error',
                'run_interrupt_result','file_change','proposed_plan')
              OR (type = 'handoff' AND json_extract(payload_json, '$.strategy') = 'bot_wrap_up')
            )
            AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
      return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
    },
    (effect, threadId, _runIds) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const selectThread = (threadId: ThreadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeThreadPayload(rows[0].payload_json),
      ),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const getThread: ProjectionStoreV2Shape["getThread"] = Effect.fn("ProjectionStore.getThread")(
    function* (threadId) {
      const thread = yield* selectThread(threadId);
      if (thread === null) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      return thread;
    },
  );

  const findThread: ProjectionStoreV2Shape["findThread"] = Effect.fn("ProjectionStore.findThread")(
    selectThread,
  );

  const hasProviderThread: ProjectionStoreV2Shape["hasProviderThread"] = Effect.fn(
    "ProjectionStore.hasProviderThread",
  )((threadId, providerThreadId) =>
    sql`
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${providerThreadId}
      `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    ),
  );

  const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
    if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
  });

  const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
    isProjectionStoreThreadNotFoundError(cause)
      ? cause
      : new ProjectionStoreReadError({ threadId, cause });

  const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
    threadId,
    providerTurnId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
          const runtimeRequests = (yield* decodeRows(
            decodeRuntimeRequestPayload,
            threadId,
          )(rows)).filter((request) => request.responseCapability.type !== "message");
          if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
          const nodeRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
          const itemRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
          const requestIds = new Set(runtimeRequests.map((request) => request.id));
          return {
            runtimeRequests,
            nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
            turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
              (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
            ),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
          return rows[0] === undefined ? undefined : yield* decodePlanJson(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
    Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
      function* (threadId, requestId, resultId) {
        const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
        ) AS pending
      `;
        return rows[0]?.pending === 1;
      },
      (effect, threadId, _requestId, _resultId) =>
        effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

  const hasRunInterruptRequest: ProjectionStoreV2Shape["hasRunInterruptRequest"] = Effect.fn(
    "ProjectionStore.hasRunInterruptRequest",
  )(
    function* (threadId, runId) {
      yield* requireThread(threadId);
      // The literal type lets SQLite use the partial stop-request index.
      const rows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request'
          LIMIT 1`;
      return rows.length > 0;
    },
    (effect, threadId, _runId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
          return rows[0] === undefined
            ? undefined
            : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
    threadId,
    target,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId} AND (
              thread_id = ${threadId}
              OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
            )`,
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
            target.attemptId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
            target.messageId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
          ]);
          const providerThread =
            threadRows[0] === undefined
              ? undefined
              : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
          const providerTurn =
            turnRows[0] === undefined
              ? undefined
              : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
          const attempt =
            attemptRows[0] === undefined
              ? undefined
              : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
          const message =
            messageRows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(messageRows[0].payload_json);
          let run: OrchestrationV2Run | undefined;
          if (target.messageId !== undefined && providerTurn !== undefined) {
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
            ORDER BY ordinal ASC LIMIT 1`;
            if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
          }
          return { providerThread, providerTurn, attempt, message, run };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
          const run =
            rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
          if (run === undefined) return { run, providerThread: undefined, providerTurn: undefined };
          const threadRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
          const turnRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`;
          return {
            run,
            providerThread:
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
            providerTurn:
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
    threadId,
    targetInstanceId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
          const threadRows =
            targetInstanceId === undefined
              ? []
              : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
          return {
            thread,
            providerSessions: yield* decodeRows(
              decodeProviderSessionPayload,
              threadId,
            )(sessionRows),
            providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
    threadId,
    requestId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const request = yield* getRuntimeRequest(threadId, requestId);
          if (request === undefined)
            return { request, node: undefined, item: undefined, session: undefined };
          const nodeRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
          const itemRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
          const sessionRows =
            request.responseCapability.type !== "live"
              ? []
              : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
          return {
            request,
            node:
              nodeRows[0] === undefined
                ? undefined
                : yield* decodeNodePayload(nodeRows[0].payload_json),
            item:
              itemRows[0] === undefined
                ? undefined
                : yield* decodeTurnItemPayload(itemRows[0].payload_json),
            session:
              sessionRows[0] === undefined
                ? undefined
                : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
          return rows[0] === undefined
            ? undefined
            : yield* decodeMessagePayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRun: ProjectionStoreV2Shape["getRun"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`;
          return rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
          return rows.length > 0;
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
        ORDER BY ordinal ASC
      `.pipe(
      Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
      Effect.mapError(controlReadError(threadId)),
    );

  const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );

  // Tool output reaches the export unchanged, so the bytes of its text, also inside a structured
  // result, are a floor for the export. Other stored bytes are not: decoding drops fields. A
  // rolled back run is the only way the export hides a tool row, and rows a fork inherits only
  // add to it. The output sum parses payloads, so it runs only when the tool rows exceed `limit`.
  const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
    threadId,
    limit,
  ) =>
    sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('command_execution', 'dynamic_tool')
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          ELSE (
            -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
            SELECT COALESCE(SUM(CASE WHEN json_valid(payload_json) THEN (
              SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
              FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
              WHERE leaf.type = 'text'
            ) ELSE 0 END), 0)
            FROM tool_rows
          )
        END AS bytes
      `.pipe(
      Effect.map((rows) => rows[0]?.bytes ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );

  const getRunCount: ProjectionStoreV2Shape["getRunCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );

  const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );

  const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
    sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
      Effect.mapError(controlReadError(threadId)),
    );

  const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
    sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeTurnItemPayload(rows[0].payload_json),
      ),
      Effect.mapError(controlReadError(threadId)),
    );

  const getMessagesById = Effect.fn("ProjectionStore.getMessagesById")(
    function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
      if (messageIds.length === 0) return new Map<MessageId, OrchestrationV2ConversationMessage>();
      const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json
          FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
        `;
      const messages = yield* decodeRows(decodeMessagePayload, threadId)(rows);
      return new Map(messages.map((message) => [message.id, message]));
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  return {
    getTurnStartContext,
    getTurnStartHistory,
    getThread,
    findThread,
    hasProviderThread,
    controlReadError,
    getPendingNativeUserInputs,
    getPlan,
    hasUnpairedRunInterruptRequest,
    hasRunInterruptRequest,
    getRuntimeRequest,
    getProviderControlContext,
    getRunningTurnContext,
    getThreadProviderContext,
    getRuntimeResponseContext,
    getRunMessage,
    getRun,
    canStartQueuedRun,
    getHeldQueuedRuns,
    getMessageCount,
    getTranscriptByteFloor,
    getRunCount,
    getSubagentCount,
    getNextTurnItemOrdinal,
    getTurnItem,
    getMessagesById,
  };
};
