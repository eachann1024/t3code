import type {
  BotBoard,
  BotItemRunLink,
  BotPatrolSettings,
  BotPatrolUpdatePatch,
  BotStaleAfterDays,
  BotTidySettings,
  ModelSelection,
  OrchestrationV2LinkOrigin,
  ProviderInteractionMode,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
export {
  type BotBoard,
  type BotItemRunLink,
  type BotPatrolSettings,
  type BotPatrolUpdatePatch,
  type BotStaleAfterDays,
  type BotStaleItemsSettings,
  type BotStaleItemsUpdatePatch,
  type BotTidySettings,
  type BotTidyUpdatePatch,
  type BotWeekday,
  type BotWrapUpSettings,
  type BotWrapUpUpdatePatch,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { BotTaskKind } from "./BotModelRouting.ts";

export const BotTaskStatus = Schema.Literals([
  "queued",
  "running",
  "waiting_reply",
  "waiting_gate",
  "stuck",
  "completed",
  "failed",
  "cancelled",
]);
export type BotTaskStatus = typeof BotTaskStatus.Type;

export const BotRunStatus = Schema.Literals(["active", "completed", "failed"]);
export type BotRunStatus = typeof BotRunStatus.Type;

export const BotQuestionStatus = Schema.Literals(["pending", "answered"]);
export type BotQuestionStatus = typeof BotQuestionStatus.Type;

export const BotGateStatus = Schema.Literals(["pending", "approved", "rejected"]);
export type BotGateStatus = typeof BotGateStatus.Type;

export type BotOutboxKind = "worker_reply" | "coordinator_wake";
export type BotOutboxStatus = "pending" | "delivered" | "dead";

export const BOT_NAME_MAX_LENGTH = 100;
export const BOT_DESCRIPTION_MAX_LENGTH = 500;

export const BotAvatarColor = Schema.Literals([
  "indigo",
  "amber",
  "rose",
  "slate",
  "emerald",
  "violet",
]);
export type BotAvatarColor = typeof BotAvatarColor.Type;

export interface BotAvatarSpec {
  readonly color: BotAvatarColor;
  /** Small uploaded picture as a data URL; it rides every snapshot, so the client shrinks it first. */
  readonly image?: string | undefined;
}

/** `lead` is the one Bot the owner lets manage the others; everyone else is a `member`. */
export type BotRole = "member" | "lead";

export interface BotRecord {
  readonly id: string;
  readonly name: string;
  readonly role?: BotRole | undefined;
  /** The lead that created this Bot; null when the owner did. */
  readonly createdByBotId?: string | null | undefined;
  readonly avatar: BotAvatarSpec;
  readonly description: string;
  readonly instructions: string;
  readonly projectId: string;
  readonly homeThreadId: string;
  /** Folder holding SOUL.md, MEMORY.md and memory/. */
  readonly homeDir: string;
  readonly tidy: BotTidySettings;
  readonly patrol: BotPatrolSettings;
  readonly workerModelSelection: ModelSelection | null;
  readonly staleAfterDays: BotStaleAfterDays;
  readonly staleItems?: import("@t3tools/contracts").BotStaleItemsSettings | undefined;
  readonly wrapUp?: import("@t3tools/contracts").BotWrapUpSettings | undefined;
  /** Wake this Bot when a worker has counted this many minutes of work; 0 or missing is off. */
  readonly workLimitMinutes?: number | undefined;
  /** Settings this Bot keeps for itself; the rest follow the global defaults. */
  readonly overrides: ReadonlyArray<import("@t3tools/contracts").BotOverrideKey>;
  readonly nextItemNumber: number;
  readonly paused: boolean;
  /** Sidebar position. 0 means "not reordered yet", so created_at still decides. */
  readonly sidebarOrder?: number | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export type BotItemOrigin = "owner" | "patrol" | "handover";
export type BotItemState = "in_progress" | "waiting" | "stale" | "done" | "dropped";
export type BotItemAssigneeType = "bot" | "worker";

/** One round of work on an Item: the first request, then every revision or follow-up dispatched to it. */
export interface BotItemIteration {
  readonly number: number;
  readonly title: string;
  readonly taskIds: ReadonlyArray<string>;
  /** The Bot turn that dispatched it; later dispatches of the same turn join this round. */
  readonly originRunId?: string | null | undefined;
  readonly createdAt: string;
}

export interface BotItemRecord {
  readonly id: string;
  readonly botId: string;
  readonly number: number;
  readonly title: string;
  readonly origin: BotItemOrigin;
  readonly originDetail: string | null;
  readonly sourceBotId: string | null;
  readonly assigneeType: BotItemAssigneeType;
  readonly assigneeLabel: string | null;
  readonly workerTaskId: string | null;
  readonly workerTaskIds?: ReadonlyArray<string> | undefined;
  /** Set by a dispatch that asked the server to close this Item when its workers finish. */
  readonly autoClose?: boolean | undefined;
  readonly state: BotItemState;
  readonly waitingReason: string | null;
  readonly closeNote: string | null;
  /** What the Item ended up with, in the worker's words; set when it closes. */
  readonly conclusion?: string | null | undefined;
  readonly board?: BotBoard | null | undefined;
  /** Dispatches to this Item in order, counted by code; empty on Items older than the count. */
  readonly iterations?: ReadonlyArray<BotItemIteration> | undefined;
  /** When the owner first saw this Item finished; the lists drop it a while after. */
  readonly seenAt?: string | null | undefined;
  readonly lastMovedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export type BotMemoryKind = "always" | "topic" | "archived";
export type BotMemorySource =
  | "chat"
  | "manual"
  | "learned"
  | "upkeep"
  | "topic_pointer"
  | "default";

export interface BotMemoryLineRecord {
  readonly id: string;
  readonly botId: string;
  readonly kind: BotMemoryKind;
  readonly topic: string | null;
  readonly topicTitle: string | null;
  readonly text: string;
  readonly date: string | null;
  readonly source: BotMemorySource;
  readonly protectedRule: boolean;
  readonly sourceQuote: string | null;
  readonly batchId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly archiveReason: string | null;
  readonly archivedFromText: string | null;
}

export interface BotMemoryChangeItem {
  readonly op: "add" | "edit" | "merge" | "move_to_topic" | "archive" | "forget" | "restore";
  readonly lineId: string;
  readonly text: string;
  readonly previousText?: string | undefined;
  readonly topic?: string | null | undefined;
  readonly previousTopic?: string | null | undefined;
  readonly previousKind?: BotMemoryKind | undefined;
  readonly previousTopicTitle?: string | null | undefined;
  readonly date?: string | null | undefined;
  readonly sourceQuote?: string | null | undefined;
  readonly reason?: string | null | undefined;
  /** An add the owner has not confirmed: filed archived until they keep it. */
  readonly suggested?: boolean | undefined;
}

export interface BotMemoryBatchRecord {
  readonly id: string;
  readonly botId: string;
  readonly source: "chat" | "upkeep" | "manual" | "undo" | "default";
  readonly summary: string;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly messageId: string | null;
  readonly changes: ReadonlyArray<BotMemoryChangeItem>;
  readonly undoneByBatchId: string | null;
  readonly revertsBatchId: string | null;
  readonly createdAt: string;
}

/** The fields a lead may change on another Bot, as they were and as they became. */
export interface BotTeamChangeFields {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly avatarColor?: BotAvatarColor | undefined;
  readonly soul?: string | undefined;
  readonly paused?: boolean | undefined;
  readonly patrol?: BotPatrolUpdatePatch | undefined;
  /** In `before` only: whether the patrol schedule was already the Bot's own. */
  readonly patrolOverridden?: boolean | undefined;
}

/** One change a lead made to the team, kept so the owner can read it and take it back. */
export interface BotTeamChangeRecord {
  readonly id: string;
  readonly actorBotId: string;
  readonly targetBotId: string;
  readonly kind: "update" | "create";
  readonly summary: string;
  readonly before: BotTeamChangeFields;
  readonly after: BotTeamChangeFields;
  readonly createdAt: string;
  readonly undoneAt: string | null;
}

export type BotPeerRequestKind = "ask" | "handover";
export type BotPeerRequestStatus = "pending" | "answered" | "accepted" | "refused";

export interface BotPeerRequestRecord {
  readonly id: string;
  readonly kind: BotPeerRequestKind;
  readonly fromBotId: string;
  readonly toBotId: string;
  readonly fromThreadId: string;
  readonly toThreadId: string;
  readonly title: string;
  readonly body: string;
  readonly status: BotPeerRequestStatus;
  readonly reply: string | null;
  readonly refusalReason: string | null;
  readonly itemId: string | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export type BotTimelineRecordKind =
  | "patrol_divider"
  | "worker_qa"
  | "worker_gate"
  | "vault_secret"
  | "peer_request"
  | "upkeep_summary"
  | "upkeep_run"
  | "wrap_up"
  | "notice"
  | "renamed"
  | "quick_ask";

export interface BotTimelineRecord {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly kind: BotTimelineRecordKind;
  readonly anchorRunId: string | null;
  readonly anchorMessageId: string | null;
  readonly title: string;
  readonly detail: string | null;
  readonly secondaryDetail: string | null;
  readonly status: string;
  readonly noActionNeeded: boolean;
  readonly relatedTaskId: string | null;
  readonly relatedPeerBotId: string | null;
  readonly relatedPeerRequestId: string | null;
  readonly relatedBatchId: string | null;
  /** The Bot's own child thread this row stands for, such as a memory upkeep run's thread. */
  readonly relatedThreadId?: string | null | undefined;
  readonly lookedAt: number | null;
  readonly found: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotRunRecord {
  readonly id: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly objective: string;
  readonly status: BotRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotTaskTarget {
  readonly providerInstanceId?: string | undefined;
  readonly driverKind?: string | undefined;
  readonly model?: string | undefined;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

/** Where a dispatched worker's model came from. */
export type BotTaskModelSource = "owner_configured" | "owner_named";

/** What reclaiming a finished worker's folder has done so far; kept beside the task record. */
export interface BotReclaimState {
  /**
   * Folders whose "nothing would be lost" check passed and whose deletion then began. A retry
   * finishes deleting these without judging them again: a half-deleted folder looks dirty.
   */
  readonly removalStartedPaths: ReadonlyArray<string>;
  /** Automatic attempts that ended with something kept, since the last success. */
  readonly failures: number;
  readonly nextAttemptAt: string | null;
  readonly lastReason: string | null;
  /** Set once the attempt limit is reached; only an explicit cleanup tries again. */
  readonly gaveUpAt: string | null;
}

export const EMPTY_RECLAIM_STATE: BotReclaimState = {
  removalStartedPaths: [],
  failures: 0,
  nextAttemptAt: null,
  lastReason: null,
  gaveUpAt: null,
};

export interface BotTaskRecord {
  readonly id: string;
  readonly runId: string;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly gateId: string | null;
  readonly target: BotTaskTarget | null;
  /** What kind of work this is. Without an explicit target, its table follows the Bot's worker model. */
  readonly kind?: BotTaskKind | null | undefined;
  readonly runtimeMode: RuntimeMode | null;
  readonly interactionMode: ProviderInteractionMode | null;
  readonly linkOrigin: OrchestrationV2LinkOrigin | null;
  readonly status: BotTaskStatus;
  readonly dispatchId: string | null;
  readonly workerThreadId: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly worktreeCleanedAt: string | null;
  readonly resultStatus: "completed" | "failed" | null;
  readonly summary: string | null;
  readonly result: string | null;
  readonly board?: BotBoard | null | undefined;
  readonly changedFiles: ReadonlyArray<string>;
  readonly workerDoneSubmittedAt: string | null;
  readonly errorMessage: string | null;
  readonly lastActivityAt: string | null;
  readonly stuckNotifiedAt: string | null;
  /**
   * Counted working time for this task, in milliseconds. Waiting on the owner, a reply, a gate,
   * the queue, or a model cooldown is not included. A model change keeps the same total.
   */
  readonly workElapsedMs?: number | undefined;
  /** When the current counted segment started; null while the task is not counting. */
  readonly workCountingSince?: string | null | undefined;
  /** How many work-limit notices have already been sent. One per full period, never repeated. */
  readonly workAlertsSent?: number | undefined;
  /** Set while takeover is stopping the old run, so that ending cannot fail or replace the task. */
  readonly takeoverState?: "stopping" | null | undefined;
  /** When this merge phase started; null when the task is not merging. */
  readonly mergeStartedAt?: string | null | undefined;
  /** How many merge-phase notices have already been sent. */
  readonly mergeAlertsSent?: number | undefined;
  /** Git repository the worker's own worktree is cut from; null keeps the old shared-folder flow. */
  readonly repoPath: string | null;
  /** Branch of `repoPath` the worker starts from and is merged back into. */
  readonly targetBranch: string | null;
  /** Paths or globs the task expects to touch. A label only: overlap never queues the task. */
  readonly scope: ReadonlyArray<string>;
  /** Real path of `repoPath`'s git common dir: every checkout of one repository shares it. */
  readonly repoKey?: string | null | undefined;
  readonly mergeState: BotTaskMergeState | null;
  readonly mergeNote: string | null;
  readonly mergeAttempts: number;
  /** Verified commit SHA landed on targetBranch when merged (acceptance receipt). */
  readonly mergedCommitSha?: string | null | undefined;
  /** Pre-commit hook exit code recorded during merge verification (0 = passed). */
  readonly preCommitExitCode?: number | null | undefined;
  /** Where a merge stopped: `landing` means `mergeVerifiedSha` may already be on the target. */
  readonly mergeStage?: BotTaskMergeStage | null | undefined;
  /** Target tip the verified change was rebased onto and may only fast-forward from. */
  readonly mergeExpectedTip?: string | null | undefined;
  /** Commit that passed the pre-commit hook and is the only one T3 lands. */
  readonly mergeVerifiedSha?: string | null | undefined;
  /** First time the main checkout's uncommitted edits blocked this merge; null when never blocked. */
  readonly mergeBlockedSince?: string | null | undefined;
  /** When T3 tries a blocked merge again on its own. */
  readonly mergeRetryAt?: string | null | undefined;
  readonly mergeBlockedCount?: number | undefined;
  /** Number of automatic model fallbacks already performed for this task. */
  readonly modelFallbackCount?: number | undefined;
  readonly modelFallbackFrom?: string | null | undefined;
  readonly modelFallbackTo?: string | null | undefined;
  readonly modelFallbackReason?: string | null | undefined;
  readonly modelTried?: ReadonlyArray<string> | undefined;
  /** Set when the dispatch named a model the owner did not configure, with their words. */
  readonly targetReason?: string | null | undefined;
  /** Why a ready task still waits; null once it starts. */
  readonly queue: BotTaskQueue | null;
  readonly sortOrder?: number | undefined;
  /** The worker asked to be reported to the coordinator even though it landed cleanly. */
  readonly needsCoordinator?: boolean | undefined;
  readonly needsCoordinatorReason?: string | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** merging: T3 is rebasing and merging; conflict: handed back to the worker; merged: in the branch. */
export type BotTaskMergeState = "merging" | "conflict" | "merged";
export type BotTaskMergeStage = "checking" | "landing";

export interface BotTaskQueue {
  /**
   * limit: the run is at its parallel cap; depends: dependsOn; scope: a running write task in the
   * same repo declared an overlapping `scope`; conflict: the change did not merge onto the latest
   * branch and is back with its worker; repo: legacy rows from the one-writer-per-repo queue.
   */
  readonly reason: "limit" | "depends" | "scope" | "conflict" | "repo";
  readonly waitingOn: ReadonlyArray<{ readonly taskId: string; readonly title: string }>;
}

export interface BotQuestionRecord {
  readonly id: string;
  readonly runId: string;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly workerThreadId: string;
  readonly originRunId: string | null;
  readonly question: string;
  readonly options: ReadonlyArray<string>;
  readonly status: BotQuestionStatus;
  readonly answer: string | null;
  readonly answeredBy: "coordinator" | "user" | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
  readonly deliveredAt: string | null;
}

export interface BotGateRecord {
  readonly id: string;
  readonly runId: string;
  readonly title: string;
  readonly question: string;
  readonly blockedTaskIds: ReadonlyArray<string>;
  readonly status: BotGateStatus;
  readonly resolutionNote: string | null;
  readonly resolvedBy: "user" | "coordinator" | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface BotCollabEventRecord {
  readonly seq: number;
  readonly runId: string;
  readonly taskId: string | null;
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: string;
}

export interface BotOutboxRecord {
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
  readonly status: BotOutboxStatus;
  readonly sendAttempted: boolean;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAtMs: number;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

export type BotOwnedThreadKind = "worker" | "upkeep";

/** A thread a Bot runs on its own behalf; clients keep it out of the owner's thread list. */
export interface BotOwnedThreadRecord {
  readonly threadId: string;
  readonly botId: string;
  readonly kind: BotOwnedThreadKind;
  /** The task a worker thread ran, also when a later thread took the task over. */
  readonly taskId?: string | undefined;
}

export interface BotModelCooldownRecord {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly cooldownUntilMs: number;
  readonly reason: string;
}

export interface BotCollabSnapshot {
  readonly version: number;
  readonly ownedThreads?: ReadonlyArray<BotOwnedThreadRecord> | undefined;
  readonly bots: ReadonlyArray<BotRecord>;
  readonly runs: ReadonlyArray<BotRunRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly questions: ReadonlyArray<BotQuestionRecord>;
  readonly gates: ReadonlyArray<BotGateRecord>;
  readonly events: ReadonlyArray<BotCollabEventRecord>;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly itemRunLinks?: ReadonlyArray<BotItemRunLink> | undefined;
  readonly memoryLines: ReadonlyArray<BotMemoryLineRecord>;
  readonly memoryBatches: ReadonlyArray<BotMemoryBatchRecord>;
  readonly peerRequests: ReadonlyArray<BotPeerRequestRecord>;
  readonly teamChanges?: ReadonlyArray<BotTeamChangeRecord> | undefined;
  readonly timelineRecords: ReadonlyArray<BotTimelineRecord>;
  readonly patrolNextRunByBotId: Readonly<Record<string, string | null>>;
  readonly tidyNextRunByBotId: Readonly<Record<string, string | null>>;
  /** Run stats for the worker tasks Items point at, read from each worker thread. */
  readonly taskStatsByTaskId?: Readonly<Record<string, BotTaskStats>> | undefined;
  readonly timeZone?: string | undefined;
}

export interface BotTaskStats {
  readonly startedAt: string;
  /** Null while the task is still running. */
  readonly endedAt: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  /** Input plus output tokens; null when the provider reported none. */
  readonly totalTokens: number | null;
  readonly outputTokens: number | null;
  /** Summed turn time, for an average output speed. */
  readonly activeMs: number | null;
  /** Cached input tokens summed over turns that reported cache usage. */
  readonly cachedInputTokens: number | null;
  /** Total input tokens summed over the same cache-reporting turns. */
  readonly cacheInputTokens: number | null;
  /** Session cost in USD; null when unavailable or incomplete across turns. */
  readonly costUsd: number | null;
  /** True when costUsd was estimated from the pricing table rather than provider-reported. */
  readonly costEstimated: boolean;
}

/**
 * What a code project asks the Bots to do on their own. Everything is off or empty until its
 * owner sets it; a command runs in the project folder.
 */
export interface BotRepoSettings {
  readonly repoPath: string;
  /** Run after a commit; `{since}` is the last commit it passed on, or empty. */
  readonly checkCommand: string;
  /** Run after the check passes. */
  readonly installCommand: string;
  /** Run beside the check, so the install after it finds the build ready; its outcome is not judged. */
  readonly prebuildCommand: string;
}

/** The worker still has this task until it submits its final report. */
export function workIsWithWorker(task: { readonly workerDoneSubmittedAt: string | null }): boolean {
  return task.workerDoneSubmittedAt === null;
}
