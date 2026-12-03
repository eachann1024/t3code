import {
  DEFAULT_BOT_STALE_AFTER_DAYS,
  decodeBotBoard,
  decodeBotOverrideKeys,
  decodeBotPatrolSettings,
  decodeBotStaleAfterDays,
  decodeBotStaleItemsSettings,
  decodeBotTidySettings,
  decodeBotWrapUpSettings,
  type BotStaleItemsSettings,
  type ModelSelection,
  type OrchestrationV2LinkOrigin,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { inferBotOverrides } from "./BotGlobalDefaults.ts";
import type { TaskLifecycleState } from "../orchestration-v2/taskLifecycle.ts";
import {
  type BotAvatarSpec,
  type BotCollabEventRecord,
  type BotGateRecord,
  type BotGateStatus,
  type BotItemAssigneeType,
  type BotItemIteration,
  type BotItemOrigin,
  type BotItemRecord,
  type BotItemState,
  type BotMemoryBatchRecord,
  type BotMemoryChangeItem,
  type BotMemoryKind,
  type BotMemoryLineRecord,
  type BotMemorySource,
  type BotOutboxKind,
  type BotOutboxRecord,
  type BotOutboxStatus,
  type BotOwnedThreadKind,
  type BotPeerRequestKind,
  type BotPeerRequestRecord,
  type BotPeerRequestStatus,
  type BotQuestionRecord,
  type BotRecord,
  type BotRunRecord,
  type BotRunStatus,
  type BotTaskMergeStage,
  type BotTaskMergeState,
  type BotTaskQueue,
  type BotTaskRecord,
  type BotTaskStatus,
  type BotTaskTarget,
  type BotTeamChangeFields,
  type BotTeamChangeRecord,
  type BotTimelineRecord,
  type BotTimelineRecordKind,
} from "./types.ts";
import type { BotTaskKind } from "./BotModelRouting.ts";

export interface RawBotRow {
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
  readonly overrides_json?: string | null | undefined;
  readonly stale_after_days: number | null;
  readonly stale_items_on?: number | null | undefined;
  readonly wrap_up_json?: string | null | undefined;
  readonly work_limit_minutes?: number | null | undefined;
  readonly next_item_number: number;
  readonly paused: number;
  readonly sidebar_order?: number | null;
  readonly role?: string | null;
  readonly created_by_bot_id?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

export interface RawItemRow {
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
  readonly conclusion?: string | null;
  readonly board_json?: string | null;
  readonly iterations_json?: string | null;
  readonly seen_at?: string | null;
  readonly last_moved_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

export interface RawMemoryLineRow {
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

export interface RawMemoryBatchRow {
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

export interface RawPeerRequestRow {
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

export interface RawTimelineRow {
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

export interface RawOwnedThreadRow {
  readonly thread_id: string;
  readonly bot_id: string;
  readonly kind: BotOwnedThreadKind;
  readonly task_id: string | null;
}

export interface RawRunRow {
  readonly id: string;
  readonly project_id: string;
  readonly coordinator_thread_id: string;
  readonly objective: string;
  readonly status: BotRunStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RawTaskRow {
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
  readonly model_fallback_to?: string | null;
  readonly model_fallback_reason?: string | null;
  readonly model_tried_json?: string | null;
  readonly target_reason?: string | null;
  readonly kind?: BotTaskKind | null;
  readonly queue_json: string | null;
  readonly sort_order?: number | null;
  readonly needs_coordinator?: number | null;
  readonly needs_coordinator_reason?: string | null;
  readonly work_elapsed_ms?: number | null;
  readonly work_counting_since?: string | null;
  readonly work_alerts_sent?: number | null;
  readonly takeover_state?: string | null;
  readonly merge_started_at?: string | null;
  readonly merge_alerts_sent?: number | null;
  readonly board_json?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RawQuestionRow {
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

export interface RawGateRow {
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

export interface RawEventRow {
  readonly seq: number;
  readonly run_id: string;
  readonly task_id: string | null;
  readonly event_type: string;
  readonly payload_json: string;
  readonly created_at: string;
}

export interface RawOutboxRow {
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
  readonly send_attempted: number;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly next_attempt_at_ms: number;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

export interface RawColumnRow {
  readonly name: string;
}

export interface RawCountRow {
  readonly cnt: number;
}

export interface RawCheckpointRow {
  readonly last_sequence: number;
}

/** The answer T3 records for a question still open when its worker finishes. */
export const SETTLED_BEFORE_REPLY_ANSWER = "[worker settled before reply]";
export const OUTBOX_QUEUE_NOTICE_PREFIX = "bot:outbox-queue:";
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
  /** Title of this dispatch as one iteration of the Item. */
  readonly iterationTitle: string;
  /** The coordinator turn the dispatch came from; two dispatches of one turn are one iteration. */
  readonly originRunId: string | null;
  readonly autoClose: boolean;
}

export type DispatchBatchResult =
  | { readonly outcome: "created"; readonly itemLinks: ReadonlyArray<DispatchItemLink> }
  | { readonly outcome: "existing"; readonly run: BotRunRecord }
  | { readonly outcome: "duplicate"; readonly itemId: string; readonly taskId: string }
  | {
      readonly outcome: "rejected";
      readonly itemId: string;
      readonly reason: "not_found" | "closed";
    };

export function botTaskLifecycleState(
  task: Pick<BotTaskRecord, "status" | "mergeState">,
): TaskLifecycleState {
  switch (task.status) {
    case "running":
    case "stuck":
      return task.mergeState === "merging" ? "landing" : "running";
    case "waiting_reply":
      return "waiting_question";
    default:
      return task.status;
  }
}

export function taskAlertPrefixes(dedupeKey: string): ReadonlyArray<string> {
  if (dedupeKey.startsWith("stuck:") || dedupeKey.startsWith("stuck-rewake:")) {
    return ["stuck:", "stuck-rewake:"];
  }
  if (dedupeKey.startsWith("fail:")) return ["fail:"];
  if (dedupeKey.startsWith("work-limit:")) return ["work-limit:"];
  if (dedupeKey.startsWith("escalate:")) return ["escalate:"];
  return [];
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

export function decodeBot(row: RawBotRow): BotRecord {
  const staleItems: BotStaleItemsSettings =
    row.stale_items_on === null || row.stale_items_on === undefined
      ? decodeBotStaleItemsSettings(undefined, row.stale_after_days)
      : {
          on: row.stale_items_on === 1,
          days: decodeBotStaleAfterDays(row.stale_after_days) ?? DEFAULT_BOT_STALE_AFTER_DAYS,
        };
  const settings = {
    tidy: decodeBotTidySettings(parseJson<unknown>(row.tidy_json, {})),
    patrol: decodeBotPatrolSettings(parseJson<unknown>(row.patrol_json, {})),
    workerModelSelection: parseJson<ModelSelection | null>(row.worker_model_json, null),
    staleItems,
    wrapUp: decodeBotWrapUpSettings(parseJson<unknown>(row.wrap_up_json, {})),
    workLimitMinutes: row.work_limit_minutes ?? 0,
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
    ...settings,
    staleAfterDays: staleItems.on ? staleItems.days : null,
    overrides:
      row.overrides_json === null || row.overrides_json === undefined
        ? inferBotOverrides(settings)
        : decodeBotOverrideKeys(parseJson<unknown>(row.overrides_json, [])),
    nextItemNumber: row.next_item_number ?? 1,
    paused: row.paused === 1,
    sidebarOrder: row.sidebar_order ?? 0,
    role: row.role === "lead" ? "lead" : "member",
    createdByBotId: row.created_by_bot_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function decodeItem(row: RawItemRow): BotItemRecord {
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
    conclusion: row.conclusion ?? null,
    board: decodeBotBoard(parseJson(row.board_json ?? null, null)),
    iterations: row.iterations_json
      ? (JSON.parse(row.iterations_json) as ReadonlyArray<BotItemIteration>)
      : undefined,
    seenAt: row.seen_at ?? null,
    lastMovedAt: row.last_moved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

export function decodeMemoryLine(row: RawMemoryLineRow): BotMemoryLineRecord {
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

export function decodeMemoryBatch(row: RawMemoryBatchRow): BotMemoryBatchRecord {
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

export interface RawTeamChangeRow {
  readonly id: string;
  readonly actor_bot_id: string;
  readonly target_bot_id: string;
  readonly kind: string;
  readonly summary: string;
  readonly before_json: string;
  readonly after_json: string;
  readonly created_at: string;
  readonly undone_at: string | null;
}

export function decodeTeamChange(row: RawTeamChangeRow): BotTeamChangeRecord {
  return {
    id: row.id,
    actorBotId: row.actor_bot_id,
    targetBotId: row.target_bot_id,
    kind: row.kind === "create" ? "create" : "update",
    summary: row.summary,
    before: parseJson<BotTeamChangeFields>(row.before_json, {}),
    after: parseJson<BotTeamChangeFields>(row.after_json, {}),
    createdAt: row.created_at,
    undoneAt: row.undone_at,
  };
}

export function decodePeerRequest(row: RawPeerRequestRow): BotPeerRequestRecord {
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

export function decodeTimeline(row: RawTimelineRow): BotTimelineRecord {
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

export function decodeRun(row: RawRunRow): BotRunRecord {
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

export function decodeTask(row: RawTaskRow): BotTaskRecord {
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
    board: decodeBotBoard(parseJson(row.board_json ?? null, null)),
    changedFiles: parseJson<string[]>(row.changed_files_json, []),
    workerDoneSubmittedAt: row.worker_done_submitted_at,
    errorMessage: row.error_message,
    lastActivityAt: row.last_activity_at,
    stuckNotifiedAt: row.stuck_notified_at,
    workElapsedMs: row.work_elapsed_ms ?? 0,
    workCountingSince: row.work_counting_since ?? null,
    workAlertsSent: row.work_alerts_sent ?? 0,
    takeoverState: row.takeover_state === "stopping" ? "stopping" : null,
    mergeStartedAt: row.merge_started_at ?? null,
    mergeAlertsSent: row.merge_alerts_sent ?? 0,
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
    modelFallbackTo: row.model_fallback_to ?? null,
    modelFallbackReason: row.model_fallback_reason ?? null,
    modelTried: parseJson<string[]>(row.model_tried_json, []),
    targetReason: row.target_reason ?? null,
    kind: row.kind ?? null,
    queue: parseJson<BotTaskQueue | null>(row.queue_json, null),
    sortOrder: row.sort_order ?? 0,
    needsCoordinator: row.needs_coordinator === 1,
    needsCoordinatorReason: row.needs_coordinator_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function decodeQuestion(row: RawQuestionRow): BotQuestionRecord {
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

export function decodeGate(row: RawGateRow): BotGateRecord {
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

export function decodeEvent(row: RawEventRow): BotCollabEventRecord {
  return {
    seq: row.seq,
    runId: row.run_id,
    taskId: row.task_id,
    eventType: row.event_type,
    payload: parseJson<unknown>(row.payload_json, null),
    createdAt: row.created_at,
  };
}

export function decodeOutbox(row: RawOutboxRow): BotOutboxRecord {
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
    sendAttempted: row.send_attempted === 1,
    attempts: row.attempts,
    lastError: row.last_error,
    nextAttemptAtMs: row.next_attempt_at_ms,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}
