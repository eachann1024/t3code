import type {
  BotBoard,
  BotItemRunLink,
  BotOverrideKey,
  BotPatrolSettings,
  BotStaleAfterDays,
  BotStaleItemsSettings,
  BotTidySettings,
  BotWrapUpSettings,
  ModelSelection,
} from "@t3tools/contracts";
export type {
  BotBoard,
  BotItemRunLink,
  BotOverrideKey,
  BotPatrolMode,
  BotPatrolSettings,
  BotPatrolUpdatePatch,
  BotStaleAfterDays,
  BotStaleItemsSettings,
  BotStaleItemsUpdatePatch,
  BotTidySettings,
  BotTidyUpdatePatch,
  BotWeekday,
  BotWrapUpSettings,
  BotWrapUpUpdatePatch,
  ModelSelection,
} from "@t3tools/contracts";

export type BotTaskStatus =
  | "queued"
  | "running"
  | "waiting_reply"
  | "waiting_gate"
  | "stuck"
  | "completed"
  | "failed"
  | "cancelled";

export type BotRunStatus = "active" | "completed" | "failed";
export type BotQuestionStatus = "pending" | "answered";
export type BotGateStatus = "pending" | "approved" | "rejected";
export type BotAvatarColor = "indigo" | "amber" | "rose" | "slate" | "emerald" | "violet";

export const BOT_NAME_MAX_LENGTH = 100;
export const BOT_DESCRIPTION_MAX_LENGTH = 500;

export interface BotAvatarSpec {
  readonly color: BotAvatarColor;
  readonly image?: string | undefined;
}

export type BotRole = "member" | "lead";

export interface BotRecord {
  readonly id: string;
  readonly name: string;
  readonly role?: BotRole | undefined;
  readonly createdByBotId?: string | null | undefined;
  readonly avatar: BotAvatarSpec;
  readonly description: string;
  readonly instructions: string;
  readonly projectId: string;
  readonly homeThreadId: string;
  readonly homeDir: string;
  readonly tidy: BotTidySettings;
  readonly patrol: BotPatrolSettings;
  readonly workerModelSelection: ModelSelection | null;
  readonly staleAfterDays: BotStaleAfterDays;
  readonly staleItems?: BotStaleItemsSettings | undefined;
  readonly wrapUp?: BotWrapUpSettings | undefined;
  /** Minutes of counted work after which a worker wakes this Bot; 0 or missing is off. */
  readonly workLimitMinutes?: number | undefined;
  /**
   * Settings this Bot sets itself; the rest follow the global defaults. Null when the server does
   * not support inheritance.
   */
  readonly overrides: ReadonlyArray<BotOverrideKey> | null;
  readonly nextItemNumber: number;
  readonly paused: boolean;
  /** Sidebar position. Missing or 0 keeps the historical created-at order. */
  readonly sidebarOrder?: number | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export type BotItemOrigin = "owner" | "patrol" | "handover";
export type BotItemState = "in_progress" | "waiting" | "stale" | "done" | "dropped";
export type BotItemAssigneeType = "bot" | "worker";

export interface BotItemIteration {
  readonly number: number;
  readonly title: string;
  readonly taskIds: ReadonlyArray<string>;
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
  /** What the Item ended with, in the worker's words. */
  readonly conclusion?: string | null | undefined;
  readonly board?: BotBoard | null | undefined;
  /** Dispatches to this Item in order; the server counts them. */
  readonly iterations?: ReadonlyArray<BotItemIteration> | undefined;
  /** When the owner first saw this Item finished. */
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

export interface BotFiles {
  readonly soul: string;
  readonly memory: string;
  /** When each file last changed; sent back on save so an edit made meanwhile is not overwritten. */
  readonly soulChangedAt: number;
  readonly memoryChangedAt: number;
  /** Last line of the upkeep log, empty before the first run. */
  readonly lastTidy: string;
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
  readonly providerInstanceId?: string;
  readonly driverKind?: string;
  readonly model?: string;
}

export interface BotTaskRecord {
  readonly id: string;
  readonly runId: string;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly gateId: string | null;
  readonly target: BotTaskTarget | null;
  readonly status: BotTaskStatus;
  readonly dispatchId: string | null;
  readonly workerThreadId: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly resultStatus: "completed" | "failed" | null;
  readonly summary: string | null;
  readonly result: string | null;
  readonly board?: BotBoard | null | undefined;
  readonly changedFiles: ReadonlyArray<string>;
  readonly workerDoneSubmittedAt: string | null;
  readonly errorMessage: string | null;
  readonly lastActivityAt: string | null;
  readonly stuckNotifiedAt: string | null;
  /** The owner's words when they named a model for this task; absent means the configured worker model. */
  readonly targetReason?: string | null;
  /** Why a ready task still waits; older servers send none. */
  readonly queue?: BotTaskQueue | null;
  /** How often T3 moved this task to another model, and the one it left. */
  readonly modelFallbackCount?: number | undefined;
  readonly modelFallbackFrom?: string | null | undefined;
  readonly mergeState?: "merging" | "conflict" | "merged" | null;
  /** Commit that landed on the main line; the first screen never shows it. */
  readonly mergedCommitSha?: string | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotTaskQueue {
  readonly reason: "limit" | "depends" | "scope" | "conflict" | "repo";
  readonly waitingOn: ReadonlyArray<{ readonly taskId: string; readonly title: string }>;
}

export interface BotQuestionRecord {
  readonly id: string;
  readonly runId: string;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly workerThreadId: string;
  readonly question: string;
  readonly options: ReadonlyArray<string>;
  readonly status: BotQuestionStatus;
  readonly answer: string | null;
  readonly answeredBy: "coordinator" | "user" | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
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

export type BotOwnedThreadKind = "worker" | "upkeep";

/** A thread a Bot runs on its own behalf; it stays out of the owner's thread list. */
export interface BotOwnedThreadRecord {
  readonly threadId: string;
  readonly botId: string;
  readonly kind: BotOwnedThreadKind;
  readonly taskId?: string | undefined;
}

export interface BotCollabSnapshot {
  readonly version?: number;
  readonly ownedThreads?: ReadonlyArray<BotOwnedThreadRecord>;
  readonly bots?: ReadonlyArray<BotRecord>;
  readonly runs: ReadonlyArray<BotRunRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly questions: ReadonlyArray<BotQuestionRecord>;
  readonly gates: ReadonlyArray<BotGateRecord>;
  readonly events: ReadonlyArray<BotCollabEventRecord>;
  readonly items?: ReadonlyArray<BotItemRecord>;
  readonly itemRunLinks?: ReadonlyArray<BotItemRunLink> | undefined;
  readonly memoryLines?: ReadonlyArray<BotMemoryLineRecord>;
  readonly memoryBatches?: ReadonlyArray<BotMemoryBatchRecord>;
  readonly peerRequests?: ReadonlyArray<BotPeerRequestRecord>;
  readonly timelineRecords?: ReadonlyArray<BotTimelineRecord>;
  readonly teamChanges?: ReadonlyArray<BotTeamChangeRecord>;
  readonly patrolNextRunByBotId?: Readonly<Record<string, string | null>>;
  readonly tidyNextRunByBotId?: Readonly<Record<string, string | null>>;
  readonly taskStatsByTaskId?: Readonly<Record<string, BotTaskStats>>;
  readonly timeZone?: string | undefined;
}

/** One change the lead Bot made to another Bot. */
export interface BotTeamChangeRecord {
  readonly id: string;
  readonly actorBotId: string;
  readonly targetBotId: string;
  readonly kind: "update" | "create";
  readonly summary: string;
  readonly createdAt: string;
  readonly undoneAt: string | null;
}

/** A worker task's run, read from its thread on the server. */
export interface BotTaskStats {
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly totalTokens: number | null;
  readonly outputTokens: number | null;
  readonly activeMs: number | null;
  readonly cachedInputTokens?: number | null;
  readonly cacheInputTokens?: number | null;
  readonly costUsd?: number | null;
  readonly costEstimated?: boolean;
}
