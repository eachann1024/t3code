import {
  type OrchestrationV2TurnItem,
  MessageId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
  NodeId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import {
  type ProjectionRecords,
  ProjectionStoreV2Error,
  isProjectionStoreThreadNotFoundError,
  isProjectionStoreReadError,
  ProjectionStoreReadError,
  type ProjectionStoreV2Shape,
  ProjectionStoreThreadNotFoundError,
  type ProjectionTimelinePageOptions,
} from "./ProjectionApi.ts";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import {
  inheritedRunFork,
  forkMemberRunOrdinals,
  createInheritedTurnItemVisibility,
  isTurnItemAtOrBeforeRun,
  makeForkMarkerTurnItem,
} from "./ProjectionVisibility.ts";
import {
  encodeIdList,
  encodeTimelineSources,
  decodeTurnItemPayload,
  type PayloadRow,
  decodeRows,
  decodeSubagentPayload,
} from "./ProjectionCodecs.ts";
import {
  type SelectTimelinePageResult,
  type ThreadHistoryPrefix,
  decodeThreadHistoryCursor,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  isFoldableWorkItem,
  isThreadHistoryUserTurn,
  deferWorkHistoryRows,
  olderHistoryPagePolicy,
  findCursorEndIndex,
  selectDeferredWorkPage,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  isConversationHistoryItem,
  selectRecentTimelineWindow,
  missingInterruptRequests,
} from "../threadHistoryPaging.ts";
import { projectTurnItemForWire } from "../WireProjection.ts";
import type { makeProjectionRecords } from "./ProjectionRecords.ts";
import type { makeProjectionSql } from "./ProjectionSql.ts";
import type { makeProjectionThreadReads } from "./ProjectionThreadReads.ts";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import * as Result from "effect/Result";
import type * as SqlClient from "effect/sql/SqlClient";

type TimelineIndexItem = Pick<
  OrchestrationV2TurnItem,
  "id" | "threadId" | "runId" | "nodeId" | "parentItemId" | "type" | "status" | "ordinal"
> & {
  readonly inputIntent?: Extract<OrchestrationV2TurnItem, { type: "user_message" }>["inputIntent"];
  readonly createdBy?: "user" | "agent" | "system";
  readonly messageId?: MessageId;
  readonly runStatus?: string | undefined;
  readonly attemptId?: string | null;
  readonly attemptStatus?: string | null;
  readonly persistentOutput?: boolean;
  readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
};
type TimelineIndexRow = {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: TimelineIndexItem;
  readonly synthetic?: OrchestrationV2TurnItem;
};
type TimelineIndex = {
  readonly records: ProjectionRecords<"runs" | "attempts">;
  /** The thread and every fork source the index read. */
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly local: ReadonlyArray<TimelineIndexRow>;
  readonly visible: ReadonlyArray<TimelineIndexRow>;
};
type IndexedTimelineRow = TimelineIndexRow & {
  readonly position: number;
  readonly canonicalPosition: number;
};

export const makeProjectionTimeline = ({
  getThreadRecords,
  getForkSourceRunIds,
  sql,
  CONVERSATION_INDEX_EXCLUDED_TYPES,
  controlReadError,
}: {
  readonly getThreadRecords: ReturnType<typeof makeProjectionRecords>["getThreadRecords"];
  readonly getForkSourceRunIds: ReturnType<typeof makeProjectionRecords>["getForkSourceRunIds"];
  readonly sql: SqlClient.SqlClient;
  readonly CONVERSATION_INDEX_EXCLUDED_TYPES: ReturnType<
    typeof makeProjectionSql
  >["CONVERSATION_INDEX_EXCLUDED_TYPES"];
  readonly controlReadError: ReturnType<typeof makeProjectionThreadReads>["controlReadError"];
}) => {
  // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
  const TIMELINE_INDEX_CACHE_LIMIT = 8;

  const timelineIndexes = new Map<
    string,
    { readonly sequence: number; readonly index: TimelineIndex }
  >();

  const readTimelineIndex: (
    threadId: ThreadId,
    seen: ReadonlySet<ThreadId>,
    includeAttempts?: boolean,
  ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readTimelineIndex",
  )(
    function* (threadId: ThreadId, seen: ReadonlySet<ThreadId>, includeAttempts = false) {
      const records = yield* getThreadRecords(threadId, ["runs", "attempts"]);
      const rows = yield* sql<{
        turn_item_id: string;
        run_id: string | null;
        node_id: string | null;
        parent_item_id: string | null;
        type: OrchestrationV2TurnItem["type"];
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
        created_by: "user" | "agent" | "system" | null;
        message_id: string | null;
        status: OrchestrationV2TurnItem["status"];
        ordinal: number;
        attempt_id: string | null;
        attempt_status: string | null;
      }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          ${includeAttempts ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includeAttempts ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        ${
          includeAttempts
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
      const runStatuses = new Map(records.runs.map((run) => [String(run.id), run.status]));
      const items: Array<TimelineIndexItem> = rows.map((row) => ({
        id: TurnItemId.make(row.turn_item_id),
        threadId,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
        parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
        type: row.type,
        status: row.status,
        ordinal: row.ordinal,
        runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
        attemptId: row.attempt_id,
        attemptStatus: row.attempt_status,
        ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        ...(row.created_by === null ? {} : { createdBy: row.created_by }),
        ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
      }));
      const local: Array<TimelineIndexRow> = items.map((item) => ({
        sourceThreadId: threadId,
        sourceItemId: item.id,
        visibility: "local",
        item,
      }));
      const isVisible = createOrchestrationV2TurnItemVisibility({
        runs: records.runs,
        attempts: records.attempts,
        items,
      });
      const visible = local.filter((row) => isVisible(row.item));
      const fork = inheritedRunFork(records.thread);
      if (fork === null || seen.has(fork.threadId))
        return { records, threadIds: [threadId], local, visible };
      const source = yield* readTimelineIndex(
        fork.threadId,
        new Set([...seen, threadId]),
        includeAttempts,
      );
      const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
      let inherited: Array<TimelineIndexRow> = [];
      if (sourceRun !== undefined) {
        const ordinals = forkMemberRunOrdinals(
          source.records.runs,
          yield* getForkSourceRunIds(threadId),
        );
        const isInheritedVisible = createInheritedTurnItemVisibility({
          runs: source.records.runs,
          attempts: source.records.attempts,
          items: source.local.map((row) => row.item),
        });
        inherited = [
          ...source.visible.filter(
            (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
          ),
          ...source.local.filter(
            (row) =>
              isInheritedVisible(row.item) &&
              isTurnItemAtOrBeforeRun({
                historyOrigin: source.records.thread.historyOrigin,
                itemRunId: row.item.runId,
                runOrdinalById: ordinals,
                sourceRunOrdinal: sourceRun.ordinal,
              }),
          ),
        ].map((row) => ({ ...row, visibility: "inherited" }));
      }
      const marker = makeForkMarkerTurnItem({
        targetProjection: records,
        sourceThreadId: fork.threadId,
        sourceRunId: fork.runId,
      });
      return {
        records,
        threadIds: [threadId, ...source.threadIds],
        local,
        visible: [
          ...inherited,
          {
            sourceThreadId: fork.threadId,
            sourceItemId: marker.id,
            visibility: "synthetic" as const,
            item: marker,
            synthetic: marker,
          },
          ...visible,
        ],
      };
    },
    (effect, threadId, _seen) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  // Every committed projection write appends a thread event, so the newest event across the
  // index's threads identifies its snapshot; apply also drops entries for replayed writes. Call
  // inside the read transaction. Without the index hint SQLite walks every newer V2 event.
  const latestThreadEventSequence = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
    sql<{ sequence: number }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2
        AND aggregate_kind = 'thread' AND stream_id IN ${sql.in(threadIds)}`.pipe(
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
    function* (threadId: ThreadId, includeAttempts: boolean) {
      const key = `${includeAttempts ? "work" : "plain"}:${threadId}`;
      const cached = timelineIndexes.get(key);
      const index =
        cached !== undefined &&
        (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
          ? cached.index
          : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
      const sequence =
        index === cached?.index
          ? cached.sequence
          : yield* latestThreadEventSequence(threadId, index.threadIds);
      timelineIndexes.delete(key);
      timelineIndexes.set(key, { sequence, index });
      const oldest = timelineIndexes.keys().next();
      if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
        timelineIndexes.delete(oldest.value);
      return index;
    },
  );

  /**
   * Index columns of the thread's own turn items that `where` selects, in timeline order. The
   * same columns as `readTimelineIndex`, which reads every row and stays as it is.
   */
  const readTimelineWindow = Effect.fn("ProjectionStore.readTimelineWindow")(function* (
    threadId: ThreadId,
    includePersistentOutput: boolean,
    where: Statement.Fragment,
    limit: Statement.Fragment = sql``,
  ) {
    const rows = yield* sql<{
      turn_item_id: string;
      run_id: string | null;
      node_id: string | null;
      parent_item_id: string | null;
      type: OrchestrationV2TurnItem["type"];
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
      created_by: "user" | "agent" | "system" | null;
      message_id: string | null;
      status: OrchestrationV2TurnItem["status"];
      ordinal: number;
      persistent_output: number;
      attempt_id: string | null;
      attempt_status: string | null;
      run_status: OrchestrationV2Run["status"] | null;
    }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          run.status AS run_status,
          ${includePersistentOutput ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includePersistentOutput ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        ${
          includePersistentOutput
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId} ${where}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC ${limit}`;
    return rows.map((row): TimelineIndexItem => ({
      id: TurnItemId.make(row.turn_item_id),
      threadId,
      runId: row.run_id === null ? null : RunId.make(row.run_id),
      nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
      parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
      type: row.type,
      status: row.status,
      ordinal: row.ordinal,
      runStatus: row.run_status ?? undefined,
      attemptId: row.attempt_id,
      attemptStatus: row.attempt_status,
      persistentOutput: row.persistent_output === 1,
      ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
      ...(row.created_by === null ? {} : { createdBy: row.created_by }),
      ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
    }));
  });

  const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    visibility: "local",
    item,
  });

  /**
   * Reads parts of a thread's own timeline without indexing all of it. Null when callers read
   * the full index instead: the thread shows fork ancestry, so its rows come from other threads,
   * or a full index of this snapshot is cached already.
   */
  const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
    threadId: ThreadId,
    includePersistentOutput = false,
  ) {
    // A read that only the full index can answer left it cached, and it answers faster than
    // a window. The key is the one `readSnapshotTimelineIndex` uses.
    const cached = timelineIndexes.get(`${includePersistentOutput ? "work" : "plain"}:${threadId}`);
    if (
      cached !== undefined &&
      (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
    )
      return null;
    // Checked in SQL, so a fork loads no runs and no thread here before the full index does.
    const ownRowsOnly = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND NOT (json_extract(payload_json, '$.forkedFrom.type') IS 'run'
            AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1)`;
    if (ownRowsOnly.length === 0) return null;
    const records = yield* getThreadRecords(threadId, []);
    if (inheritedRunFork(records.thread) !== null) return null;
    // Only these runs and attempts can hide rows, and their columns are all visibility reads.
    const [hidingRuns, superseded] = yield* Effect.all([
      sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
          SELECT run_id AS id, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND (status IN ('rolled_back', 'queued')
              OR (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL))`,
      sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
          SELECT run_id AS runId, root_node_id AS rootNodeId, status
          FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND status = 'superseded'`,
    ]);
    const stopRequests =
      superseded.length === 0
        ? []
        : yield* sql<{ run_id: string | null }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'`;
    const isVisible = createOrchestrationV2TurnItemVisibility({
      runs: hidingRuns,
      attempts: superseded,
      items: stopRequests.map((row) => ({
        type: "run_interrupt_request" as const,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: null,
      })),
    });
    // Only these runs can hide rows: every row of a rolled-back run, the queued turn of a
    // queued run or a cancelled one that never started, and the stop result of a replaced attempt.
    // So the hidden rows are found without reading the thread.
    const stoppedRuns = new Set(stopRequests.map((row) => row.run_id));
    const runsWithStatus = (...statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
      hidingRuns.flatMap((run) => (statuses.includes(run.status) ? [String(run.id)] : []));
    const rolledBack = runsWithStatus("rolled_back");
    const heldInput = runsWithStatus("queued", "cancelled");
    const steered = [...new Set(superseded.map((attempt) => String(attempt.runId)))].filter(
      (runId) => !stoppedRuns.has(runId) && !rolledBack.includes(runId),
    );
    type HiddenCandidate = {
      turn_item_id: string;
      run_id: string;
      node_id: string | null;
      type: OrchestrationV2TurnItem["type"];
      ordinal: number;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
    };
    const candidateColumns = sql`item.turn_item_id, item.run_id, item.node_id, item.type,
        item.ordinal, CASE WHEN item.type = 'user_message'
          THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent`;
    const [rolledBackRows, conversationRows] = yield* Effect.all([
      rolledBack.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM json_each(${encodeIdList(rolledBack)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                ON item.thread_id = ${threadId} AND item.run_id = wanted.value`,
      // The conversation index holds the type and run of these rows, so only the matches are
      // fetched. Through the run index, every row of each such run would be.
      heldInput.length + steered.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
              WHERE item.thread_id = ${threadId}
                AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                AND ((item.type = 'user_message'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)})))
                  OR (item.type = 'run_interrupt_result'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))))`,
    ]);
    const hidden = [...rolledBackRows, ...conversationRows].filter(
      (row) =>
        !isVisible({
          type: row.type,
          runId: RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        }),
    );
    /** Counts the visible rows that sort before the given ordinal and item id. */
    const visibleBefore = Effect.fn("ProjectionStore.countVisibleTimelineRows")(function* (
      ordinal: number,
      itemId = "",
    ) {
      const rows = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
      const hiddenBefore = hidden.filter(
        (row) =>
          row.ordinal < ordinal ||
          (row.ordinal === ordinal &&
            Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
      );
      return (rows[0]?.count ?? 0) - hiddenBefore.length;
    });
    return {
      records,
      isVisible,
      hidden,
      visibleBefore,
      read: (where: Statement.Fragment, limit?: Statement.Fragment) =>
        readTimelineWindow(threadId, includePersistentOutput, where, limit),
    };
  });

  type LocalTimeline = NonNullable<Effect.Success<ReturnType<typeof openLocalTimeline>>>;

  /** True when a visible user turn starts before the ordinal. Reads the nearest user messages. */
  const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
    sql<{
      run_id: string | null;
      node_id: string | null;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]>;
    }>`
        SELECT item.run_id, item.node_id,
          json_extract(item.payload_json, '$.inputIntent') AS input_intent
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE item.thread_id = ${local.records.thread.id} AND item.type = 'user_message'
          AND item.ordinal < ${ordinal}
          AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
        ORDER BY item.ordinal DESC, item.turn_item_id DESC
        LIMIT ${local.hidden.length + 1}`.pipe(
      Effect.map((rows) =>
        rows.some((row) =>
          local.isVisible({
            type: "user_message",
            runId: row.run_id === null ? null : RunId.make(row.run_id),
            nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
            inputIntent: row.input_intent,
          }),
        ),
      ),
    );

  /**
   * A notification starts a turn only as its run's first input. For each run whose first input
   * in `rows` is a notification, this finds whether an input row sits before the ordinal.
   */
  const runsStartedBefore = Effect.fn("ProjectionStore.runsStartedBefore")(function* (
    local: LocalTimeline,
    ordinal: number,
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    const seen = new Set<string>();
    const unknown = new Set<string>();
    for (const { item } of rows) {
      if (item.runId === null) continue;
      if (item.type !== "user_message" && item.type !== "notification") continue;
      if (item.type === "notification" && !seen.has(item.runId)) unknown.add(item.runId);
      seen.add(item.runId);
    }
    if (unknown.size === 0) return new Set<string>();
    const counts = yield* sql<{ run_id: string; inputs: number }>`
        SELECT wanted.value AS run_id, (
          SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS input
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          WHERE input.thread_id = ${local.records.thread.id}
            AND input.ordinal >= (
              SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
              WHERE run_id = wanted.value
            )
            AND input.ordinal < ${ordinal}
            AND input.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
            AND input.type IN ('user_message', 'notification')
            AND input.run_id = wanted.value
        ) AS inputs
        FROM json_each(${encodeIdList([...unknown])}) AS wanted`;
    const isHiddenInput = (row: LocalTimeline["hidden"][number], runId: string) =>
      row.run_id === runId &&
      row.ordinal < ordinal &&
      (row.type === "user_message" || row.type === "notification");
    return new Set(
      counts.flatMap((row) =>
        row.inputs > local.hidden.filter((hidden) => isHiddenInput(hidden, row.run_id)).length
          ? [row.run_id]
          : [],
      ),
    );
  });

  /**
   * Selects an older history page from the rows near its cursor. The window grows until the
   * page ends inside rows whose inputs are all known, so `select` gives the page it gives on
   * the full index. Null when the cursor names no visible row, which needs the full index.
   */
  const selectHistoryPageInWindow = Effect.fn("ProjectionStore.selectHistoryPageInWindow")(
    function* <
      Selection extends {
        readonly page: SelectTimelinePageResult<IndexedTimelineRow>;
        readonly historyItems: ReadonlyArray<IndexedTimelineRow>;
      },
    >(
      local: LocalTimeline,
      input: {
        readonly cursor: string;
        readonly throughEntryId: string | undefined;
        readonly workMode: "deferred" | "work" | undefined;
      },
      select: (
        indexed: ReadonlyArray<IndexedTimelineRow>,
        prefix?: ThreadHistoryPrefix,
      ) => Effect.Effect<Selection, ProjectionStoreV2Error>,
    ) {
      const threadId = local.records.thread.id;
      const decoded = Result.try(() => decodeThreadHistoryCursor(input.cursor));
      if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
      const cursor = decoded.success;
      // Looked up by key alone: with the thread in the query, SQLite scans the thread's index.
      const ends = (yield* sql<{ turn_item_id: string; thread_id: string; ordinal: number }>`
          SELECT turn_item_id, thread_id, ordinal FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN (${cursor.si}, ${input.throughEntryId ?? cursor.si})`).filter(
        (row) => row.thread_id === threadId,
      );
      const upper = ends.find((row) => row.turn_item_id === cursor.si)?.ordinal;
      if (upper === undefined) return null;
      /* Runs for each window this operation tries; the operation owns the span. */
      const indexFrom = Effect.fnUntraced(function* (
        items: ReadonlyArray<TimelineIndexItem>,
        from: number | null,
      ) {
        const base = from === null ? 0 : yield* local.visibleBefore(from);
        return items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
          ...localTimelineRow(item),
          position: base + offset,
          canonicalPosition: base + offset,
        }));
      });
      const isCursorRow = (row: TimelineIndexRow) => row.sourceItemId === cursor.si;
      // The ordinals come from the stop request index, so this does not walk the thread.
      const interruptRequests = local
        .read(
          sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request')`,
        )
        .pipe(Effect.flatMap((items) => indexFrom(items, null)));

      if (input.workMode === "work") {
        // A work group lies between its first row and the cursor, so that range is the read.
        const lower = ends.find((row) => row.turn_item_id === input.throughEntryId)?.ordinal;
        if (lower === undefined) return null;
        const indexed = yield* indexFrom(
          yield* local.read(sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`),
          lower,
        );
        if (!indexed.some(isCursorRow)) return null;
        if (!indexed.some((row) => row.sourceItemId === input.throughEntryId)) return null;
        return {
          indexed,
          selection: yield* select(indexed),
          olderUserTurn: olderUserTurn(local, lower),
          interruptRequests,
        };
      }

      const rowsBelow = (ordinal: number, count: number) =>
        sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal < ${ordinal}
            ORDER BY ordinal DESC LIMIT 1 OFFSET ${count - 1}`.pipe(
          Effect.map((rows) => rows[0]?.ordinal ?? null),
        );
      // `trusted` is the lowest ordinal the page may reach. `lower` can sit below it, because
      // a run that folds work is read whole.
      let step = THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT;
      let trusted = yield* rowsBelow(upper, step);
      let lower = trusted;
      let higher = upper;
      let items = yield* local.read(
        lower === null
          ? sql`AND item.ordinal <= ${upper}`
          : sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`,
      );
      const wholeRuns = new Set<string>();
      while (true) {
        if (input.workMode === "deferred") {
          // Folding needs every row of a run: its stop and error rows, and its group sizes.
          const folding = new Set<string>();
          for (const item of items) {
            if (item.runId === null || wholeRuns.has(item.runId)) continue;
            if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
            if (isFoldableWorkItem(item) && local.isVisible(item)) folding.add(item.runId);
          }
          if (folding.size > 0) {
            const runs = encodeIdList([...folding]);
            const [extent] = yield* sql<{ lower: number; higher: number }>`
                SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                  SELECT
                    (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS lower,
                    (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS higher
                  FROM json_each(${runs}) AS wanted
                ) AS run`;
            if (extent !== undefined && lower !== null && extent.lower < lower) {
              const below = yield* local.read(
                sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
              );
              items = below.concat(items);
              lower = extent.lower;
            }
            if (extent !== undefined && extent.higher > higher) {
              const newer = yield* local.read(
                sql`AND item.ordinal > ${higher} AND item.ordinal <= ${extent.higher}`,
              );
              items = items.concat(newer);
              higher = extent.higher;
            }
            for (const runId of folding) wholeRuns.add(runId);
          }
        }
        const indexed = yield* indexFrom(items, lower);
        const end = indexed.findIndex(isCursorRow);
        if (end < 0) return null;
        const older = lower === null ? Effect.succeed(false) : olderUserTurn(local, lower);
        const prefix: ThreadHistoryPrefix | undefined =
          lower === null
            ? undefined
            : {
                hasUserTurn: indexed.slice(0, end).some((row) => isThreadHistoryUserTurn(row.item))
                  ? false
                  : yield* older,
                startedRuns: yield* runsStartedBefore(local, lower, indexed),
              };
        const selection = yield* select(indexed, prefix);
        // Without its row the cursor falls back to a position, which only the full index has.
        if (!selection.historyItems.some(isCursorRow)) return null;
        const oldest = selection.page.oldestScanned;
        if (
          lower === null ||
          (trusted !== null &&
            oldest !== undefined &&
            oldest !== selection.historyItems[0] &&
            oldest.item.ordinal >= trusted)
        ) {
          return { indexed, selection, olderUserTurn: older, interruptRequests };
        }
        step *= 2;
        trusted = trusted === null ? null : yield* rowsBelow(trusted, step);
        if (trusted === null || trusted < lower) {
          const below = yield* local.read(
            trusted === null
              ? sql`AND item.ordinal < ${lower}`
              : sql`AND item.ordinal >= ${trusted} AND item.ordinal < ${lower}`,
          );
          items = below.concat(items);
          lower = trusted;
        }
      }
    },
  );

  const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
    threadId,
    cursor,
    throughEntryId,
    conversationOnly,
    workMode,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const withWork = workMode !== undefined;
          // A jump to a target entry selects from the whole index.
          const local =
            (workMode === "work") === (throughEntryId !== undefined)
              ? yield* openLocalTimeline(threadId, withWork)
              : null;
          const full = local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
          if ((local ?? full)?.records.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const revisions = yield* sql<{
            sequence: number;
          }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
          FROM orchestration_events WHERE application_event_version = 2
          AND aggregate_kind = 'thread' AND stream_id = ${threadId}`;
          const snapshotSequence = revisions[0]?.sequence ?? 0;
          const select = (
            indexed: ReadonlyArray<IndexedTimelineRow>,
            prefix?: ThreadHistoryPrefix,
          ) =>
            Effect.try({
              try: () => {
                const historyItems =
                  workMode === "deferred" ? deferWorkHistoryRows(indexed) : indexed;
                const policy = olderHistoryPagePolicy({ items: indexed, cursor, throughEntryId });
                // Folding can hide the cursor's row: a snapshot folds no work in a thread with no
                // user turn. The page then ends at the first row kept from the cursor on.
                const cursorRow =
                  indexed[findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor))];
                const end =
                  cursorRow === undefined
                    ? -1
                    : historyItems.findIndex(
                        (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                      );
                const page =
                  workMode === "work"
                    ? selectDeferredWorkPage({
                        items: indexed,
                        cursor,
                        throughEntryId,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                      })
                    : selectHistoryPageFromCursor({
                        items: historyItems,
                        cursor,
                        exclusiveEndIndex: end === -1 ? historyItems.length : end,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                        policy,
                        prefix,
                      });
                return { policy, page, historyItems };
              },
              catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
            });
          const window =
            local === null
              ? null
              : yield* selectHistoryPageInWindow(
                  local,
                  { cursor, throughEntryId, workMode },
                  select,
                );
          const whole = Effect.gen(function* () {
            const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
            const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
              ...row,
              position,
              canonicalPosition: position,
            }));
            let selection = yield* select(indexed);
            // The full index does not say which rows hold inline output: finding it scans
            // payloads, which costs a whole long thread several seconds. Scan only the runs
            // the page spans, then select again with what they hold.
            const scannedRuns = new Set<string>();
            const persistentOutputs = new Set<string>();
            // Rows hidden in a work group move the page, so the scan always reaches the
            // cursor's own row, or the row its stale position falls back to.
            const cursorPosition =
              workMode === undefined
                ? -1
                : Math.min(
                    findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor)),
                    indexed.length - 1,
                  );
            while (workMode !== undefined) {
              const { page } = selection;
              const span = [...page.items.slice(0, 1), ...page.items.slice(-1)].map(
                (row) => row.canonicalPosition,
              );
              if (cursorPosition >= 0) span.push(cursorPosition);
              if (span.length === 0) break;
              const runs = new Map(
                // A work page holds rows of one run, which can be the rows that have no run.
                (workMode === "work"
                  ? page.items.slice(0, 1)
                  : indexed.slice(Math.min(...span), Math.max(...span) + 1)
                ).flatMap(({ sourceThreadId, item }) =>
                  (workMode === "work" ||
                    (item.runId !== null &&
                      (item.runStatus === "completed" || item.attemptStatus === "superseded"))) &&
                  !scannedRuns.has(`${sourceThreadId}:${item.runId}`)
                    ? [
                        [
                          `${sourceThreadId}:${item.runId}`,
                          { threadId: sourceThreadId, id: item.runId },
                        ] as const,
                      ]
                    : [],
                ),
              );
              if (runs.size === 0) break;
              for (const run of runs.keys()) scannedRuns.add(run);
              const found = yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM json_each(${yield* encodeTimelineSources([...runs.values()])}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.run_id IS json_extract(wanted.value, '$.id')
          WHERE item.status = 'completed' AND item.inline_work_output = 1`;
              if (found.length === 0) break;
              for (const row of found)
                persistentOutputs.add(`${row.thread_id}:${row.turn_item_id}`);
              selection = yield* select(
                indexed.map((row) =>
                  persistentOutputs.has(`${row.sourceThreadId}:${row.sourceItemId}`)
                    ? { ...row, item: { ...row.item, persistentOutput: true } }
                    : row,
                ),
              );
            }
            return {
              indexed,
              selection,
              olderUserTurn: Effect.succeed(false),
              interruptRequests: Effect.succeed(indexed),
            };
          });
          const { indexed, selection, olderUserTurn, interruptRequests } = window ?? (yield* whole);
          const { page } = selection;
          const policy = workMode === "work" ? THREAD_HISTORY_PAGE_POLICY : selection.policy;
          const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
          const hasUserTurns =
            conversationOnly === true &&
            (indexed.some(
              (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
            ) ||
              (yield* olderUserTurn));
          const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
            rows: ReadonlyArray<IndexedTimelineRow>,
          ) {
            if (rows.length === 0) return [];
            const sources = yield* encodeTimelineSources(
              rows
                .filter((row) => !row.synthetic)
                .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
            );
            const payloads = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              payload_json: string;
            }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
            const byIdentity = new Map(
              payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
            );
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                const item =
                  row.synthetic ??
                  (payload === undefined
                    ? yield* new ProjectionStoreReadError({ threadId })
                    : yield* decodeTurnItemPayload(payload));
                return {
                  position: row.canonicalPosition,
                  visibility: row.visibility,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  item: projectTurnItemForWire(
                    row.item.deferredWork === undefined
                      ? item
                      : { ...item, deferredWork: row.item.deferredWork },
                  ),
                };
              }),
            );
          });
          const items = yield* materialize(
            hasUserTurns
              ? page.items.filter((row) => isConversationHistoryItem(row.item))
              : page.items,
          );
          const bounded = selectRecentTimelineWindow({ items, snapshotSequence, policy });
          const requests =
            workMode === "work"
              ? []
              : yield* materialize(
                  missingInterruptRequests(
                    bounded.items.some((row) => row.item.type === "run_interrupt_result")
                      ? yield* interruptRequests
                      : [],
                    bounded.items,
                  ),
                );
          const pageItems = [...requests, ...bounded.items].map((row, position) => ({
            ...row,
            position,
          }));
          const rows = conversationOnly
            ? pageItems.filter((row) => isConversationHistoryItem(row.item))
            : pageItems;
          // A bounded snapshot keeps only recent or active subagents.
          const subagentIds = rows.flatMap(({ sourceThreadId, item }) =>
            item.type === "subagent" && sourceThreadId === threadId ? [item.subagentId] : [],
          );
          const subagents =
            subagentIds.length === 0
              ? []
              : yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          return {
            snapshotSequence,
            items: rows,
            nextCursor: bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor,
            hasMoreHistory: bounded.hasMoreHistory || page.hasMoreHistory,
            ...(subagents.length === 0 ? {} : { subagents }),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  /**
   * The rows `getTimelinePage` matches, cut after the first `limit + 1`, with their positions
   * in the full visible index. Reads only the rows from the start position to the page end.
   */
  const matchLocalTimelineRows = Effect.fn("ProjectionStore.matchLocalTimelineRows")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
    totalItems: number,
  ) {
    const threadId = local.records.thread.id;
    if (options.itemId !== undefined) {
      const found = (yield* local.read(sql`AND item.turn_item_id = ${options.itemId}`)).filter(
        local.isVisible,
      );
      const matching = yield* Effect.forEach(found, (item) =>
        local
          .visibleBefore(item.ordinal, item.id)
          .pipe(Effect.map((position) => ({ ...localTimelineRow(item), position }))),
      );
      return { matching, totalItems, hasEarlier: false };
    }
    const afterPosition = options.afterPosition ?? -1;
    const firstPosition = Math.max(afterPosition + 1, 0);
    // The row at this raw offset sorts at or before the first wanted row: hidden rows only
    // push visible rows to later offsets.
    const starts = yield* sql<{ ordinal: number }>`
        SELECT ordinal FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
        ORDER BY ordinal ASC, turn_item_id ASC LIMIT 1 OFFSET ${firstPosition}`;
    const start = starts[0]?.ordinal;
    if (start === undefined) return { matching: [], totalItems, hasEarlier: false };
    const base = yield* local.visibleBefore(start);
    const hiddenAfter = local.hidden.filter((row) => row.ordinal >= start).length;
    const messagesOnly = options.view !== "activity";
    const candidates = (yield* local.read(
      messagesOnly
        ? sql`AND item.ordinal >= ${start}
              AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`
        : sql`AND item.ordinal >= ${start}`,
      sql`LIMIT ${firstPosition - base + Math.min(options.limit, totalItems) + 1 + hiddenAfter}`,
    )).filter(local.isVisible);
    const positions = new Map<string, number>();
    const last = candidates.at(-1);
    if (messagesOnly && last !== undefined) {
      const hiddenIds = new Set(local.hidden.map((row) => row.turn_item_id));
      const span = yield* sql<{ turn_item_id: string }>`
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND ordinal >= ${start} AND ordinal <= ${last.ordinal}
          ORDER BY ordinal ASC, turn_item_id ASC`;
      for (const row of span) {
        if (!hiddenIds.has(row.turn_item_id))
          positions.set(row.turn_item_id, base + positions.size);
      }
    }
    const rows = candidates.map((item, offset) => ({
      ...localTimelineRow(item),
      position: messagesOnly ? (positions.get(item.id) ?? -1) : base + offset,
    }));
    const matching = rows.filter((row) => row.position > afterPosition);
    // At most `hidden.length` of the first matches before the start are hidden.
    const hasEarlier =
      matching.length < rows.length ||
      (base > 0 &&
        (!messagesOnly ||
          (yield* local.read(
            sql`AND item.ordinal < ${start}
                AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`,
            sql`LIMIT ${local.hidden.length + 1}`,
          )).some(local.isVisible)));
    return { matching, totalItems, hasEarlier };
  });

  /**
   * A `getTimelinePage` page from `matchLocalTimelineRows`. A backward page reads forward from
   * ever earlier starts until it holds `limit` matches or reaches `afterPosition`.
   */
  const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
  ) {
    const totals = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${local.records.thread.id}`;
    const totalItems = (totals[0]?.count ?? 0) - local.hidden.length;
    if (options.beforePosition === undefined || options.itemId !== undefined) {
      const { matching, hasEarlier } = yield* matchLocalTimelineRows(local, options, totalItems);
      return {
        page: matching.slice(0, options.limit),
        totalItems,
        hasMore: matching.length > options.limit,
        hasEarlier,
      };
    }
    const afterPosition = options.afterPosition ?? -1;
    const end = Math.min(options.beforePosition, totalItems);
    let span = Math.max(options.limit, 1);
    while (true) {
      // The `span` positions before `end` hold at most `span` matches, so a forward read of
      // `span + 1` from the start holds all of them and shows whether any follow.
      const from = Math.max(afterPosition, end - span - 1);
      const read = yield* matchLocalTimelineRows(
        local,
        { ...options, afterPosition: from, limit: span },
        totalItems,
      );
      const before = read.matching.filter((row) => row.position < end);
      if (before.length >= options.limit || from === afterPosition) {
        const page = before.slice(Math.max(0, before.length - options.limit));
        return {
          page,
          totalItems,
          hasMore: read.matching.length > before.length,
          hasEarlier: read.hasEarlier || before.length > page.length,
        };
      }
      span *= 2;
    }
  });

  const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const local =
            options.attachmentId === undefined &&
            Number.isSafeInteger(options.limit) &&
            options.limit >= 0 &&
            Number.isSafeInteger(options.afterPosition ?? -1) &&
            (options.beforePosition === undefined ||
              options.beforePosition === Number.POSITIVE_INFINITY ||
              Number.isSafeInteger(options.beforePosition))
              ? yield* openLocalTimeline(threadId)
              : null;
          const whole = Effect.gen(function* () {
            const index = yield* readSnapshotTimelineIndex(threadId, false);
            const attachmentOwners =
              options.attachmentId === undefined
                ? undefined
                : new Set(
                    (yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM orchestration_v2_projection_turn_items AS item,
            json_each(item.payload_json, '$.attachments') AS attachment
          WHERE item.thread_id IN ${sql.in([...new Set(index.visible.map((row) => row.sourceThreadId))])}
            AND item.type = 'user_message'
            AND json_extract(attachment.value, '$.id') = ${options.attachmentId}`).map(
                      (row) => `${row.thread_id}:${row.turn_item_id}`,
                    ),
                  );
            const inView = index.visible
              .map((row, position) => ({ ...row, position }))
              .filter((row) =>
                options.itemId === undefined
                  ? options.view === "activity" ||
                    ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
                  : row.sourceItemId === options.itemId,
              )
              .filter(
                (row) => attachmentOwners?.has(`${row.sourceThreadId}:${row.sourceItemId}`) ?? true,
              );
            const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
            const matching =
              options.itemId === undefined
                ? inView.filter(
                    (row) => row.position > (options.afterPosition ?? -1) && row.position < before,
                  )
                : inView;
            const page =
              options.beforePosition === undefined
                ? matching.slice(0, options.limit)
                : matching.slice(Math.max(0, matching.length - options.limit));
            const pageStart = page[0]?.position ?? (options.afterPosition ?? -1) + 1;
            return {
              page,
              totalItems: index.visible.length,
              hasMore:
                options.beforePosition === undefined
                  ? matching.length > page.length
                  : (inView.at(-1)?.position ?? -1) >= before,
              hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
            };
          });
          const { page, totalItems, hasMore, hasEarlier } =
            local === null ? yield* whole : yield* readLocalTimelinePage(local, options);
          const sources = yield* encodeTimelineSources(
            page
              .filter((row) => row.synthetic === undefined)
              .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
          );
          const payloads = yield* sql<{
            thread_id: string;
            turn_item_id: string;
            payload_json: string;
          }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
          const byIdentity = new Map(
            payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
          );
          const items = yield* Effect.forEach(page, (row) =>
            Effect.gen(function* () {
              if (row.synthetic !== undefined)
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item: row.synthetic,
                };
              const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
              if (payload === undefined)
                return yield* new ProjectionStoreReadError({
                  threadId,
                  cause: "Timeline item disappeared during snapshot",
                });
              const item = yield* decodeTurnItemPayload(payload).pipe(
                Effect.mapError(
                  (cause) => new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                ),
              );
              return {
                position: row.position,
                sourceThreadId: row.sourceThreadId,
                sourceItemId: row.sourceItemId,
                visibility: row.visibility,
                item,
              };
            }),
          );
          return { items, totalItems, hasMore, hasEarlier };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  return { timelineIndexes, readTimelineIndex, getThreadHistoryPage, getTimelinePage };
};
