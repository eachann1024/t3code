import {
  DEFAULT_BOT_STALE_AFTER_DAYS,
  DEFAULT_BOT_STALE_ITEMS,
  decodeBotPatrolSettings,
  decodeBotStaleAfterDays,
  decodeBotStaleItemsSettings,
  decodeBotTidySettings,
  decodeBotWrapUpSettings,
  type BotStaleItemsSettings,
  type BotWrapUpSettings,
  type ModelSelection,
  type OrchestrationV2LinkOrigin,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { isProtectedMemoryLine } from "./BotHome.ts";
import * as BotVault from "./BotVault.ts";
import type {
  BotAvatarSpec,
  BotCollabEventRecord,
  BotCollabSnapshot,
  BotGateRecord,
  BotGateStatus,
  BotItemAssigneeType,
  BotItemOrigin,
  BotItemRecord,
  BotItemState,
  BotMemoryBatchRecord,
  BotMemoryChangeItem,
  BotMemoryKind,
  BotMemoryLineRecord,
  BotMemorySource,
  BotOutboxKind,
  BotOutboxRecord,
  BotOutboxStatus,
  BotOwnedThreadKind,
  BotPatrolSettings,
  BotPeerRequestKind,
  BotPeerRequestRecord,
  BotPeerRequestStatus,
  BotQuestionRecord,
  BotRecord,
  BotRunRecord,
  BotRunStatus,
  BotStaleAfterDays,
  BotTaskMergeStage,
  BotTaskMergeState,
  BotTaskQueue,
  BotTaskRecord,
  BotTaskStatus,
  BotTaskTarget,
  BotTidySettings,
  BotTimelineRecord,
  BotTimelineRecordKind,
} from "./types.ts";

interface RawBotRow {
  readonly id: string;
  readonly name: string;
  readonly avatar_json: string;
  readonly description: string;
  readonly instructions: string;
  readonly project_id: string;
  readonly home_thread_id: string;
  readonly home_dir: string;
  readonly tidy_json: string;
  readonly patrol_json: string;
  readonly worker_model_json: string | null;
  readonly stale_after_days: number | null;
  readonly stale_items_on?: number | null | undefined;
  readonly wrap_up_json?: string | null | undefined;
  readonly next_item_number: number;
  readonly paused: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

interface RawItemRow {
  readonly id: string;
  readonly bot_id: string;
  readonly number: number;
  readonly title: string;
  readonly origin: BotItemOrigin;
  readonly origin_detail: string | null;
  readonly source_bot_id: string | null;
  readonly assignee_type: BotItemAssigneeType;
  readonly assignee_label: string | null;
  readonly worker_task_id: string | null;
  readonly worker_task_ids_json?: string | null;
  readonly auto_close?: number | null;
  readonly state: BotItemState;
  readonly waiting_reason: string | null;
  readonly close_note: string | null;
  readonly last_moved_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

interface RawMemoryLineRow {
  readonly id: string;
  readonly bot_id: string;
  readonly kind: BotMemoryKind;
  readonly topic: string | null;
  readonly topic_title: string | null;
  readonly text: string;
  readonly date: string | null;
  readonly source: BotMemorySource;
  readonly protected_rule: number;
  readonly source_quote: string | null;
  readonly batch_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly archive_reason: string | null;
  readonly archived_from_text: string | null;
}

interface RawMemoryBatchRow {
  readonly id: string;
  readonly bot_id: string;
  readonly source: BotMemoryBatchRecord["source"];
  readonly summary: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly message_id: string | null;
  readonly changes_json: string;
  readonly undone_by_batch_id: string | null;
  readonly reverts_batch_id: string | null;
  readonly created_at: string;
}

interface RawPeerRequestRow {
  readonly id: string;
  readonly kind: BotPeerRequestKind;
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly from_thread_id: string;
  readonly to_thread_id: string;
  readonly title: string;
  readonly body: string;
  readonly status: BotPeerRequestStatus;
  readonly reply: string | null;
  readonly refusal_reason: string | null;
  readonly item_id: string | null;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

interface RawTimelineRow {
  readonly id: string;
  readonly bot_id: string;
  readonly thread_id: string;
  readonly kind: BotTimelineRecordKind;
  readonly anchor_run_id: string | null;
  readonly anchor_message_id: string | null;
  readonly title: string;
  readonly detail: string | null;
  readonly secondary_detail: string | null;
  readonly status: string;
  readonly no_action_needed: number;
  readonly related_task_id: string | null;
  readonly related_peer_bot_id: string | null;
  readonly related_peer_request_id: string | null;
  readonly related_batch_id: string | null;
  readonly related_thread_id?: string | null;
  readonly looked_at: number | null;
  readonly found: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawOwnedThreadRow {
  readonly thread_id: string;
  readonly bot_id: string;
  readonly kind: BotOwnedThreadKind;
}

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
  readonly repo_path: string | null;
  readonly target_branch: string | null;
  readonly scope_json: string | null;
  readonly merge_state: BotTaskMergeState | null;
  readonly merge_note: string | null;
  readonly merge_attempts: number | null;
  readonly merged_commit_sha?: string | null;
  readonly pre_commit_exit_code?: number | null;
  readonly repo_key?: string | null;
  readonly merge_stage?: BotTaskMergeStage | null;
  readonly merge_expected_tip?: string | null;
  readonly merge_verified_sha?: string | null;
  readonly merge_blocked_since?: string | null;
  readonly merge_retry_at?: string | null;
  readonly merge_blocked_count?: number | null;
  readonly model_fallback_count?: number | null;
  readonly model_fallback_from?: string | null;
  readonly model_fallback_reason?: string | null;
  readonly target_reason?: string | null;
  readonly queue_json: string | null;
  readonly sort_order?: number | null;
  readonly needs_coordinator?: number | null;
  readonly needs_coordinator_reason?: string | null;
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

/** The answer T3 records for a question still open when its worker finishes. */
export const SETTLED_BEFORE_REPLY_ANSWER = "[worker settled before reply]";
/** Archive reason of a Bot memory line its owner has not confirmed yet. */
export const MEMORY_SUGGESTED_REASON = "Suggested";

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

/** What a dispatch batch writes onto an Item, in the same transaction that creates its tasks. */
export interface DispatchItemLink {
  readonly botId: string;
  readonly itemId: string;
  /** The batch's new tasks that work on the Item. */
  readonly taskIds: ReadonlyArray<string>;
  /** The task the Item shows as its worker once these are linked. */
  readonly workerTaskId: string;
  readonly assigneeLabel: string;
  readonly autoClose: boolean;
}

export interface DispatchBatchResult {
  /** Set when an Item could not take its tasks; nothing was written then. */
  readonly rejected: {
    readonly itemId: string;
    readonly reason: "not_found" | "closed";
  } | null;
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

function decodeBot(row: RawBotRow): BotRecord {
  const staleItems: BotStaleItemsSettings =
    row.stale_items_on === null || row.stale_items_on === undefined
      ? decodeBotStaleItemsSettings(undefined, row.stale_after_days)
      : {
          on: row.stale_items_on === 1,
          days: decodeBotStaleAfterDays(row.stale_after_days) ?? DEFAULT_BOT_STALE_AFTER_DAYS,
        };
  return {
    id: row.id,
    name: row.name,
    avatar: parseJson<BotAvatarSpec>(row.avatar_json, { color: "indigo" }),
    description: row.description,
    instructions: row.instructions,
    projectId: row.project_id,
    homeThreadId: row.home_thread_id,
    homeDir: row.home_dir,
    tidy: decodeBotTidySettings(parseJson<unknown>(row.tidy_json, {})),
    patrol: decodeBotPatrolSettings(parseJson<unknown>(row.patrol_json, {})),
    workerModelSelection: parseJson<ModelSelection | null>(row.worker_model_json, null),
    staleAfterDays: staleItems.on ? staleItems.days : null,
    staleItems,
    wrapUp: decodeBotWrapUpSettings(parseJson<unknown>(row.wrap_up_json, {})),
    nextItemNumber: row.next_item_number ?? 1,
    paused: row.paused === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function decodeItem(row: RawItemRow): BotItemRecord {
  const parsedIds = parseJson<string[]>(row.worker_task_ids_json ?? null, []);
  const workerTaskIds =
    parsedIds.length > 0
      ? [...new Set(parsedIds)]
      : row.worker_task_id !== null
        ? [row.worker_task_id]
        : [];
  return {
    id: row.id,
    botId: row.bot_id,
    number: row.number,
    title: row.title,
    origin: row.origin,
    originDetail: row.origin_detail,
    sourceBotId: row.source_bot_id,
    assigneeType: row.assignee_type,
    assigneeLabel: row.assignee_label,
    workerTaskId: row.worker_task_id,
    workerTaskIds,
    autoClose: row.auto_close === 1 ? true : undefined,
    state: row.state,
    waitingReason: row.waiting_reason,
    closeNote: row.close_note,
    lastMovedAt: row.last_moved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

function decodeMemoryLine(row: RawMemoryLineRow): BotMemoryLineRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    kind: row.kind,
    topic: row.topic,
    topicTitle: row.topic_title,
    text: row.text,
    date: row.date,
    source: row.source,
    protectedRule: row.protected_rule === 1,
    sourceQuote: row.source_quote,
    batchId: row.batch_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    archiveReason: row.archive_reason,
    archivedFromText: row.archived_from_text,
  };
}

function decodeMemoryBatch(row: RawMemoryBatchRow): BotMemoryBatchRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    source: row.source,
    summary: row.summary,
    threadId: row.thread_id,
    runId: row.run_id,
    messageId: row.message_id,
    changes: parseJson<ReadonlyArray<BotMemoryChangeItem>>(row.changes_json, []),
    undoneByBatchId: row.undone_by_batch_id,
    revertsBatchId: row.reverts_batch_id,
    createdAt: row.created_at,
  };
}

function decodePeerRequest(row: RawPeerRequestRow): BotPeerRequestRecord {
  return {
    id: row.id,
    kind: row.kind,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    fromThreadId: row.from_thread_id,
    toThreadId: row.to_thread_id,
    title: row.title,
    body: row.body,
    status: row.status,
    reply: row.reply,
    refusalReason: row.refusal_reason,
    itemId: row.item_id,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function decodeTimeline(row: RawTimelineRow): BotTimelineRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    threadId: row.thread_id,
    kind: row.kind,
    anchorRunId: row.anchor_run_id,
    anchorMessageId: row.anchor_message_id,
    title: row.title,
    detail: row.detail,
    secondaryDetail: row.secondary_detail,
    status: row.status,
    noActionNeeded: row.no_action_needed === 1,
    relatedTaskId: row.related_task_id,
    relatedPeerBotId: row.related_peer_bot_id,
    relatedPeerRequestId: row.related_peer_request_id,
    relatedBatchId: row.related_batch_id,
    relatedThreadId: row.related_thread_id ?? null,
    lookedAt: row.looked_at,
    found: row.found,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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
    repoPath: row.repo_path ?? null,
    targetBranch: row.target_branch ?? null,
    scope: parseJson<string[]>(row.scope_json, []),
    mergeState: row.merge_state ?? null,
    mergeNote: row.merge_note ?? null,
    mergeAttempts: row.merge_attempts ?? 0,
    mergedCommitSha: row.merged_commit_sha ?? null,
    preCommitExitCode: row.pre_commit_exit_code ?? null,
    repoKey: row.repo_key ?? null,
    mergeStage: row.merge_stage ?? null,
    mergeExpectedTip: row.merge_expected_tip ?? null,
    mergeVerifiedSha: row.merge_verified_sha ?? null,
    mergeBlockedSince: row.merge_blocked_since ?? null,
    mergeRetryAt: row.merge_retry_at ?? null,
    mergeBlockedCount: row.merge_blocked_count ?? 0,
    modelFallbackCount: row.model_fallback_count ?? 0,
    modelFallbackFrom: row.model_fallback_from ?? null,
    modelFallbackReason: row.model_fallback_reason ?? null,
    targetReason: row.target_reason ?? null,
    queue: parseJson<BotTaskQueue | null>(row.queue_json, null),
    sortOrder: row.sort_order ?? 0,
    needsCoordinator: row.needs_coordinator === 1,
    needsCoordinatorReason: row.needs_coordinator_reason ?? null,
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
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotRecord>>;
    readonly getBot: (botId: string) => Effect.Effect<BotRecord | null>;
    readonly getBotByHomeThread: (homeThreadId: string) => Effect.Effect<BotRecord | null>;
    readonly insertBot: (bot: BotRecord) => Effect.Effect<BotRecord>;
    readonly updateBot: (input: {
      readonly botId: string;
      readonly name?: string | undefined;
      readonly avatar?: BotAvatarSpec | undefined;
      readonly description?: string | undefined;
      readonly instructions?: string | undefined;
      readonly projectId?: string | undefined;
      readonly homeThreadId?: string | undefined;
      readonly homeDir?: string | undefined;
      readonly tidy?: BotTidySettings | undefined;
      readonly patrol?: BotPatrolSettings | undefined;
      readonly workerModelSelection?: ModelSelection | null | undefined;
      readonly staleAfterDays?: BotStaleAfterDays | undefined;
      readonly staleItems?: BotStaleItemsSettings | undefined;
      readonly wrapUp?: BotWrapUpSettings | undefined;
      readonly paused?: boolean | undefined;
      readonly updatedAt: string;
    }) => Effect.Effect<BotRecord | null>;
    readonly recordTidyRunCompletion: (input: {
      readonly botId: string;
      readonly lastTidyAt: string;
      readonly lastTidySummary: string;
      readonly updatedAt: string;
    }) => Effect.Effect<BotRecord | null>;
    readonly recordPatrolRunCompletion: (input: {
      readonly botId: string;
      readonly lastPatrolAt: string;
      readonly lastPatrolLookedAt: number;
      readonly lastPatrolFound: number;
      readonly lastPatrolSummary?: string | null | undefined;
      readonly minCreatedAt?: string | undefined;
      readonly updatedAt: string;
    }) => Effect.Effect<BotRecord | null>;
    readonly setRoutineTaskId: (input: {
      readonly botId: string;
      readonly kind: "tidy" | "patrol";
      readonly taskId: string;
      readonly updatedAt: string;
    }) => Effect.Effect<BotRecord | null>;
    readonly softDeleteBot: (botId: string, now: string) => Effect.Effect<boolean>;

    readonly openItem: (input: {
      readonly id: string;
      readonly botId: string;
      readonly title: string;
      readonly origin: BotItemOrigin;
      readonly originDetail: string | null;
      readonly sourceBotId: string | null;
      readonly assigneeType: BotItemAssigneeType;
      readonly assigneeLabel: string | null;
      readonly workerTaskId: string | null;
      readonly workerTaskIds?: ReadonlyArray<string> | undefined;
      readonly autoClose?: boolean | undefined;
      readonly state: BotItemState;
      readonly waitingReason: string | null;
      readonly now: string;
    }) => Effect.Effect<BotItemRecord | null>;
    readonly updateItem: (input: {
      readonly itemId: string;
      readonly title?: string | undefined;
      readonly assigneeType?: BotItemAssigneeType | undefined;
      readonly assigneeLabel?: string | null | undefined;
      readonly workerTaskId?: string | null | undefined;
      readonly workerTaskIds?: ReadonlyArray<string> | undefined;
      readonly autoClose?: boolean | undefined;
      readonly state?: BotItemState | undefined;
      readonly waitingReason?: string | null | undefined;
      readonly closeNote?: string | null | undefined;
      readonly bumpMovedAt?: boolean | undefined;
      readonly now: string;
    }) => Effect.Effect<BotItemRecord | null>;
    readonly getItem: (itemId: string) => Effect.Effect<BotItemRecord | null>;
    readonly getItemByWorkerTask: (workerTaskId: string) => Effect.Effect<BotItemRecord | null>;
    readonly listItemsByBot: (botId: string) => Effect.Effect<ReadonlyArray<BotItemRecord>>;
    readonly getPendingWrapUp: (botId: string) => Effect.Effect<string | null>;
    readonly listPendingWrapUpBotIds: Effect.Effect<ReadonlyArray<string>>;
    readonly finishPendingWrapUp: (input: {
      readonly botId: string;
      readonly requestId: string;
      readonly record?: BotTimelineRecord | undefined;
      readonly wake?: NewOutboxInput | undefined;
    }) => Effect.Effect<boolean>;
    readonly getReadyWrapUpForThread: (threadId: string) => Effect.Effect<BotTimelineRecord | null>;
    readonly getTimelineRecord: (id: string) => Effect.Effect<BotTimelineRecord | null>;
    /** Records that a Bot turn worked on an Item, so a wrap-up folds that turn into it. */
    readonly linkItemRun: (input: {
      readonly botId: string;
      readonly itemId: string;
      readonly runId: string;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly listItemRunsByBot: (
      botId: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly itemId: string; readonly runId: string }>>;
    /** Items this Bot still has open, whose linked workers include this task. */
    readonly listOpenItemsForTask: (input: {
      readonly botId: string;
      readonly taskId: string;
    }) => Effect.Effect<ReadonlyArray<BotItemRecord>>;
    readonly markStaleItems: (input: {
      readonly botId: string;
      readonly cutoffIso: string;
      readonly now: string;
    }) => Effect.Effect<number>;

    // Memory lines & batches
    readonly listMemoryLines: (botId: string) => Effect.Effect<ReadonlyArray<BotMemoryLineRecord>>;
    readonly getMemoryLine: (
      botId: string,
      lineId: string,
    ) => Effect.Effect<BotMemoryLineRecord | null>;
    readonly seedMemoryLinesIfEmpty: (
      botId: string,
      initialLines: ReadonlyArray<BotMemoryLineRecord>,
    ) => Effect.Effect<ReadonlyArray<BotMemoryLineRecord>>;
    readonly applyMemoryChanges: (input: {
      readonly batch: Omit<BotMemoryBatchRecord, "undoneByBatchId">;
      readonly now: string;
    }) => Effect.Effect<{
      readonly batch: BotMemoryBatchRecord;
      readonly lines: ReadonlyArray<BotMemoryLineRecord>;
    }>;
    readonly getMemoryBatch: (batchId: string) => Effect.Effect<BotMemoryBatchRecord | null>;
    readonly undoMemoryBatch: (input: {
      readonly botId: string;
      readonly batchId: string;
      readonly undoBatchId: string;
      readonly now: string;
    }) => Effect.Effect<{
      readonly undoBatch: BotMemoryBatchRecord;
      readonly lines: ReadonlyArray<BotMemoryLineRecord>;
    } | null>;

    // Peer Bot requests
    readonly createPeerRequest: (req: BotPeerRequestRecord) => Effect.Effect<BotPeerRequestRecord>;
    readonly getPeerRequest: (requestId: string) => Effect.Effect<BotPeerRequestRecord | null>;
    readonly listPendingPeerRequests: () => Effect.Effect<ReadonlyArray<BotPeerRequestRecord>>;
    /** Requests one Bot sent another since the given time, whatever became of them. */
    readonly countPeerRequestsSince: (input: {
      readonly fromBotId: string;
      readonly toBotId: string;
      readonly sinceIso: string;
    }) => Effect.Effect<number>;
    readonly resolvePeerRequest: (input: {
      readonly requestId: string;
      readonly status: BotPeerRequestStatus;
      readonly reply?: string | null | undefined;
      readonly refusalReason?: string | null | undefined;
      readonly itemId?: string | null | undefined;
      readonly now: string;
    }) => Effect.Effect<BotPeerRequestRecord | null>;

    // Bot timeline rows
    readonly insertTimelineRecord: (record: BotTimelineRecord) => Effect.Effect<BotTimelineRecord>;
    readonly updateTimelineRecord: (input: {
      readonly id: string;
      readonly anchorRunId?: string | null | undefined;
      readonly title?: string | undefined;
      readonly detail?: string | null | undefined;
      readonly secondaryDetail?: string | null | undefined;
      readonly status?: string | undefined;
      readonly noActionNeeded?: boolean | undefined;
      readonly lookedAt?: number | null | undefined;
      readonly found?: number | null | undefined;
      readonly relatedBatchId?: string | null | undefined;
      readonly now: string;
    }) => Effect.Effect<BotTimelineRecord | null>;
    readonly findTimelineByTaskAndKind: (input: {
      readonly relatedTaskId: string;
      readonly kind: BotTimelineRecordKind;
    }) => Effect.Effect<BotTimelineRecord | null>;
    readonly findTimelineByPeerRequest: (
      peerRequestId: string,
    ) => Effect.Effect<ReadonlyArray<BotTimelineRecord>>;
    readonly getLatestRunningPatrolTimeline: (
      botId: string,
    ) => Effect.Effect<BotTimelineRecord | null>;
    readonly getLatestTimelineOfKind: (input: {
      readonly botId: string;
      readonly kind: BotTimelineRecordKind;
      readonly status?: string | undefined;
    }) => Effect.Effect<BotTimelineRecord | null>;

    // Runs, Tasks, Questions, Gates, Events, Outbox, Checkpoints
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
    /** Finished tasks whose folder is still on disk. */
    readonly listUncleanedFinishedTasks: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    /** Every task of every run this thread coordinates, newest first. */
    readonly listTasksByCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listInterruptedLaunches: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly createDispatchBatch: (input: {
      readonly createRun?: BotRunRecord | undefined;
      readonly reactivateRunId?: string | undefined;
      readonly gates: ReadonlyArray<BotGateRecord>;
      readonly tasks: ReadonlyArray<BotTaskRecord>;
      readonly itemLinks?: ReadonlyArray<DispatchItemLink> | undefined;
      readonly now: string;
    }) => Effect.Effect<DispatchBatchResult>;
    /** Starts a queued task whose dependencies are done. Overlapping scopes do not block it. */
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
    readonly amendQueuedTaskAtomically: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly title: string;
      readonly spec: string;
      readonly scope: ReadonlyArray<string>;
      readonly dependsOn: ReadonlyArray<string>;
      readonly target: BotTaskTarget | null;
      readonly targetReason: string | null;
      readonly runtimeMode: RuntimeMode | null;
      readonly interactionMode: ProviderInteractionMode | null;
      readonly now: string;
      readonly eventPayload: unknown;
    }) => Effect.Effect<{ readonly updated: boolean; readonly task: BotTaskRecord | null }>;
    readonly cancelQueuedTaskAtomically: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly note: string;
      readonly dependentUpdates: ReadonlyArray<{
        readonly taskId: string;
        readonly dependsOn: ReadonlyArray<string>;
      }>;
      readonly now: string;
      readonly eventPayload: unknown;
    }) => Effect.Effect<{ readonly updated: boolean; readonly task: BotTaskRecord | null }>;
    readonly mergeQueuedTasksAtomically: (input: {
      readonly targetTaskId: string;
      readonly sourceTaskId: string;
      readonly runId: string;
      readonly title: string;
      readonly spec: string;
      readonly scope: ReadonlyArray<string>;
      readonly dependsOn: ReadonlyArray<string>;
      readonly sourceSummary: string;
      readonly dependentUpdates: ReadonlyArray<{
        readonly taskId: string;
        readonly dependsOn: ReadonlyArray<string>;
      }>;
      readonly now: string;
      readonly eventPayload: unknown;
    }) => Effect.Effect<{
      readonly updated: boolean;
      readonly targetTask: BotTaskRecord | null;
      readonly sourceTask: BotTaskRecord | null;
    }>;
    readonly reorderQueuedTasksAtomically: (input: {
      readonly runId: string;
      readonly orderedTaskIds: ReadonlyArray<string>;
      readonly now: string;
      readonly eventPayload: unknown;
    }) => Effect.Effect<{
      readonly updated: boolean;
      readonly tasks: ReadonlyArray<BotTaskRecord>;
    }>;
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
      /** Keep the task running in `merging` until T3 merges its worktree branch. */
      readonly holdForMerge: boolean;
      /** The worker asks to be reported to the coordinator even though it landed cleanly. */
      readonly needsCoordinator?: boolean | undefined;
      readonly needsCoordinatorReason?: string | null | undefined;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** Records why a ready task still waits; returns whether anything changed. */
    readonly setTaskQueue: (input: {
      readonly taskId: string;
      readonly queue: BotTaskQueue | null;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** A failed merge: hand the task back to its worker (`running`) or mark it `stuck`. */
    readonly markTaskMergeFailed: (input: {
      readonly taskId: string;
      readonly status: "running" | "stuck";
      readonly note: string;
      readonly preCommitExitCode?: number | null | undefined;
      readonly now: string;
      readonly outbox: NewOutboxInput | null;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Completes a merging task, records its folder cleanup and queues its notice in one go. */
    readonly markTaskMerged: (input: {
      readonly taskId: string;
      readonly note: string;
      readonly mergedCommitSha?: string | null | undefined;
      readonly preCommitExitCode?: number | null | undefined;
      readonly removedPaths?: ReadonlyArray<string> | null | undefined;
      readonly outbox?: NewOutboxInput | null | undefined;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Records how far a merge got; false once the task stopped merging (cancelled). */
    readonly recordMergeStage: (input: {
      readonly taskId: string;
      readonly stage: BotTaskMergeStage;
      readonly expectedTip: string | null;
      readonly verifiedSha: string | null;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** Parks a merge the main checkout's uncommitted edits blocked until `retryAt`; false once it stopped merging. */
    readonly recordMergeBlocked: (input: {
      readonly taskId: string;
      readonly since: string;
      readonly retryAt: string;
      readonly note: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly recordTaskModelFallback: (input: {
      readonly taskId: string;
      readonly from: string;
      readonly reason: string;
      readonly resetForRelaunch?: boolean | undefined;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Puts a failed task back in the queue to run again from scratch; null when it did not fail. */
    readonly retryFailedTask: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** The owner gave up on a failed task: it reads as cancelled and stops asking for them. */
    readonly dismissFailedTask: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Hands a task stuck on a merge conflict back to its worker; null when it is not stuck. */
    readonly resumeConflictedTask: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly getRepoPostMergeEnabled: (repoPath: string) => Effect.Effect<boolean | null>;
    readonly setRepoPostMergeEnabled: (input: {
      readonly repoPath: string;
      readonly enabled: boolean;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly listMergingTasks: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly getQuestion: (questionId: string) => Effect.Effect<BotQuestionRecord | null>;
    /** Questions this dispatch asked, newest first. */
    readonly listQuestionsByDispatch: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
    }) => Effect.Effect<ReadonlyArray<BotQuestionRecord>>;
    /** A reply queued for the worker that has not been delivered yet. */
    readonly hasPendingWorkerReply: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
    }) => Effect.Effect<boolean>;
    /** A coordinator wake queued in the outbox for this thread that has not been delivered yet. */
    readonly hasPendingCoordinatorWake: (targetThreadId: string) => Effect.Effect<boolean>;
    readonly hasPendingQuestionsForCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<boolean>;
    readonly hasPendingGatesForCoordinator: (coordinatorThreadId: string) => Effect.Effect<boolean>;
    readonly listPendingQuestionsForCoordinator: (coordinatorThreadId: string) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly taskId: string;
        readonly question: string;
        readonly createdAt: string;
      }>
    >;
    /** The outbox row with this key, whatever its delivery state. */
    readonly getOutboxByDedupeKey: (dedupeKey: string) => Effect.Effect<BotOutboxRecord | null>;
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
    /**
     * Queues a coordinator wake, or folds its text into a wake for the same thread and task that
     * has not been delivered yet, so the coordinator is woken once. A repeated key is ignored.
     */
    readonly enqueueWakeMerging: (input: NewOutboxInput) => Effect.Effect<void>;
    /** Records an event that needs no wake; false when this key was already recorded. */
    readonly addQuietEvent: (input: {
      readonly id: string;
      readonly threadId: string;
      readonly dedupeKey: string;
      readonly text: string;
      readonly createdAt: string;
    }) => Effect.Effect<boolean>;
    readonly hasQuietEvent: (dedupeKey: string) => Effect.Effect<boolean>;
    readonly hasQuietEventLike: (dedupeKeyPrefix: string) => Effect.Effect<boolean>;
    /** Lines not yet handed to the Bot, oldest first. */
    readonly listUndeliveredQuietEvents: (threadId: string) => Effect.Effect<
      ReadonlyArray<{
        readonly text: string;
        readonly createdAt: string;
      }>
    >;
    /** Marks lines created at or before `uptoIso` as handed over; the key stays as a marker. */
    readonly markQuietEventsDelivered: (input: {
      readonly threadId: string;
      readonly uptoIso: string;
      readonly now: string;
    }) => Effect.Effect<void>;
    /** Adds a line to the first undelivered wake with one of these keys. False when none is waiting. */
    readonly appendLineToPendingWake: (input: {
      readonly dedupeKeys: ReadonlyArray<string>;
      readonly line: string;
    }) => Effect.Effect<boolean>;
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
    yield* ensureColumn("bot_collab_tasks", "repo_path", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "target_branch", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "scope_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_state", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_note", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_attempts", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "merged_commit_sha", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "pre_commit_exit_code", "INTEGER");
    yield* ensureColumn("bot_collab_tasks", "repo_key", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_stage", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_expected_tip", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_verified_sha", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_blocked_since", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_retry_at", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_blocked_count", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_count", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_from", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_reason", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "queue_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "target_reason", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "sort_order", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "needs_coordinator", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "needs_coordinator_reason", "TEXT");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_repo_settings (
        repo_path TEXT PRIMARY KEY,
        post_merge_enabled INTEGER NOT NULL DEFAULT 0,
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
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        project_id TEXT NOT NULL,
        home_thread_id TEXT NOT NULL UNIQUE,
        paused INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )
    `;
    yield* ensureColumn("bot_collab_bots", "home_dir", "TEXT NOT NULL DEFAULT ''");
    yield* ensureColumn("bot_collab_bots", "tidy_json", "TEXT NOT NULL DEFAULT '{}'");
    yield* ensureColumn("bot_collab_bots", "patrol_json", "TEXT NOT NULL DEFAULT '{}'");
    yield* ensureColumn("bot_collab_bots", "worker_model_json", "TEXT");
    yield* ensureColumn("bot_collab_bots", "stale_after_days", "INTEGER DEFAULT 5");
    yield* ensureColumn("bot_collab_bots", "stale_items_on", "INTEGER");
    yield* ensureColumn("bot_collab_bots", "wrap_up_json", "TEXT");
    yield* ensureColumn("bot_collab_bots", "next_item_number", "INTEGER NOT NULL DEFAULT 1");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_pending_wrap_ups (
        bot_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        ready_record_id TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_bots_active
      ON bot_collab_bots (deleted_at, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_bots_home_thread
      ON bot_collab_bots (home_thread_id)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_items (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        origin TEXT NOT NULL,
        origin_detail TEXT,
        source_bot_id TEXT,
        assignee_type TEXT NOT NULL,
        assignee_label TEXT,
        worker_task_id TEXT,
        state TEXT NOT NULL,
        waiting_reason TEXT,
        close_note TEXT,
        last_moved_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_items_bot
      ON bot_collab_items (bot_id, number DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_items_worker_task
      ON bot_collab_items (worker_task_id)
    `;
    yield* ensureColumn("bot_collab_items", "worker_task_ids_json", "TEXT");
    yield* ensureColumn("bot_collab_items", "auto_close", "INTEGER NOT NULL DEFAULT 0");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_item_runs (
        item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (item_id, run_id)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_item_runs_bot
      ON bot_collab_item_runs (bot_id)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_memory_lines (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic TEXT,
        topic_title TEXT,
        text TEXT NOT NULL,
        date TEXT,
        source TEXT NOT NULL,
        protected_rule INTEGER NOT NULL DEFAULT 0,
        source_quote TEXT,
        batch_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        archive_reason TEXT,
        archived_from_text TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_memory_lines_bot
      ON bot_collab_memory_lines (bot_id, kind, created_at ASC)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_memory_batches (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL,
        summary TEXT NOT NULL,
        thread_id TEXT,
        run_id TEXT,
        message_id TEXT,
        changes_json TEXT NOT NULL,
        undone_by_batch_id TEXT,
        reverts_batch_id TEXT,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_memory_batches_bot
      ON bot_collab_memory_batches (bot_id, created_at DESC)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_peer_requests (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        from_thread_id TEXT NOT NULL,
        to_thread_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        reply TEXT,
        refusal_reason TEXT,
        item_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_peer_to
      ON bot_collab_peer_requests (to_bot_id, status, created_at DESC)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_timeline (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        anchor_run_id TEXT,
        anchor_message_id TEXT,
        title TEXT NOT NULL,
        detail TEXT,
        secondary_detail TEXT,
        status TEXT NOT NULL,
        no_action_needed INTEGER NOT NULL DEFAULT 1,
        related_task_id TEXT,
        related_peer_bot_id TEXT,
        related_peer_request_id TEXT,
        related_batch_id TEXT,
        looked_at INTEGER,
        found INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_timeline_bot
      ON bot_collab_timeline (bot_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_timeline_thread
      ON bot_collab_timeline (thread_id, created_at ASC)
    `;
    yield* ensureColumn("bot_collab_timeline", "related_thread_id", "TEXT");

    // Events that did not wake the Bot: one line each, handed over with its next turn.
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_quiet_events (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_quiet_events_thread
      ON bot_collab_quiet_events (thread_id, delivered_at, created_at)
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

  const listBots: BotCollabStore["Service"]["listBots"] = () =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE deleted_at IS NULL
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeBot)),
      Effect.orDie,
    );

  const getBot: BotCollabStore["Service"]["getBot"] = (botId) =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE id = ${botId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeBot(rows[0]) : null)),
      Effect.orDie,
    );

  const getBotByHomeThread: BotCollabStore["Service"]["getBotByHomeThread"] = (homeThreadId) =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE home_thread_id = ${homeThreadId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeBot(rows[0]) : null)),
      Effect.orDie,
    );

  const insertBot: BotCollabStore["Service"]["insertBot"] = (bot) => {
    const staleItems = bot.staleItems ?? decodeBotStaleItemsSettings(undefined, bot.staleAfterDays);
    const stored: BotRecord = {
      ...bot,
      staleItems,
      staleAfterDays: staleItems.on ? staleItems.days : null,
    };
    return sql`
      INSERT INTO bot_collab_bots (
        id, name, avatar_json, description, instructions, project_id, home_thread_id,
        home_dir, tidy_json, patrol_json, worker_model_json, stale_after_days, stale_items_on,
        wrap_up_json, next_item_number, paused, created_at, updated_at, deleted_at
      ) VALUES (
        ${stored.id}, ${stored.name}, ${encodeJson(stored.avatar)}, ${stored.description},
        ${stored.instructions}, ${stored.projectId}, ${stored.homeThreadId},
        ${stored.homeDir}, ${encodeJson(stored.tidy)}, ${encodeJson(stored.patrol)},
        ${stored.workerModelSelection ? encodeJson(stored.workerModelSelection) : null},
        ${staleItems.days}, ${staleItems.on ? 1 : 0},
        ${stored.wrapUp ? encodeJson(stored.wrapUp) : null}, ${stored.nextItemNumber},
        ${stored.paused ? 1 : 0}, ${stored.createdAt}, ${stored.updatedAt}, ${stored.deletedAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(stored),
      Effect.orDie,
    );
  };

  const updateBot: BotCollabStore["Service"]["updateBot"] = Effect.fn("BotCollabStore.updateBot")(
    function* (input) {
      const next = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<RawBotRow>`
              SELECT * FROM bot_collab_bots
              WHERE id = ${input.botId} AND deleted_at IS NULL
              LIMIT 1
            `;
            const existing = rows[0] ? decodeBot(rows[0]) : null;
            if (!existing) return null;
            const existingStaleItems =
              existing.staleItems ??
              decodeBotStaleItemsSettings(undefined, existing.staleAfterDays) ??
              DEFAULT_BOT_STALE_ITEMS;
            const nextStaleItems: BotStaleItemsSettings =
              input.staleItems !== undefined
                ? input.staleItems
                : input.staleAfterDays === undefined
                  ? existingStaleItems
                  : input.staleAfterDays === null
                    ? { on: false, days: existingStaleItems.days }
                    : { on: true, days: input.staleAfterDays };
            const updated: BotRecord = {
              ...existing,
              name: input.name ?? existing.name,
              avatar: input.avatar ?? existing.avatar,
              description: input.description ?? existing.description,
              instructions: input.instructions ?? existing.instructions,
              projectId: input.projectId ?? existing.projectId,
              homeThreadId: input.homeThreadId ?? existing.homeThreadId,
              homeDir: input.homeDir ?? existing.homeDir,
              tidy: input.tidy ?? existing.tidy,
              patrol: input.patrol ?? existing.patrol,
              workerModelSelection:
                input.workerModelSelection === undefined
                  ? existing.workerModelSelection
                  : input.workerModelSelection,
              staleAfterDays: nextStaleItems.on ? nextStaleItems.days : null,
              staleItems: nextStaleItems,
              wrapUp: input.wrapUp ?? existing.wrapUp,
              paused: input.paused ?? existing.paused,
              updatedAt: input.updatedAt,
            };
            yield* sql`
              UPDATE bot_collab_bots
              SET name = ${updated.name},
                  avatar_json = ${encodeJson(updated.avatar)},
                  description = ${updated.description},
                  instructions = ${updated.instructions},
                  project_id = ${updated.projectId},
                  home_thread_id = ${updated.homeThreadId},
                  home_dir = ${updated.homeDir},
                  tidy_json = ${encodeJson(updated.tidy)},
                  patrol_json = ${encodeJson(updated.patrol)},
                  worker_model_json = ${updated.workerModelSelection ? encodeJson(updated.workerModelSelection) : null},
                  stale_after_days = ${nextStaleItems.days},
                  stale_items_on = ${nextStaleItems.on ? 1 : 0},
                  wrap_up_json = ${updated.wrapUp ? encodeJson(updated.wrapUp) : null},
                  paused = ${updated.paused ? 1 : 0},
                  updated_at = ${updated.updatedAt}
              WHERE id = ${updated.id} AND deleted_at IS NULL
            `;
            if (updated.projectId !== existing.projectId) {
              yield* sql`
                UPDATE bot_collab_runs
                SET project_id = ${updated.projectId}
                WHERE coordinator_thread_id = ${updated.homeThreadId} AND status = 'active'
              `;
            }
            return updated;
          }),
        )
        .pipe(Effect.orDie);
      if (next !== null) yield* bumpSnapshot;
      return next;
    },
  );

  const recordTidyRunCompletion: BotCollabStore["Service"]["recordTidyRunCompletion"] = Effect.fn(
    "BotCollabStore.recordTidyRunCompletion",
  )(function* (input) {
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawBotRow>`
            SELECT * FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const existing = rows[0] ? decodeBot(rows[0]) : null;
          if (!existing) return null;
          const nextTidy: BotTidySettings = {
            ...existing.tidy,
            lastTidyAt: input.lastTidyAt,
            lastTidySummary: input.lastTidySummary,
          };
          yield* sql`
            UPDATE bot_collab_bots
            SET tidy_json = ${encodeJson(nextTidy)},
                updated_at = ${input.updatedAt}
            WHERE id = ${input.botId} AND deleted_at IS NULL
          `;
          return { ...existing, tidy: nextTidy, updatedAt: input.updatedAt };
        }),
      )
      .pipe(Effect.orDie);
    if (next !== null) yield* bumpSnapshot;
    return next;
  });

  const recordPatrolRunCompletion: BotCollabStore["Service"]["recordPatrolRunCompletion"] =
    Effect.fn("BotCollabStore.recordPatrolRunCompletion")(function* (input) {
      const next = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<RawBotRow>`
              SELECT * FROM bot_collab_bots
              WHERE id = ${input.botId} AND deleted_at IS NULL
              LIMIT 1
            `;
            const existing = rows[0] ? decodeBot(rows[0]) : null;
            if (!existing) return null;
            if (
              input.minCreatedAt !== undefined &&
              existing.patrol.lastPatrolAt !== null &&
              existing.patrol.lastPatrolAt >= input.minCreatedAt
            ) {
              return null;
            }
            const nextPatrol: BotPatrolSettings = {
              ...existing.patrol,
              lastPatrolAt: input.lastPatrolAt,
              lastPatrolLookedAt: input.lastPatrolLookedAt,
              lastPatrolFound: input.lastPatrolFound,
              ...(input.lastPatrolSummary !== undefined
                ? { lastPatrolSummary: input.lastPatrolSummary }
                : {}),
            };
            yield* sql`
              UPDATE bot_collab_bots
              SET patrol_json = ${encodeJson(nextPatrol)},
                  updated_at = ${input.updatedAt}
              WHERE id = ${input.botId} AND deleted_at IS NULL
            `;
            return { ...existing, patrol: nextPatrol, updatedAt: input.updatedAt };
          }),
        )
        .pipe(Effect.orDie);
      if (next !== null) yield* bumpSnapshot;
      return next;
    });

  const setRoutineTaskId: BotCollabStore["Service"]["setRoutineTaskId"] = Effect.fn(
    "BotCollabStore.setRoutineTaskId",
  )(function* (input) {
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawBotRow>`
            SELECT * FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const existing = rows[0] ? decodeBot(rows[0]) : null;
          if (!existing) return null;
          if (input.kind === "tidy") {
            if (existing.tidy.taskId === input.taskId) return existing;
            const nextTidy: BotTidySettings = { ...existing.tidy, taskId: input.taskId };
            yield* sql`
              UPDATE bot_collab_bots
              SET tidy_json = ${encodeJson(nextTidy)},
                  updated_at = ${input.updatedAt}
              WHERE id = ${input.botId} AND deleted_at IS NULL
            `;
            return { ...existing, tidy: nextTidy, updatedAt: input.updatedAt };
          }
          if (existing.patrol.taskId === input.taskId) return existing;
          const nextPatrol: BotPatrolSettings = { ...existing.patrol, taskId: input.taskId };
          yield* sql`
            UPDATE bot_collab_bots
            SET patrol_json = ${encodeJson(nextPatrol)},
                updated_at = ${input.updatedAt}
            WHERE id = ${input.botId} AND deleted_at IS NULL
          `;
          return { ...existing, patrol: nextPatrol, updatedAt: input.updatedAt };
        }),
      )
      .pipe(Effect.orDie);
    if (next !== null) yield* bumpSnapshot;
    return next;
  });

  const softDeleteBot: BotCollabStore["Service"]["softDeleteBot"] = Effect.fn(
    "BotCollabStore.softDeleteBot",
  )(function* (botId, now) {
    const existing = yield* getBot(botId);
    if (!existing) return false;
    yield* sql`
      UPDATE bot_collab_bots
      SET deleted_at = ${now}, updated_at = ${now}
      WHERE id = ${botId} AND deleted_at IS NULL
    `.pipe(Effect.orDie);
    yield* bumpSnapshot;
    return true;
  });

  const openItem: BotCollabStore["Service"]["openItem"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const botRows = yield* sql<{ readonly next_item_number: number }>`
            SELECT next_item_number FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const number = botRows[0]?.next_item_number;
          if (number === undefined) return null;
          yield* sql`
            UPDATE bot_collab_bots
            SET next_item_number = next_item_number + 1
            WHERE id = ${input.botId}
          `;
          const closedAt = input.state === "done" || input.state === "dropped" ? input.now : null;
          const initialTaskIds = [
            ...new Set(
              input.workerTaskIds ?? (input.workerTaskId !== null ? [input.workerTaskId] : []),
            ),
          ];
          yield* sql`
            INSERT INTO bot_collab_items (
              id, bot_id, number, title, origin, origin_detail, source_bot_id,
              assignee_type, assignee_label, worker_task_id, worker_task_ids_json, auto_close, state, waiting_reason,
              close_note, last_moved_at, created_at, updated_at, closed_at
            ) VALUES (
              ${input.id}, ${input.botId}, ${number}, ${input.title}, ${input.origin},
              ${input.originDetail}, ${input.sourceBotId}, ${input.assigneeType},
              ${input.assigneeLabel}, ${input.workerTaskId},
              ${initialTaskIds.length > 0 ? encodeJson(initialTaskIds) : null},
              ${input.autoClose === true ? 1 : 0}, ${input.state},
              ${input.waitingReason}, NULL, ${input.now}, ${input.now}, ${input.now}, ${closedAt}
            )
          `;
          yield* sql`DELETE FROM bot_collab_pending_wrap_ups WHERE bot_id = ${input.botId}`;
          const rows = yield* sql<RawItemRow>`
            SELECT * FROM bot_collab_items WHERE id = ${input.id} LIMIT 1
          `;
          return rows[0] ? decodeItem(rows[0]) : null;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const updateItem: BotCollabStore["Service"]["updateItem"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<RawItemRow>`
            SELECT * FROM bot_collab_items WHERE id = ${input.itemId} LIMIT 1
          `;
          const existing = existingRows[0] ? decodeItem(existingRows[0]) : null;
          if (!existing) return null;
          const nextState = input.state ?? existing.state;
          const nextClosedAt =
            nextState === "done" || nextState === "dropped"
              ? (existing.closedAt ?? input.now)
              : null;
          const nextLastMovedAt = input.bumpMovedAt === false ? existing.lastMovedAt : input.now;
          const existingTaskIds =
            existing.workerTaskIds ?? (existing.workerTaskId ? [existing.workerTaskId] : []);
          const nextWorkerTaskId =
            input.workerTaskId === undefined ? existing.workerTaskId : input.workerTaskId;
          const nextWorkerTaskIds =
            input.workerTaskIds !== undefined
              ? [...new Set(input.workerTaskIds)]
              : input.workerTaskId !== undefined && input.workerTaskId !== null
                ? [...new Set([...existingTaskIds, input.workerTaskId])]
                : existingTaskIds;
          const next: BotItemRecord = {
            ...existing,
            title: input.title ?? existing.title,
            assigneeType: input.assigneeType ?? existing.assigneeType,
            assigneeLabel:
              input.assigneeLabel === undefined ? existing.assigneeLabel : input.assigneeLabel,
            workerTaskId: nextWorkerTaskId,
            workerTaskIds: nextWorkerTaskIds,
            autoClose: input.autoClose === undefined ? existing.autoClose : input.autoClose,
            state: nextState,
            waitingReason:
              input.waitingReason === undefined ? existing.waitingReason : input.waitingReason,
            closeNote: input.closeNote === undefined ? existing.closeNote : input.closeNote,
            lastMovedAt: nextLastMovedAt,
            updatedAt: input.now,
            closedAt: nextClosedAt,
          };
          yield* sql`
            UPDATE bot_collab_items
            SET title = ${next.title},
                assignee_type = ${next.assigneeType},
                assignee_label = ${next.assigneeLabel},
                worker_task_id = ${next.workerTaskId},
                worker_task_ids_json = ${nextWorkerTaskIds.length > 0 ? encodeJson(nextWorkerTaskIds) : null},
                auto_close = ${next.autoClose === true ? 1 : 0},
                state = ${next.state},
                waiting_reason = ${next.waitingReason},
                close_note = ${next.closeNote},
                last_moved_at = ${next.lastMovedAt},
                updated_at = ${next.updatedAt},
                closed_at = ${next.closedAt}
            WHERE id = ${next.id}
          `;
          if (existing.closedAt === null && next.closedAt !== null) {
            yield* sql`
              INSERT INTO bot_collab_pending_wrap_ups (bot_id, request_id)
              SELECT ${next.botId}, lower(hex(randomblob(16)))
              WHERE NOT EXISTS (
                SELECT 1 FROM bot_collab_items
                WHERE bot_id = ${next.botId} AND state NOT IN ('done', 'dropped')
              )
              ON CONFLICT(bot_id) DO UPDATE SET request_id = excluded.request_id, ready_record_id = NULL
            `;
          } else if (next.closedAt === null) {
            yield* sql`DELETE FROM bot_collab_pending_wrap_ups WHERE bot_id = ${next.botId}`;
          } else if (
            next.closeNote !== existing.closeNote ||
            next.title !== existing.title ||
            next.state !== existing.state ||
            nextWorkerTaskIds.length !== existingTaskIds.length ||
            nextWorkerTaskIds.some((id, index) => id !== existingTaskIds[index])
          ) {
            yield* sql`
              UPDATE bot_collab_pending_wrap_ups
              SET request_id = lower(hex(randomblob(16))), ready_record_id = NULL
              WHERE bot_id = ${next.botId}
            `;
          }
          return next;
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const getPendingWrapUp: BotCollabStore["Service"]["getPendingWrapUp"] = (botId) =>
    sql<{ readonly request_id: string }>`
      SELECT request_id FROM bot_collab_pending_wrap_ups
      WHERE bot_id = ${botId} AND ready_record_id IS NULL
    `.pipe(
      Effect.map((rows) => rows[0]?.request_id ?? null),
      Effect.orDie,
    );

  const listPendingWrapUpBotIds = sql<{ readonly bot_id: string }>`
    SELECT bot_id FROM bot_collab_pending_wrap_ups WHERE ready_record_id IS NULL
  `.pipe(
    Effect.map((rows) => rows.map((row) => row.bot_id)),
    Effect.orDie,
  );

  const finishPendingWrapUp = Effect.fn("BotCollabStore.finishPendingWrapUp")(function* (
    input: Parameters<BotCollabStore["Service"]["finishPendingWrapUp"]>[0],
  ) {
    const record = input.record;
    const hide = record === undefined && input.wake === undefined ? null : yield* secretRedactor;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const matched =
            record === undefined
              ? yield* sql`
                DELETE FROM bot_collab_pending_wrap_ups
                WHERE bot_id = ${input.botId} AND request_id = ${input.requestId} AND ready_record_id IS NULL
                RETURNING bot_id
              `
              : yield* sql`
                UPDATE bot_collab_pending_wrap_ups SET ready_record_id = ${record.id}
                WHERE bot_id = ${input.botId} AND request_id = ${input.requestId} AND ready_record_id IS NULL
                RETURNING bot_id
              `;
          if (matched.length === 0) return false;
          if (record !== undefined && hide !== null) {
            yield* insertSafeTimelineRecord({
              ...record,
              detail: record.detail === null ? null : hide(record.detail),
            });
          }
          if (input.wake !== undefined && hide !== null) {
            yield* insertOutboxRow({ ...input.wake, text: hide(input.wake.text) });
          }
          return true;
        }),
      )
      .pipe(Effect.orDie);
  });

  const getItem: BotCollabStore["Service"]["getItem"] = (itemId) =>
    sql<RawItemRow>`SELECT * FROM bot_collab_items WHERE id = ${itemId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? decodeItem(rows[0]) : null)),
      Effect.orDie,
    );

  const getItemByWorkerTask: BotCollabStore["Service"]["getItemByWorkerTask"] = (workerTaskId) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE worker_task_id = ${workerTaskId}
         OR (
           worker_task_ids_json IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
             WHERE json_each.value = ${workerTaskId}
           )
         )
      ORDER BY number DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeItem(rows[0]) : null)),
      Effect.orDie,
    );

  const listOpenItemsForTask: BotCollabStore["Service"]["listOpenItemsForTask"] = (input) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE bot_id = ${input.botId}
        AND state NOT IN ('done', 'dropped')
        AND (
          worker_task_id = ${input.taskId}
          OR (
            worker_task_ids_json IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
              WHERE json_each.value = ${input.taskId}
            )
          )
        )
      ORDER BY number ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeItem)),
      Effect.orDie,
    );

  const listItemsByBot: BotCollabStore["Service"]["listItemsByBot"] = (botId) =>
    sql<RawItemRow>`
      SELECT * FROM bot_collab_items
      WHERE bot_id = ${botId}
      ORDER BY number ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeItem)),
      Effect.orDie,
    );

  const linkItemRun: BotCollabStore["Service"]["linkItemRun"] = (input) =>
    sql`
      INSERT OR IGNORE INTO bot_collab_item_runs (item_id, run_id, bot_id, created_at)
      VALUES (${input.itemId}, ${input.runId}, ${input.botId}, ${input.now})
    `.pipe(Effect.asVoid, Effect.orDie);

  const listItemRunsByBot: BotCollabStore["Service"]["listItemRunsByBot"] = (botId) =>
    sql<{ readonly item_id: string; readonly run_id: string }>`
      SELECT item_id, run_id FROM bot_collab_item_runs WHERE bot_id = ${botId}
    `.pipe(
      Effect.map((rows) => rows.map((row) => ({ itemId: row.item_id, runId: row.run_id }))),
      Effect.orDie,
    );

  const markStaleItems: BotCollabStore["Service"]["markStaleItems"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_items
      SET state = 'stale', updated_at = ${input.now}
      WHERE bot_id = ${input.botId}
        AND state = 'in_progress'
        AND last_moved_at <= ${input.cutoffIso}
        AND NOT EXISTS (
          SELECT 1 FROM bot_collab_tasks t
          JOIN bot_collab_runs r ON r.id = t.run_id
          JOIN bot_collab_bots b ON b.home_thread_id = r.coordinator_thread_id
          WHERE b.id = bot_collab_items.bot_id
            AND t.status IN ('queued', 'running', 'waiting_reply', 'waiting_gate', 'stuck')
            AND (
              t.id = bot_collab_items.worker_task_id
              OR (
                bot_collab_items.worker_task_ids_json IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM json_each(bot_collab_items.worker_task_ids_json)
                  WHERE json_each.value = t.id
                )
              )
            )
        )
      RETURNING id
    `.pipe(
      Effect.tap((rows) => bumpSnapshotIf(rows.length > 0)),
      Effect.map((rows) => rows.length),
      Effect.orDie,
    );

  // Memory lines & batches
  const listMemoryLines: BotCollabStore["Service"]["listMemoryLines"] = (botId) =>
    sql<RawMemoryLineRow>`
      SELECT * FROM bot_collab_memory_lines
      WHERE bot_id = ${botId}
      ORDER BY created_at ASC, id ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeMemoryLine)),
      Effect.orDie,
    );

  const getMemoryLine: BotCollabStore["Service"]["getMemoryLine"] = (botId, lineId) =>
    sql<RawMemoryLineRow>`
      SELECT * FROM bot_collab_memory_lines WHERE id = ${lineId} AND bot_id = ${botId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeMemoryLine(rows[0]) : null)),
      Effect.orDie,
    );

  const seedMemoryLinesIfEmpty: BotCollabStore["Service"]["seedMemoryLinesIfEmpty"] = (
    botId,
    initialLines,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const countRows = yield* sql<RawCountRow>`
            SELECT COUNT(*) AS cnt FROM bot_collab_memory_lines WHERE bot_id = ${botId}
          `;
          if ((countRows[0]?.cnt ?? 0) === 0 && initialLines.length > 0) {
            for (const line of initialLines) {
              yield* sql`
                INSERT OR IGNORE INTO bot_collab_memory_lines (
                  id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
                  source_quote, batch_id, created_at, updated_at, archived_at,
                  archive_reason, archived_from_text
                ) VALUES (
                  ${line.id}, ${botId}, ${line.kind}, ${line.topic}, ${line.topicTitle},
                  ${line.text}, ${line.date}, ${line.source}, ${line.protectedRule ? 1 : 0},
                  ${line.sourceQuote}, ${line.batchId}, ${line.createdAt}, ${line.updatedAt},
                  ${line.archivedAt}, ${line.archiveReason}, ${line.archivedFromText}
                )
              `;
            }
          }
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${botId}
            ORDER BY created_at ASC, id ASC
          `;
          return rows.map(decodeMemoryLine);
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );

  const applySingleChange = Effect.fn("applySingleChange")(function* (
    botId: string,
    source: BotMemoryBatchRecord["source"],
    batchId: string,
    change: BotMemoryChangeItem,
    now: string,
  ) {
    const lineSource: BotMemorySource =
      source === "upkeep" || source === "chat" || source === "default" ? source : "manual";
    if (change.op === "add") {
      const topic = change.topic ?? null;
      const kind: BotMemoryKind = change.suggested ? "archived" : topic ? "topic" : "always";
      const date = change.date === undefined ? null : change.date;
      const protectedFlag = date === null;
      yield* sql`
          INSERT INTO bot_collab_memory_lines (
            id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
            source_quote, batch_id, created_at, updated_at, archived_at,
            archive_reason, archived_from_text
          ) VALUES (
            ${change.lineId}, ${botId}, ${kind}, ${topic}, ${change.reason ?? topic},
            ${change.text}, ${date}, ${lineSource}, ${protectedFlag ? 1 : 0},
            ${change.sourceQuote ?? null}, ${batchId}, ${now}, ${now},
            ${change.suggested ? now : null}, ${change.suggested ? MEMORY_SUGGESTED_REASON : null}, NULL
          )
        `;
      return;
    }
    if (change.op === "edit" || change.op === "merge") {
      const nextTopic = change.topic === undefined ? undefined : change.topic;
      const nextKind: BotMemoryKind | undefined =
        nextTopic === undefined ? undefined : nextTopic ? "topic" : "always";
      const protectedFlag = change.date === null;
      if (nextTopic === undefined) {
        yield* sql`
            UPDATE bot_collab_memory_lines
            SET text = ${change.text},
                date = CASE WHEN ${change.date === undefined ? 0 : 1} = 1 THEN ${change.date ?? null} ELSE date END,
                protected_rule = CASE WHEN ${protectedFlag ? 1 : 0} = 1 THEN 1 ELSE protected_rule END,
                batch_id = ${batchId},
                updated_at = ${now}
            WHERE id = ${change.lineId} AND bot_id = ${botId}
          `;
      } else {
        yield* sql`
            UPDATE bot_collab_memory_lines
            SET text = ${change.text},
                kind = ${nextKind!},
                topic = ${nextTopic},
                date = CASE WHEN ${change.date === undefined ? 0 : 1} = 1 THEN ${change.date ?? null} ELSE date END,
                topic_title = COALESCE(${change.reason ?? null}, topic_title),
                batch_id = ${batchId},
                updated_at = ${now}
            WHERE id = ${change.lineId} AND bot_id = ${botId}
          `;
      }
      return;
    }
    if (change.op === "move_to_topic") {
      const topic = change.topic ?? null;
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = ${topic ? "topic" : "always"},
              topic = ${topic},
              topic_title = ${change.reason ?? topic},
              batch_id = ${batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "archive") {
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = 'archived',
              archived_at = ${now},
              archive_reason = ${change.reason ?? null},
              archived_from_text = text,
              batch_id = ${batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "restore") {
      const existingRows = yield* sql<RawMemoryLineRow>`
          SELECT * FROM bot_collab_memory_lines WHERE id = ${change.lineId} AND bot_id = ${botId} LIMIT 1
        `;
      const row = existingRows[0];
      if (!row) return;
      const restoreKind: BotMemoryKind = row.topic ? "topic" : "always";
      // A kept suggestion stays owned by its suggesting batch, so that card's undo still removes it.
      const keepsBatch = row.archive_reason === MEMORY_SUGGESTED_REASON;
      yield* sql`
          UPDATE bot_collab_memory_lines
          SET kind = ${restoreKind},
              text = COALESCE(archived_from_text, text),
              archived_at = NULL,
              archive_reason = NULL,
              batch_id = ${keepsBatch ? row.batch_id : batchId},
              updated_at = ${now}
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
      return;
    }
    if (change.op === "forget") {
      yield* sql`
          DELETE FROM bot_collab_memory_lines
          WHERE id = ${change.lineId} AND bot_id = ${botId}
        `;
    }
  });

  const applyMemoryChanges: BotCollabStore["Service"]["applyMemoryChanges"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { batch, now } = input;
          for (const change of batch.changes) {
            yield* applySingleChange(batch.botId, batch.source, batch.id, change, now);
          }
          const fullBatch: BotMemoryBatchRecord = {
            ...batch,
            undoneByBatchId: null,
          };
          yield* sql`
            INSERT INTO bot_collab_memory_batches (
              id, bot_id, source, summary, thread_id, run_id, message_id,
              changes_json, undone_by_batch_id, reverts_batch_id, created_at
            ) VALUES (
              ${fullBatch.id}, ${fullBatch.botId}, ${fullBatch.source}, ${fullBatch.summary},
              ${fullBatch.threadId}, ${fullBatch.runId}, ${fullBatch.messageId},
              ${encodeJson(fullBatch.changes)}, NULL, ${fullBatch.revertsBatchId}, ${fullBatch.createdAt}
            )
          `;
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${batch.botId}
            ORDER BY created_at ASC, id ASC
          `;
          return { batch: fullBatch, lines: rows.map(decodeMemoryLine) };
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );

  const getMemoryBatch: BotCollabStore["Service"]["getMemoryBatch"] = (batchId) =>
    sql<RawMemoryBatchRow>`
      SELECT * FROM bot_collab_memory_batches WHERE id = ${batchId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeMemoryBatch(rows[0]) : null)),
      Effect.orDie,
    );

  const undoMemoryBatch: BotCollabStore["Service"]["undoMemoryBatch"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const batchRows = yield* sql<RawMemoryBatchRow>`
            SELECT * FROM bot_collab_memory_batches
            WHERE id = ${input.batchId} AND bot_id = ${input.botId}
            LIMIT 1
          `;
          const batch = batchRows[0] ? decodeMemoryBatch(batchRows[0]) : null;
          if (!batch || batch.undoneByBatchId !== null || batch.source === "undo") {
            return null;
          }
          const reverseChanges: Array<BotMemoryChangeItem> = [];
          for (const change of [...batch.changes].reverse()) {
            // A line changed again after this batch keeps its newer state.
            const currentRows = yield* sql<{ readonly batch_id: string | null }>`
              SELECT batch_id FROM bot_collab_memory_lines
              WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              LIMIT 1
            `;
            if (currentRows[0] && currentRows[0].batch_id !== batch.id) continue;
            if (change.op === "add") {
              yield* sql`
                DELETE FROM bot_collab_memory_lines
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "forget",
                lineId: change.lineId,
                text: change.text,
              });
            } else if (change.op === "forget") {
              const kind: BotMemoryKind =
                change.previousKind ?? (change.previousTopic ? "topic" : "always");
              const restoredText = change.previousText ?? change.text;
              const date = change.date === undefined ? null : change.date;
              const protectedFlag = isProtectedMemoryLine({ date });
              yield* sql`
                INSERT OR REPLACE INTO bot_collab_memory_lines (
                  id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
                  source_quote, batch_id, created_at, updated_at, archived_at,
                  archive_reason, archived_from_text
                ) VALUES (
                  ${change.lineId}, ${input.botId}, ${kind}, ${change.previousTopic ?? null},
                  ${change.previousTopicTitle ?? change.previousTopic ?? null}, ${restoredText},
                  ${date}, 'manual', ${protectedFlag ? 1 : 0}, ${change.sourceQuote ?? null},
                  ${input.undoBatchId}, ${input.now}, ${input.now}, NULL, NULL, NULL
                )
              `;
              reverseChanges.push({
                op: "add",
                lineId: change.lineId,
                text: restoredText,
                topic: change.previousTopic ?? null,
              });
            } else if (change.op === "edit" || change.op === "merge") {
              const restoredText = change.previousText ?? change.text;
              const restoredTopic =
                change.previousTopic === undefined ? undefined : change.previousTopic;
              if (restoredTopic === undefined) {
                yield* sql`
                  UPDATE bot_collab_memory_lines
                  SET text = ${restoredText},
                      batch_id = ${input.undoBatchId},
                      updated_at = ${input.now}
                  WHERE id = ${change.lineId} AND bot_id = ${input.botId}
                `;
              } else {
                const kind: BotMemoryKind = restoredTopic ? "topic" : "always";
                yield* sql`
                  UPDATE bot_collab_memory_lines
                  SET text = ${restoredText},
                      kind = ${kind},
                      topic = ${restoredTopic},
                      topic_title = ${change.previousTopicTitle ?? restoredTopic},
                      batch_id = ${input.undoBatchId},
                      updated_at = ${input.now}
                  WHERE id = ${change.lineId} AND bot_id = ${input.botId}
                `;
              }
              reverseChanges.push({
                op: "edit",
                lineId: change.lineId,
                text: restoredText,
                previousText: change.text,
              });
            } else if (change.op === "move_to_topic") {
              const prevTopic = change.previousTopic ?? null;
              const prevKind: BotMemoryKind = prevTopic ? "topic" : "always";
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = ${prevKind},
                    topic = ${prevTopic},
                    topic_title = ${change.previousTopicTitle ?? prevTopic},
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "move_to_topic",
                lineId: change.lineId,
                text: change.text,
                topic: prevTopic,
                previousTopic: change.topic ?? null,
              });
            } else if (change.op === "archive") {
              const prevKind: BotMemoryKind = change.previousTopic ? "topic" : "always";
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = ${prevKind},
                    text = COALESCE(archived_from_text, text),
                    archived_at = NULL,
                    archive_reason = NULL,
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "restore",
                lineId: change.lineId,
                text: change.previousText ?? change.text,
              });
            } else if (change.op === "restore") {
              yield* sql`
                UPDATE bot_collab_memory_lines
                SET kind = 'archived',
                    archived_at = ${input.now},
                    batch_id = ${input.undoBatchId},
                    updated_at = ${input.now}
                WHERE id = ${change.lineId} AND bot_id = ${input.botId}
              `;
              reverseChanges.push({
                op: "archive",
                lineId: change.lineId,
                text: change.text,
              });
            }
          }
          if (reverseChanges.length === 0) return null;
          yield* sql`
            UPDATE bot_collab_memory_batches
            SET undone_by_batch_id = ${input.undoBatchId}
            WHERE id = ${batch.id}
          `;
          const undoBatch: BotMemoryBatchRecord = {
            id: input.undoBatchId,
            botId: input.botId,
            source: "undo",
            summary: `Reverted: ${batch.summary}`,
            threadId: batch.threadId,
            runId: null,
            messageId: null,
            changes: reverseChanges,
            undoneByBatchId: null,
            revertsBatchId: batch.id,
            createdAt: input.now,
          };
          yield* sql`
            INSERT INTO bot_collab_memory_batches (
              id, bot_id, source, summary, thread_id, run_id, message_id,
              changes_json, undone_by_batch_id, reverts_batch_id, created_at
            ) VALUES (
              ${undoBatch.id}, ${undoBatch.botId}, ${undoBatch.source}, ${undoBatch.summary},
              ${undoBatch.threadId}, NULL, NULL, ${encodeJson(undoBatch.changes)},
              NULL, ${undoBatch.revertsBatchId}, ${undoBatch.createdAt}
            )
          `;
          const rows = yield* sql<RawMemoryLineRow>`
            SELECT * FROM bot_collab_memory_lines
            WHERE bot_id = ${input.botId}
            ORDER BY created_at ASC, id ASC
          `;
          return { undoBatch, lines: rows.map(decodeMemoryLine) };
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const createPeerRequest: BotCollabStore["Service"]["createPeerRequest"] = (req) =>
    sql`
      INSERT INTO bot_collab_peer_requests (
        id, kind, from_bot_id, to_bot_id, from_thread_id, to_thread_id,
        title, body, status, reply, refusal_reason, item_id, created_at, resolved_at
      ) VALUES (
        ${req.id}, ${req.kind}, ${req.fromBotId}, ${req.toBotId},
        ${req.fromThreadId}, ${req.toThreadId}, ${req.title}, ${req.body},
        ${req.status}, ${req.reply}, ${req.refusalReason}, ${req.itemId},
        ${req.createdAt}, ${req.resolvedAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(req),
      Effect.orDie,
    );

  const getPeerRequest: BotCollabStore["Service"]["getPeerRequest"] = (requestId) =>
    sql<RawPeerRequestRow>`
      SELECT * FROM bot_collab_peer_requests WHERE id = ${requestId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodePeerRequest(rows[0]) : null)),
      Effect.orDie,
    );

  const listPendingPeerRequests: BotCollabStore["Service"]["listPendingPeerRequests"] = () =>
    sql<RawPeerRequestRow>`
      SELECT * FROM bot_collab_peer_requests WHERE status = 'pending' ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodePeerRequest)),
      Effect.orDie,
    );

  const countPeerRequestsSince: BotCollabStore["Service"]["countPeerRequestsSince"] = (input) =>
    sql<{ readonly total: number }>`
      SELECT COUNT(*) AS total FROM bot_collab_peer_requests
      WHERE from_bot_id = ${input.fromBotId} AND to_bot_id = ${input.toBotId}
        AND created_at >= ${input.sinceIso}
    `.pipe(
      Effect.map((rows) => Number(rows[0]?.total ?? 0)),
      Effect.orDie,
    );

  const resolvePeerRequest: BotCollabStore["Service"]["resolvePeerRequest"] = (input) =>
    sql<RawPeerRequestRow>`
      UPDATE bot_collab_peer_requests
      SET status = ${input.status},
          reply = COALESCE(${input.reply ?? null}, reply),
          refusal_reason = COALESCE(${input.refusalReason ?? null}, refusal_reason),
          item_id = COALESCE(${input.itemId ?? null}, item_id),
          resolved_at = ${input.now}
      WHERE id = ${input.requestId}
      RETURNING *
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) snapshotVersion += 1;
        return rows[0] ? decodePeerRequest(rows[0]) : null;
      }),
      Effect.orDie,
    );

  // Timeline records
  // Every conversation line passes here, so a worker's question, an approval or an answer that
  // carries a password is blanked before it is stored or sent to a browser.
  const secretRedactor = Effect.promise(() => BotVault.secretRedactor());

  const insertTimelineRecord: BotCollabStore["Service"]["insertTimelineRecord"] = Effect.fn(
    "BotCollabStore.insertTimelineRecord",
  )(function* (unsafeRecord) {
    const hide = yield* secretRedactor;
    const record = {
      ...unsafeRecord,
      title: hide(unsafeRecord.title),
      detail: unsafeRecord.detail === null ? null : hide(unsafeRecord.detail),
      secondaryDetail:
        unsafeRecord.secondaryDetail === null ? null : hide(unsafeRecord.secondaryDetail),
    };
    return yield* insertSafeTimelineRecord(record);
  });

  const insertSafeTimelineRecord = (record: BotTimelineRecord) =>
    sql`
      INSERT OR IGNORE INTO bot_collab_timeline (
        id, bot_id, thread_id, kind, anchor_run_id, anchor_message_id,
        title, detail, secondary_detail, status, no_action_needed,
        related_task_id, related_peer_bot_id, related_peer_request_id,
        related_batch_id, related_thread_id, looked_at, found, created_at, updated_at
      ) VALUES (
        ${record.id}, ${record.botId}, ${record.threadId}, ${record.kind},
        ${record.anchorRunId}, ${record.anchorMessageId}, ${record.title},
        ${record.detail}, ${record.secondaryDetail}, ${record.status},
        ${record.noActionNeeded ? 1 : 0}, ${record.relatedTaskId},
        ${record.relatedPeerBotId}, ${record.relatedPeerRequestId},
        ${record.relatedBatchId}, ${record.relatedThreadId ?? null}, ${record.lookedAt}, ${record.found},
        ${record.createdAt}, ${record.updatedAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(record),
      Effect.orDie,
    );

  const updateTimelineRecord: BotCollabStore["Service"]["updateTimelineRecord"] = Effect.fn(
    "BotCollabStore.updateTimelineRecord",
  )(function* (unsafeInput) {
    const hide = yield* secretRedactor;
    const hideOptional = <T extends string | null | undefined>(text: T) =>
      (typeof text === "string" ? hide(text) : text) as T;
    return yield* updateSafeTimelineRecord({
      ...unsafeInput,
      title: hideOptional(unsafeInput.title),
      detail: hideOptional(unsafeInput.detail),
      secondaryDetail: hideOptional(unsafeInput.secondaryDetail),
    });
  });

  const updateSafeTimelineRecord = (
    input: Parameters<BotCollabStore["Service"]["updateTimelineRecord"]>[0],
  ) =>
    sql<RawTimelineRow>`
      UPDATE bot_collab_timeline
      SET anchor_run_id = CASE WHEN ${input.anchorRunId !== undefined ? 1 : 0} = 1 THEN ${input.anchorRunId ?? null} ELSE anchor_run_id END,
          title = COALESCE(${input.title ?? null}, title),
          detail = CASE WHEN ${input.detail !== undefined ? 1 : 0} = 1 THEN ${input.detail ?? null} ELSE detail END,
          secondary_detail = CASE WHEN ${input.secondaryDetail !== undefined ? 1 : 0} = 1 THEN ${input.secondaryDetail ?? null} ELSE secondary_detail END,
          status = COALESCE(${input.status ?? null}, status),
          no_action_needed = CASE WHEN ${input.noActionNeeded !== undefined ? 1 : 0} = 1 THEN ${input.noActionNeeded ? 1 : 0} ELSE no_action_needed END,
          looked_at = CASE WHEN ${input.lookedAt !== undefined ? 1 : 0} = 1 THEN ${input.lookedAt ?? null} ELSE looked_at END,
          found = CASE WHEN ${input.found !== undefined ? 1 : 0} = 1 THEN ${input.found ?? null} ELSE found END,
          related_batch_id = CASE WHEN ${input.relatedBatchId !== undefined ? 1 : 0} = 1 THEN ${input.relatedBatchId ?? null} ELSE related_batch_id END,
          updated_at = ${input.now}
      WHERE id = ${input.id}
      RETURNING *
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) snapshotVersion += 1;
        return rows[0] ? decodeTimeline(rows[0]) : null;
      }),
      Effect.orDie,
    );

  const findTimelineByTaskAndKind: BotCollabStore["Service"]["findTimelineByTaskAndKind"] = (
    input,
  ) =>
    sql<RawTimelineRow>`
      SELECT * FROM bot_collab_timeline
      WHERE related_task_id = ${input.relatedTaskId} AND kind = ${input.kind}
      ORDER BY created_at DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const findTimelineByPeerRequest: BotCollabStore["Service"]["findTimelineByPeerRequest"] = (
    peerRequestId,
  ) =>
    sql<RawTimelineRow>`
      SELECT * FROM bot_collab_timeline
      WHERE related_peer_request_id = ${peerRequestId}
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTimeline)),
      Effect.orDie,
    );

  const getLatestRunningPatrolTimeline: BotCollabStore["Service"]["getLatestRunningPatrolTimeline"] =
    (botId) =>
      sql<RawTimelineRow>`
        SELECT * FROM bot_collab_timeline
        WHERE bot_id = ${botId} AND kind = 'patrol_divider' AND status = 'running'
        ORDER BY created_at DESC LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
        Effect.orDie,
      );

  const getReadyWrapUpForThread: BotCollabStore["Service"]["getReadyWrapUpForThread"] = (
    threadId,
  ) =>
    sql<RawTimelineRow>`
      SELECT t.* FROM bot_collab_bots b
      JOIN bot_collab_pending_wrap_ups w ON w.bot_id = b.id
      JOIN bot_collab_timeline t ON t.id = w.ready_record_id AND t.status = 'ready'
      WHERE b.home_thread_id = ${threadId} AND b.deleted_at IS NULL AND b.paused = 0
        AND COALESCE(json_extract(b.wrap_up_json, '$.on'), 1) = 1
        AND NOT EXISTS (
          SELECT 1 FROM bot_collab_items i
          WHERE i.bot_id = b.id AND i.state NOT IN ('done', 'dropped')
        )
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const getTimelineRecord: BotCollabStore["Service"]["getTimelineRecord"] = (id) =>
    sql<RawTimelineRow>`SELECT * FROM bot_collab_timeline WHERE id = ${id}`.pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

  const getLatestTimelineOfKind: BotCollabStore["Service"]["getLatestTimelineOfKind"] = (input) =>
    (input.status === undefined
      ? sql<RawTimelineRow>`
          SELECT * FROM bot_collab_timeline
          WHERE bot_id = ${input.botId} AND kind = ${input.kind}
          ORDER BY created_at DESC LIMIT 1
        `
      : sql<RawTimelineRow>`
          SELECT * FROM bot_collab_timeline
          WHERE bot_id = ${input.botId} AND kind = ${input.kind} AND status = ${input.status}
          ORDER BY created_at DESC LIMIT 1
        `
    ).pipe(
      Effect.map((rows) => (rows[0] ? decodeTimeline(rows[0]) : null)),
      Effect.orDie,
    );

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

  const listUncleanedFinishedTasks: BotCollabStore["Service"]["listUncleanedFinishedTasks"] = () =>
    sql<RawTaskRow>`
        SELECT * FROM bot_collab_tasks
        WHERE status IN ('completed', 'failed', 'cancelled')
          AND worktree_path IS NOT NULL
          AND worktree_cleaned_at IS NULL
        ORDER BY updated_at ASC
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
          // An Item that is gone, someone else's or closed refuses the whole batch before any write.
          for (const link of input.itemLinks ?? []) {
            const itemRows = yield* sql<RawItemRow>`
              SELECT * FROM bot_collab_items WHERE id = ${link.itemId} LIMIT 1
            `;
            const item = itemRows[0];
            if (!item || item.bot_id !== link.botId) {
              return { rejected: { itemId: link.itemId, reason: "not_found" as const } };
            }
            if (item.state === "done" || item.state === "dropped") {
              return { rejected: { itemId: link.itemId, reason: "closed" as const } };
            }
          }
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
                stuck_notified_at, repo_path, repo_key, target_branch, scope_json, target_reason, sort_order, created_at, updated_at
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

          for (const link of input.itemLinks ?? []) {
            const itemRows = yield* sql<RawItemRow>`
              SELECT * FROM bot_collab_items WHERE id = ${link.itemId} LIMIT 1
            `;
            const item = itemRows[0] ? decodeItem(itemRows[0]) : null;
            if (!item) continue;
            const taskIds = [...new Set([...(item.workerTaskIds ?? []), ...link.taskIds])];
            yield* sql`
              UPDATE bot_collab_items
              SET assignee_type = 'worker',
                  assignee_label = ${link.assigneeLabel},
                  worker_task_id = ${link.workerTaskId},
                  worker_task_ids_json = ${encodeJson(taskIds)},
                  auto_close = CASE WHEN ${link.autoClose ? 1 : 0} = 1 THEN 1 ELSE auto_close END,
                  state = CASE WHEN state = 'stale' THEN 'in_progress' ELSE state END,
                  last_moved_at = ${input.now},
                  updated_at = ${input.now}
              WHERE id = ${link.itemId}
            `;
          }
          return { rejected: null };
        }),
      )
      .pipe(
        Effect.tap((res) => bumpSnapshotIf(res.rejected === null)),
        Effect.orDie,
      );

  const claimTaskForLaunch: BotCollabStore["Service"]["claimTaskForLaunch"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const candidate = yield* getTask(input.taskId);
          if (!candidate) return null;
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
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.taskId,
            eventType: "task.cancelled",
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
          yield* insertEventRow({
            runId: input.runId,
            taskId: input.sourceTaskId,
            eventType: "task.cancelled",
            payload: { reason: "merged", mergedIntoTaskId: input.targetTaskId },
            createdAt: input.now,
          });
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

  const submitWorkerDoneOnce: BotCollabStore["Service"]["submitWorkerDoneOnce"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly id: string; readonly run_id: string }>`
            UPDATE bot_collab_tasks
            SET
              status = ${input.holdForMerge ? "running" : input.resultStatus},
              result_status = ${input.resultStatus},
              summary = ${input.summary},
              result = ${input.result},
              changed_files_json = ${encodeJson(input.changedFiles)},
              worker_done_submitted_at = ${input.now},
              error_message = ${input.resultStatus === "failed" ? input.summary : null},
              last_activity_at = ${input.now},
              stuck_notified_at = NULL,
              merge_state = ${input.holdForMerge ? "merging" : null},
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
              AND (worker_done_submitted_at IS NULL OR merge_state = 'conflict')
            RETURNING id, run_id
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

  const markTaskMergeFailed: BotCollabStore["Service"]["markTaskMergeFailed"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = ${input.status},
              merge_state = 'conflict',
              merge_note = ${input.note},
              merge_stage = NULL,
              merge_expected_tip = NULL,
              merge_verified_sha = NULL,
              merge_blocked_since = NULL,
              merge_retry_at = NULL,
              merge_blocked_count = 0,
              merge_attempts = COALESCE(merge_attempts, 0) + 1,
              pre_commit_exit_code = COALESCE(${input.preCommitExitCode ?? null}, pre_commit_exit_code),
              last_activity_at = ${input.now},
              stuck_notified_at = ${input.status === "stuck" ? input.now : null},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'running'
              AND merge_state = 'merging'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merge_conflict",
            payload: {
              note: input.note,
              status: input.status,
              preCommitExitCode: input.preCommitExitCode ?? null,
            },
            createdAt: input.now,
          });
          if (input.outbox) yield* insertOutboxRow(input.outbox);
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const markTaskMerged: BotCollabStore["Service"]["markTaskMerged"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawTaskRow>`
            UPDATE bot_collab_tasks
            SET
              status = 'completed',
              merge_state = 'merged',
              merge_note = ${input.note},
              merged_commit_sha = ${input.mergedCommitSha ?? null},
              pre_commit_exit_code = ${input.preCommitExitCode ?? null},
              merge_stage = NULL,
              worktree_cleaned_at = CASE
                WHEN ${input.removedPaths ? 1 : 0} = 1 THEN COALESCE(worktree_cleaned_at, ${input.now})
                ELSE worktree_cleaned_at
              END,
              last_activity_at = ${input.now},
              updated_at = ${input.now}
            WHERE id = ${input.taskId}
              AND status = 'running'
              AND merge_state = 'merging'
            RETURNING *
          `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.merged",
            payload: {
              note: input.note,
              mergedCommitSha: input.mergedCommitSha ?? null,
              preCommitExitCode: input.preCommitExitCode ?? null,
            },
            createdAt: input.now,
          });
          if (input.removedPaths) {
            yield* insertEventRow({
              runId: row.run_id,
              taskId: row.id,
              eventType: "task.worktree_cleaned",
              payload: { removedPaths: input.removedPaths },
              createdAt: input.now,
            });
          }
          if (input.outbox) yield* insertOutboxRow(input.outbox);
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const recordMergeStage: BotCollabStore["Service"]["recordMergeStage"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET
        merge_stage = ${input.stage},
        merge_expected_tip = ${input.expectedTip},
        merge_verified_sha = ${input.verifiedSha},
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND merge_state = 'merging'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const recordMergeBlocked: BotCollabStore["Service"]["recordMergeBlocked"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_tasks
      SET
        merge_stage = NULL,
        merge_expected_tip = NULL,
        merge_verified_sha = NULL,
        merge_blocked_since = COALESCE(merge_blocked_since, ${input.since}),
        merge_retry_at = ${input.retryAt},
        merge_blocked_count = COALESCE(merge_blocked_count, 0) + 1,
        merge_note = ${input.note},
        updated_at = ${input.now}
      WHERE id = ${input.taskId}
        AND status = 'running'
        AND merge_state = 'merging'
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.tap(bumpSnapshotIf),
      Effect.orDie,
    );

  const recordTaskModelFallback: BotCollabStore["Service"]["recordTaskModelFallback"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = input.resetForRelaunch
            ? yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${input.from},
                  model_fallback_reason = ${input.reason},
                  status = 'queued',
                  dispatch_id = NULL,
                  worker_thread_id = NULL,
                  worker_done_submitted_at = NULL,
                  error_message = NULL,
                  stuck_notified_at = NULL,
                  last_activity_at = ${input.now},
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = 0
                RETURNING *
              `
            : yield* sql<RawTaskRow>`
                UPDATE bot_collab_tasks
                SET
                  model_fallback_count = COALESCE(model_fallback_count, 0) + 1,
                  model_fallback_from = ${input.from},
                  model_fallback_reason = ${input.reason},
                  updated_at = ${input.now}
                WHERE id = ${input.taskId}
                  AND COALESCE(model_fallback_count, 0) = 0
                RETURNING *
              `;
          const row = rows[0];
          if (!row) return null;
          yield* insertEventRow({
            runId: row.run_id,
            taskId: row.id,
            eventType: "task.model_fallback",
            payload: { from: input.from, reason: input.reason },
            createdAt: input.now,
          });
          return decodeTask(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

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

  const getRepoPostMergeEnabled: BotCollabStore["Service"]["getRepoPostMergeEnabled"] = (
    repoPath,
  ) =>
    sql<{ readonly post_merge_enabled: number }>`
      SELECT post_merge_enabled FROM bot_collab_repo_settings WHERE repo_path = ${repoPath} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? rows[0].post_merge_enabled === 1 : null)),
      Effect.orDie,
    );

  const setRepoPostMergeEnabled: BotCollabStore["Service"]["setRepoPostMergeEnabled"] = (input) =>
    sql`
      INSERT INTO bot_collab_repo_settings (repo_path, post_merge_enabled, updated_at)
      VALUES (${input.repoPath}, ${input.enabled ? 1 : 0}, ${input.now})
      ON CONFLICT(repo_path) DO UPDATE SET
        post_merge_enabled = excluded.post_merge_enabled,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const listMergingTasks: BotCollabStore["Service"]["listMergingTasks"] = () =>
    sql<RawTaskRow>`
      SELECT * FROM bot_collab_tasks
      WHERE status = 'running' AND merge_state = 'merging'
      ORDER BY updated_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeTask)),
      Effect.orDie,
    );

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
        AND dedupe_key LIKE ${`reply-batch:${input.taskId}:${input.dispatchId}:%`}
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
      SELECT * FROM bot_collab_outbox WHERE dedupe_key = ${dedupeKey} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeOutbox(rows[0]) : null)),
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

  const enqueueWakeMerging: BotCollabStore["Service"]["enqueueWakeMerging"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const same = yield* sql<{ readonly id: string }>`
            SELECT id FROM bot_collab_outbox WHERE dedupe_key = ${input.dedupeKey} LIMIT 1
          `;
          if (same.length > 0) return;
          if (input.taskId !== null) {
            const merged = yield* sql<{ readonly id: string }>`
              UPDATE bot_collab_outbox
              SET text = text || char(10) || char(10) || ${input.text}
              WHERE id = (
                SELECT id FROM bot_collab_outbox
                WHERE kind = 'coordinator_wake'
                  AND status = 'pending'
                  AND target_thread_id = ${input.targetThreadId}
                  AND task_id = ${input.taskId}
                ORDER BY created_at ASC
                LIMIT 1
              )
              RETURNING id
            `;
            if (merged.length > 0) return;
          }
          yield* insertOutboxRow(input);
        }),
      )
      .pipe(Effect.orDie);

  const addQuietEvent: BotCollabStore["Service"]["addQuietEvent"] = (input) =>
    sql<{ readonly id: string }>`
      INSERT OR IGNORE INTO bot_collab_quiet_events (id, thread_id, dedupe_key, text, created_at)
      VALUES (${input.id}, ${input.threadId}, ${input.dedupeKey}, ${input.text}, ${input.createdAt})
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const hasQuietEvent: BotCollabStore["Service"]["hasQuietEvent"] = (dedupeKey) =>
    sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM bot_collab_quiet_events WHERE dedupe_key = ${dedupeKey} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const hasQuietEventLike: BotCollabStore["Service"]["hasQuietEventLike"] = (prefix) =>
    sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM bot_collab_quiet_events
      WHERE substr(dedupe_key, 1, ${prefix.length}) = ${prefix}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const listUndeliveredQuietEvents: BotCollabStore["Service"]["listUndeliveredQuietEvents"] = (
    threadId,
  ) =>
    sql<{ readonly text: string; readonly created_at: string }>`
      SELECT text, created_at FROM bot_collab_quiet_events
      WHERE thread_id = ${threadId} AND delivered_at IS NULL AND text <> ''
      ORDER BY created_at ASC
      LIMIT 200
    `.pipe(
      Effect.map((rows) => rows.map((row) => ({ text: row.text, createdAt: row.created_at }))),
      Effect.orDie,
    );

  const markQuietEventsDelivered: BotCollabStore["Service"]["markQuietEventsDelivered"] = (input) =>
    sql`
      UPDATE bot_collab_quiet_events
      SET delivered_at = ${input.now}, text = ''
      WHERE thread_id = ${input.threadId}
        AND delivered_at IS NULL
        AND created_at <= ${input.uptoIso}
    `.pipe(Effect.asVoid, Effect.orDie);

  const appendLineToPendingWake: BotCollabStore["Service"]["appendLineToPendingWake"] = Effect.fn(
    "BotCollabStore.appendLineToPendingWake",
  )(function* (input) {
    for (const dedupeKey of input.dedupeKeys) {
      const rows = yield* sql<{ readonly id: string }>`
        UPDATE bot_collab_outbox
        SET text = text || char(10) || ${input.line}
        WHERE dedupe_key = ${dedupeKey}
          AND kind = 'coordinator_wake'
          AND status = 'pending'
        RETURNING id
      `;
      if (rows.length > 0) return true;
    }
    return false;
  }, Effect.orDie);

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
    const {
      bots,
      runs,
      tasks,
      questions,
      gates,
      events,
      items,
      memoryLines,
      memoryBatches,
      peerRequests,
      timelineRecords,
      ownedThreads,
    } = yield* Effect.all({
      bots: sql<RawBotRow>`
        SELECT * FROM bot_collab_bots
        WHERE deleted_at IS NULL
        ORDER BY created_at ASC
      `,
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
      items: coordinatorThreadId
        ? sql<RawItemRow>`
            SELECT i.* FROM bot_collab_items i
            JOIN bot_collab_bots b ON b.id = i.bot_id
            WHERE b.home_thread_id = ${coordinatorThreadId} AND b.deleted_at IS NULL
            ORDER BY i.number ASC
          `
        : sql<RawItemRow>`
            SELECT i.* FROM bot_collab_items i
            JOIN bot_collab_bots b ON b.id = i.bot_id
            WHERE b.deleted_at IS NULL
            ORDER BY i.number ASC
          `,
      memoryLines: coordinatorThreadId
        ? sql<RawMemoryLineRow>`
            SELECT m.* FROM bot_collab_memory_lines m
            JOIN bot_collab_bots b ON b.id = m.bot_id
            WHERE b.home_thread_id = ${coordinatorThreadId} AND b.deleted_at IS NULL
            ORDER BY m.created_at ASC, m.id ASC
          `
        : sql<RawMemoryLineRow>`
            SELECT m.* FROM bot_collab_memory_lines m
            JOIN bot_collab_bots b ON b.id = m.bot_id
            WHERE b.deleted_at IS NULL
            ORDER BY m.created_at ASC, m.id ASC
          `,
      memoryBatches: coordinatorThreadId
        ? sql<RawMemoryBatchRow>`
            SELECT mb.* FROM bot_collab_memory_batches mb
            JOIN bot_collab_bots b ON b.id = mb.bot_id
            WHERE b.home_thread_id = ${coordinatorThreadId} AND b.deleted_at IS NULL
            ORDER BY mb.created_at DESC
            LIMIT 200
          `
        : sql<RawMemoryBatchRow>`
            SELECT mb.* FROM bot_collab_memory_batches mb
            JOIN bot_collab_bots b ON b.id = mb.bot_id
            WHERE b.deleted_at IS NULL
            ORDER BY mb.created_at DESC
            LIMIT 200
          `,
      peerRequests: coordinatorThreadId
        ? sql<RawPeerRequestRow>`
            SELECT * FROM bot_collab_peer_requests
            WHERE from_thread_id = ${coordinatorThreadId} OR to_thread_id = ${coordinatorThreadId}
            ORDER BY created_at DESC
            LIMIT 200
          `
        : sql<RawPeerRequestRow>`
            SELECT * FROM bot_collab_peer_requests
            ORDER BY created_at DESC
            LIMIT 200
          `,
      timelineRecords: coordinatorThreadId
        ? sql<RawTimelineRow>`
            SELECT t.* FROM bot_collab_timeline t
            WHERE t.thread_id = ${coordinatorThreadId}
              AND (t.kind != 'wrap_up' OR t.status != 'ready' OR EXISTS (
                SELECT 1 FROM bot_collab_pending_wrap_ups w
                WHERE w.bot_id = t.bot_id AND w.ready_record_id = t.id
              ))
            ORDER BY t.created_at ASC
            LIMIT 400
          `
        : sql<RawTimelineRow>`
            SELECT t.* FROM bot_collab_timeline t
            JOIN bot_collab_bots b ON b.id = t.bot_id
            WHERE b.deleted_at IS NULL
              AND (t.kind != 'wrap_up' OR t.status != 'ready' OR EXISTS (
                SELECT 1 FROM bot_collab_pending_wrap_ups w
                WHERE w.bot_id = t.bot_id AND w.ready_record_id = t.id
              ))
            ORDER BY t.created_at ASC
            LIMIT 1000
          `,
      // Every thread a live Bot runs for itself, unbounded, so clients can keep them all out of
      // the owner's thread list however old they are.
      ownedThreads: sql<RawOwnedThreadRow>`
        SELECT DISTINCT t.worker_thread_id AS thread_id, b.id AS bot_id, 'worker' AS kind
        FROM bot_collab_tasks t
        JOIN bot_collab_runs r ON r.id = t.run_id
        JOIN bot_collab_bots b ON b.home_thread_id = r.coordinator_thread_id
        WHERE t.worker_thread_id IS NOT NULL AND b.deleted_at IS NULL
        UNION
        SELECT DISTINCT tl.related_thread_id AS thread_id, b.id AS bot_id, 'upkeep' AS kind
        FROM bot_collab_timeline tl
        JOIN bot_collab_bots b ON b.id = tl.bot_id
        WHERE tl.kind = 'upkeep_run' AND tl.related_thread_id IS NOT NULL AND b.deleted_at IS NULL
      `,
    });
    return {
      version: snapshotVersion,
      bots: bots.map(decodeBot),
      runs: runs.map(decodeRun),
      tasks: tasks.map(decodeTask),
      questions: questions.map(decodeQuestion),
      gates: gates.map(decodeGate),
      events: events.map(decodeEvent),
      items: items.map(decodeItem),
      memoryLines: memoryLines.map(decodeMemoryLine),
      memoryBatches: memoryBatches.map(decodeMemoryBatch),
      peerRequests: peerRequests.map(decodePeerRequest),
      timelineRecords: timelineRecords.map(decodeTimeline),
      ownedThreads: ownedThreads.map((row) => ({
        threadId: row.thread_id,
        botId: row.bot_id,
        kind: row.kind,
      })),
      patrolNextRunByBotId: {},
      tidyNextRunByBotId: {},
    } satisfies BotCollabSnapshot;
  }, Effect.orDie);

  return BotCollabStore.of({
    ensureSchema,
    getSnapshot,
    listBots,
    getBot,
    getBotByHomeThread,
    insertBot,
    updateBot,
    recordTidyRunCompletion,
    recordPatrolRunCompletion,
    setRoutineTaskId,
    softDeleteBot,
    openItem,
    updateItem,
    getItem,
    getItemByWorkerTask,
    listItemsByBot,
    getPendingWrapUp,
    listPendingWrapUpBotIds,
    finishPendingWrapUp,
    getReadyWrapUpForThread,
    getTimelineRecord,
    linkItemRun,
    listItemRunsByBot,
    listOpenItemsForTask,
    markStaleItems,
    listMemoryLines,
    getMemoryLine,
    seedMemoryLinesIfEmpty,
    applyMemoryChanges,
    getMemoryBatch,
    undoMemoryBatch,
    createPeerRequest,
    getPeerRequest,
    listPendingPeerRequests,
    countPeerRequestsSince,
    resolvePeerRequest,
    insertTimelineRecord,
    updateTimelineRecord,
    findTimelineByTaskAndKind,
    findTimelineByPeerRequest,
    getLatestRunningPatrolTimeline,
    getRun,
    getActiveRunByCoordinator,
    getLatestTimelineOfKind,
    listTasksByCoordinator,
    updateRunStatus,
    getTask,
    getTaskByWorkerThread,
    listTasksByRun,
    listActiveTasks,
    listUncleanedFinishedTasks,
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
    amendQueuedTaskAtomically,
    cancelQueuedTaskAtomically,
    mergeQueuedTasksAtomically,
    reorderQueuedTasksAtomically,
    markTaskWorktreeCleaned,
    submitWorkerDoneOnce,
    setTaskQueue,
    markTaskMergeFailed,
    markTaskMerged,
    recordMergeStage,
    recordMergeBlocked,
    recordTaskModelFallback,
    retryFailedTask,
    dismissFailedTask,
    resumeConflictedTask,
    getRepoPostMergeEnabled,
    setRepoPostMergeEnabled,
    listMergingTasks,
    getQuestion,
    listQuestionsByDispatch,
    hasPendingWorkerReply,
    hasPendingCoordinatorWake,
    hasPendingQuestionsForCoordinator,
    hasPendingGatesForCoordinator,
    listPendingQuestionsForCoordinator,
    getOutboxByDedupeKey,
    askQuestionAtomically,
    answerQuestionAtomically,
    getGate,
    listGatesByRun,
    createGateAndBlockTasks,
    resolveGateAndUpdateTasks,
    appendEvent,
    enqueueOutbox,
    enqueueWakeMerging,
    addQuietEvent,
    hasQuietEvent,
    hasQuietEventLike,
    listUndeliveredQuietEvents,
    markQuietEventsDelivered,
    appendLineToPendingWake,
    listPendingOutbox,
    markOutboxDelivered,
    markOutboxRetry,
    markOutboxDead,
    getCheckpoint,
    saveCheckpoint,
  });
});

export const layer = Layer.effect(BotCollabStore, make);
