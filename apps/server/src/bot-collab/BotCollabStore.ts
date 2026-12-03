import {
  type BotStaleItemsSettings,
  type BotWrapUpSettings,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type BotOverrideKey,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type BotAvatarSpec,
  type BotBoard,
  type BotCollabSnapshot,
  type BotGateRecord,
  type BotItemAssigneeType,
  type BotItemOrigin,
  type BotItemRecord,
  type BotItemState,
  type BotMemoryBatchRecord,
  type BotMemoryLineRecord,
  type BotModelCooldownRecord,
  type BotOutboxRecord,
  type BotPatrolSettings,
  type BotPeerRequestRecord,
  type BotPeerRequestStatus,
  type BotQuestionRecord,
  type BotReclaimState,
  type BotRepoSettings,
  type BotRecord,
  type BotRunRecord,
  type BotRunStatus,
  type BotStaleAfterDays,
  type BotTaskQueue,
  type BotTaskRecord,
  type BotTaskStatus,
  type BotTaskTarget,
  type BotRole,
  type BotTeamChangeFields,
  type BotTeamChangeRecord,
  type BotTidySettings,
  type BotTimelineRecord,
  type BotTimelineRecordKind,
} from "./types.ts";
import {
  type NewOutboxInput,
  type DispatchItemLink,
  type DispatchBatchResult,
  decodeBot,
  decodeRun,
  decodeTask,
  decodeQuestion,
  decodeGate,
  decodeEvent,
  decodeItem,
  decodeMemoryLine,
  decodeMemoryBatch,
  decodePeerRequest,
  decodeTeamChange,
  decodeTimeline,
  type RawBotRow,
  type RawTeamChangeRow,
  type RawItemRow,
  type RawMemoryLineRow,
  type RawMemoryBatchRow,
  type RawPeerRequestRow,
  type RawTimelineRow,
  type RawOwnedThreadRow,
  type RawRunRow,
  type RawTaskRow,
  type RawQuestionRow,
  type RawGateRow,
  type RawEventRow,
} from "./BotCollabStoreShared.ts";
export {
  SETTLED_BEFORE_REPLY_ANSWER,
  MEMORY_SUGGESTED_REASON,
  type NewOutboxInput,
  type DispatchItemLink,
  type DispatchBatchResult,
} from "./BotCollabStoreShared.ts";
import { makeStoreCtx } from "./BotCollabStoreCtx.ts";
import { makeSchemaOps } from "./BotCollabStoreSchema.ts";
import { makeBotsOps } from "./BotCollabStoreBots.ts";
import { makeItemsOps } from "./BotCollabStoreItems.ts";
import { makeMemoryOps } from "./BotCollabStoreMemory.ts";
import { makePeersOps } from "./BotCollabStorePeers.ts";
import { makeTimelineOps } from "./BotCollabStoreTimeline.ts";
import { makeTasksOps } from "./BotCollabStoreTasks.ts";
import { makeTaskLifecycleOps } from "./BotCollabStoreTaskLifecycle.ts";
import { makeMergeOps } from "./BotCollabStoreMerge.ts";
import { makePostMergeOps } from "./BotCollabStorePostMerge.ts";
import { makeQuestionsGatesOps } from "./BotCollabStoreQuestionsGates.ts";
import { makeOutboxOps } from "./BotCollabStoreOutbox.ts";

export interface PostMergeCommand {
  readonly pid: number;
  readonly command: string;
  readonly startedAtMs: number;
}

/** A post-merge check or install that is still marked running. */
export interface PostMergePhase {
  readonly attemptId: string;
  readonly repoPath: string;
  readonly runId: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly targetBranch: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly step: string;
  readonly startedAt: string;
  readonly alertsSent: number;
  readonly commands: ReadonlyArray<PostMergeCommand>;
}

/** Merged tasks waiting for one repository's next post-merge check. */
export interface PostMergePending {
  readonly repoPath: string;
  readonly runId: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly targetBranch: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly latestSha: string;
}

interface OpenItemInput {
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
}

export class BotCollabStore extends Context.Service<
  BotCollabStore,
  {
    readonly ensureSchema: Effect.Effect<void>;
    readonly getSnapshot: (filter?: {
      readonly runId?: string | undefined;
      readonly coordinatorThreadId?: string | undefined;
      readonly taskId?: string | undefined;
      readonly statusOnly?: boolean | undefined;
    }) => Effect.Effect<BotCollabSnapshot>;
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotRecord>>;
    readonly getBot: (botId: string) => Effect.Effect<BotRecord | null>;
    readonly getBotByHomeThread: (homeThreadId: string) => Effect.Effect<BotRecord | null>;
    readonly insertBot: (bot: BotRecord) => Effect.Effect<BotRecord>;
    readonly reorderBots: (botIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
    readonly updateBot: (input: {
      readonly botId: string;
      readonly name?: string | undefined;
      readonly avatar?: BotAvatarSpec | undefined;
      readonly description?: string | undefined;
      readonly instructions?: string | undefined;
      readonly projectId?: string | undefined;
      readonly homeThreadId?: string | undefined;
      readonly homeDir?: string | undefined;
      /** Merged over the stored row inside the write, so runtime fields saved meanwhile survive. */
      readonly tidyPatch?: Partial<BotTidySettings> | undefined;
      readonly patrolPatch?: Partial<BotPatrolSettings> | undefined;
      readonly workerModelSelection?: ModelSelection | null | undefined;
      readonly staleAfterDays?: BotStaleAfterDays | undefined;
      readonly staleItems?: BotStaleItemsSettings | undefined;
      readonly wrapUp?: BotWrapUpSettings | undefined;
      readonly workLimitMinutes?: number | undefined;
      readonly addOverrides?: ReadonlyArray<BotOverrideKey> | undefined;
      readonly paused?: boolean | undefined;
      readonly role?: BotRole | undefined;
      readonly updatedAt: string;
    }) => Effect.Effect<BotRecord | null>;
    /** Returns the keys it removed. Leaves the snapshot bump to the caller. */
    readonly removeBotOverrides: (input: {
      readonly botId: string;
      readonly keys: ReadonlyArray<BotOverrideKey>;
      readonly updatedAt: string;
    }) => Effect.Effect<ReadonlyArray<BotOverrideKey>>;
    readonly insertTeamChange: (change: BotTeamChangeRecord) => Effect.Effect<BotTeamChangeRecord>;
    readonly getTeamChange: (changeId: string) => Effect.Effect<BotTeamChangeRecord | null>;
    readonly listTeamChanges: (limit: number) => Effect.Effect<ReadonlyArray<BotTeamChangeRecord>>;
    readonly countTeamChangesSince: (input: {
      readonly actorBotId: string;
      readonly sinceIso: string;
    }) => Effect.Effect<number>;
    readonly markTeamChangeUndone: (input: {
      readonly changeId: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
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

    readonly openItem: (input: OpenItemInput) => Effect.Effect<BotItemRecord | null>;
    readonly updateItem: (input: {
      readonly itemId: string;
      readonly expectedOpenUpdate?: {
        readonly at: string;
        readonly taskIds: ReadonlyArray<string>;
      };
      readonly expected?: Pick<BotItemRecord, "state" | "updatedAt">;
      readonly title?: string | undefined;
      readonly assigneeType?: BotItemAssigneeType | undefined;
      readonly assigneeLabel?: string | null | undefined;
      readonly workerTaskId?: string | null | undefined;
      readonly workerTaskIds?: ReadonlyArray<string> | undefined;
      readonly autoClose?: boolean | undefined;
      readonly state?: BotItemState | undefined;
      readonly waitingReason?: string | null | undefined;
      readonly closeNote?: string | null | undefined;
      readonly conclusion?: string | null | undefined;
      readonly board?: BotBoard | null | undefined;
      readonly bumpMovedAt?: boolean | undefined;
      readonly now: string;
    }) => Effect.Effect<BotItemRecord | null>;
    /** Records when the owner first saw a finished Item; false when it is open or already seen. */
    readonly markItemSeen: (input: {
      readonly itemId: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly getItem: (itemId: string) => Effect.Effect<BotItemRecord | null>;
    readonly getItemByWorkerTask: (workerTaskId: string) => Effect.Effect<BotItemRecord | null>;
    readonly listItemsByBot: (botId: string) => Effect.Effect<ReadonlyArray<BotItemRecord>>;
    readonly getPendingWrapUp: (botId: string) => Effect.Effect<string | null>;
    /** Registers a wrap-up request without an Item closing; null when one is already waiting or ready. */
    readonly requestPendingWrapUp: (botId: string) => Effect.Effect<string | null>;
    /** Retires a ready record that can no longer apply, so a new one can replace it. */
    readonly discardReadyWrapUp: (input: {
      readonly recordId: string;
      readonly reason: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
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
    readonly createPeerRequest: (input: {
      readonly request: BotPeerRequestRecord;
      readonly handoverItem?: OpenItemInput;
      readonly makeOutbox?: (item: BotItemRecord | null) => NewOutboxInput;
      readonly rateLimit: { readonly sinceIso: string; readonly max: number };
    }) => Effect.Effect<{
      readonly request: BotPeerRequestRecord;
      readonly item: BotItemRecord | null;
    } | null>;
    readonly getPeerRequest: (requestId: string) => Effect.Effect<BotPeerRequestRecord | null>;
    readonly listPendingPeerRequests: () => Effect.Effect<ReadonlyArray<BotPeerRequestRecord>>;
    readonly resolvePeerRequest: (input: {
      readonly requestId: string;
      readonly status: BotPeerRequestStatus;
      readonly reply?: string | null | undefined;
      readonly refusalReason?: string | null | undefined;
      readonly outbox?: NewOutboxInput | undefined;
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
    readonly getRunByEventDedupeKey: (dedupeKey: string) => Effect.Effect<BotRunRecord | null>;
    readonly getActiveRunByCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<BotRunRecord | null>;
    readonly updateRunStatus: (
      runId: string,
      status: BotRunStatus,
      updatedAt: string,
    ) => Effect.Effect<void>;
    readonly getTask: (taskId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly getTaskWorkspaceBaseline: (taskId: string) => Effect.Effect<string | null>;
    readonly setTaskWorkspaceBaseline: (input: {
      readonly taskId: string;
      readonly baselineJson: string | null;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly getTaskByWorkerThread: (threadId: string) => Effect.Effect<BotTaskRecord | null>;
    readonly listTasksByRun: (runId: string) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listActiveTasks: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    /** Finished tasks whose folder is still on disk. */
    readonly listUncleanedFinishedTasks: (
      now: string,
    ) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    /**
     * Unarchived worker and memory upkeep threads unchanged since `before` with no unfinished task,
     * deleted Bots' included. A Bot's own conversation is never one.
     */
    readonly listArchivableThreadIds: (before: string) => Effect.Effect<ReadonlyArray<string>>;
    /** Every task of every run this thread coordinates, newest first. */
    readonly listTasksByCoordinator: (
      coordinatorThreadId: string,
    ) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly listInterruptedLaunches: () => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
    readonly createDispatchBatch: (input: {
      readonly createRun?:
        | (BotRunRecord & { readonly eventDedupeKey?: string | undefined })
        | undefined;
      readonly reactivateRunId?: string | undefined;
      readonly gates: ReadonlyArray<BotGateRecord>;
      readonly tasks: ReadonlyArray<BotTaskRecord>;
      readonly prepareItemLinks: Effect.Effect<ReadonlyArray<DispatchItemLink>>;
      readonly now: string;
    }) => Effect.Effect<DispatchBatchResult>;
    /** Starts a queued task whose dependencies are done. The runtime admits scopes and slots first. */
    readonly claimTaskForLaunch: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly dispatchId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly getLaunchedWorker: (
      taskId: string,
      dispatchId: string,
    ) => Effect.Effect<{
      readonly threadId: string;
      readonly commandId: string;
    } | null>;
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
      readonly workerThreadId: string | null;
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
      readonly expectedWorkerThreadId?: string | undefined;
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
    /**
     * Adds the open counted segment when `countable`, or closes it without adding when not.
     * Sends `outbox` once when the stored total crosses another full period.
     */
    readonly syncWorkClock: (input: {
      readonly taskId: string;
      readonly dispatchId: string | null;
      readonly now: string;
      readonly nowMs: number;
      readonly countable: boolean;
      readonly thresholdMs: number;
      readonly outbox: NewOutboxInput | null;
    }) => Effect.Effect<{ readonly elapsedMs: number; readonly alerted: boolean } | null>;
    /** Records the start of a merge phase once. False when it was already recorded or it is not merging. */
    readonly noteMergeStarted: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** Sends one merge-phase notice and remembers it. Null when that notice was already sent. */
    readonly claimMergeLimit: (input: {
      readonly taskId: string;
      readonly expectedAlerts: number;
      readonly nextAlerts: number;
      readonly now: string;
      readonly outbox: NewOutboxInput;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Marks a running worker so its run ending cannot fail the task. Null when it cannot be taken. */
    readonly beginTakeover: (input: {
      readonly taskId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    /** Clears a takeover mark while the old run is still going, so the worker can finish normally. */
    readonly clearTakeover: (taskId: string) => Effect.Effect<boolean>;
    /**
     * Queues the same task for a new worker after the old run has stopped.
     * Keeps the folder, counted time, and commits. Does not touch the worktree.
     * Null when the task is no longer the one that was stopping: takeover is cleared
     * and the task is left as it is. A conflict's merge bookkeeping is cleared on success.
     */
    readonly releaseTakeoverForRelaunch: (input: {
      readonly taskId: string;
      readonly expectedDispatchId: string;
      readonly spec: string;
      readonly now: string;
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
    readonly getReclaimState: (taskId: string) => Effect.Effect<BotReclaimState>;
    /** Applies `update` to the task's stored reclaim state atomically; returns the new state. */
    readonly updateReclaimState: (
      taskId: string,
      update: (state: BotReclaimState) => BotReclaimState,
    ) => Effect.Effect<BotReclaimState>;
    readonly markTaskWorktreeCleaned: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly now: string;
      readonly removedPaths: ReadonlyArray<string>;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly saveWorkerReport: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly summary: string;
      readonly result: string | null;
      readonly board: BotBoard | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly needsCoordinator: boolean;
      readonly needsCoordinatorReason: string | null;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly beginWorkerLanding: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly latestRunId: string | null;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly verifyWorkerLanding: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly latestRunId: string | null;
      readonly commitSha: string;
      readonly baseSha: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly parkWorkerLanding: (input: {
      readonly taskId: string;
      readonly dispatchId: string;
      readonly note: string;
      readonly retryAt: string;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly returnWorkerLanding: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly latestRunId: string;
      readonly note: string;
      readonly outbox: NewOutboxInput;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    readonly settleWorkerTask: (input: {
      readonly taskId: string;
      readonly workerThreadId: string;
      readonly dispatchId: string;
      readonly resultStatus: "completed" | "failed";
      readonly summary: string;
      readonly result: string | null;
      readonly board?: BotBoard | null | undefined;
      readonly changedFiles: ReadonlyArray<string>;
      /** The worker asks to be reported to the coordinator even though it landed cleanly. */
      readonly needsCoordinator?: boolean | undefined;
      readonly needsCoordinatorReason?: string | null | undefined;
      readonly settlement: {
        readonly commitSha: string | null;
        readonly preCommitExitCode: number | null;
        readonly latestRunId: string | null;
        readonly outbox: NewOutboxInput;
        readonly enqueuePostMerge?: { readonly repoPath: string; readonly targetBranch: string };
        readonly mergeNote: string | null;
      };
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** Records why a ready task still waits; returns whether anything changed. */
    readonly setTaskQueue: (input: {
      readonly taskId: string;
      readonly queue: BotTaskQueue | null;
      readonly now: string;
    }) => Effect.Effect<boolean>;
    /** Records a commit landed in the repository for a task and optionally enqueues post-merge checks. */
    readonly recordTaskCommit: (input: {
      readonly taskId: string;
      readonly expectedDispatchId: string;
      readonly commitSha: string | null;
      readonly changedFiles: ReadonlyArray<string>;
      readonly note: string | null;
      readonly enqueuePostMerge?:
        | {
            readonly repoPath: string;
            readonly targetBranch: string;
            readonly runId: string;
            readonly projectId: string;
            readonly coordinatorThreadId: string;
          }
        | undefined;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly recordTaskModelFallback: (input: {
      readonly taskId: string;
      readonly from: string;
      readonly to?: string | null | undefined;
      readonly reason: string;
      readonly resetForRelaunch?: boolean | undefined;
      /** Fallbacks the caller saw; a different count means another caller already moved the task. */
      readonly expectedCount: number;
      readonly expectedDispatchId?: string | undefined;
      readonly triedKey?: string | undefined;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly requeueTaskForCooldown: (input: {
      readonly taskId: string;
      readonly expectedDispatchId: string;
      readonly now: string;
    }) => Effect.Effect<BotTaskRecord | null>;
    readonly recordModelCooldown: (input: {
      readonly providerInstanceId: string;
      readonly model: string;
      readonly cooldownUntilMs: number;
      readonly reason: string;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly listActiveModelCooldowns: (
      nowMs: number,
    ) => Effect.Effect<ReadonlyArray<BotModelCooldownRecord>>;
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
    readonly getRepoSettings: (repoPath: string) => Effect.Effect<BotRepoSettings | null>;
    readonly listRepoSettings: () => Effect.Effect<ReadonlyArray<BotRepoSettings>>;
    readonly setRepoSettings: (input: {
      readonly settings: BotRepoSettings;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly deleteRepoSettings: (repoPath: string) => Effect.Effect<void>;
    /** Marks the snapshot changed when something it carries from outside the database did. */
    readonly bumpSnapshot: Effect.Effect<void>;
    /** The yes/no an owner once gave per project for checks after a merge; before project settings existed. */
    readonly listLegacyPostMergeFlags: () => Effect.Effect<
      ReadonlyArray<{ readonly repoPath: string; readonly enabled: boolean }>
    >;
    /** Sets the worker work limit of every Bot that has none; returns how many changed. */
    readonly setWorkLimitWhereUnset: (minutes: number) => Effect.Effect<number>;
    /** Every repository a Bot task ever ran in. */
    readonly listTaskRepoPaths: () => Effect.Effect<ReadonlyArray<string>>;
    /** Runs `apply` once per `id`; true when it ran now, false when it had already run. */
    readonly runMigrationOnce: (
      id: string,
      now: string,
      apply: Effect.Effect<void>,
    ) => Effect.Effect<boolean>;
    /** Records a post-merge phase from its original start, replacing any row for that repo. */
    readonly savePostMergePhase: (input: {
      readonly attemptId: string;
      readonly repoPath: string;
      readonly runId: string;
      readonly projectId: string;
      readonly coordinatorThreadId: string;
      readonly targetBranch: string;
      readonly taskIds: ReadonlyArray<string>;
      readonly step: string;
      readonly startedAt: string;
      readonly now: string;
    }) => Effect.Effect<void>;
    /** Updates the current step and the commands still running. No-op once the phase has ended. */
    readonly updatePostMergeLive: (input: {
      readonly attemptId: string;
      readonly step: string;
      readonly commands: ReadonlyArray<PostMergeCommand>;
      readonly now: string;
    }) => Effect.Effect<void>;
    readonly listRunningPostMerge: () => Effect.Effect<ReadonlyArray<PostMergePhase>>;
    /** One notice for this bucket. False when that bucket was already sent or the phase ended. */
    readonly claimPostMergeAlert: (input: {
      readonly attemptId: string;
      readonly bucket: number;
      readonly now: string;
      readonly outbox: NewOutboxInput;
    }) => Effect.Effect<boolean>;
    /** Marks the phase interrupted and queues one notice. False when it was already settled. */
    readonly interruptPostMerge: (input: {
      readonly attemptId: string;
      readonly now: string;
      readonly retrySha?: string;
      readonly outbox: NewOutboxInput;
    }) => Effect.Effect<boolean>;
    /** Drops a finished phase and records its wake together. */
    readonly finishPostMerge: (attemptId: string, outbox?: NewOutboxInput) => Effect.Effect<void>;
    readonly getPostMergePending: (repoPath: string) => Effect.Effect<PostMergePending | null>;
    readonly listPostMergePending: () => Effect.Effect<ReadonlyArray<PostMergePending>>;
    readonly deletePostMergePending: (repoPath: string, latestSha: string) => Effect.Effect<void>;
    /**
     * Takes the waiting batch and writes the running row together. Null when there is
     * nothing waiting, or a check for that repo is already marked running.
     */
    readonly claimPostMergePending: (input: {
      readonly repoPath: string;
      readonly attemptId: string;
      readonly step: string;
      readonly startedAt: string;
      readonly now: string;
    }) => Effect.Effect<PostMergePending | null>;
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
    /** The letter that carries this key, including one folded into another letter. */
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
    }) => Effect.Effect<boolean>;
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
     * is still pending and has not been sent yet. A key already recorded, including one folded
     * into another letter, is ignored.
     */
    readonly getQueuedWakeSources: (
      messageIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<BotOutboxRecord & { readonly combined: boolean }>>;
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
    /**
     * Adds a line to the first pending wake that carries one of these keys and has not been sent
     * yet. False when none can still be changed.
     */
    readonly appendLineToPendingWake: (input: {
      readonly dedupeKeys: ReadonlyArray<string>;
      readonly line: string;
    }) => Effect.Effect<boolean>;
    /** Freezes a pending letter's text for send. Null when it is no longer pending. */
    readonly claimOutboxSend: (id: string) => Effect.Effect<string | null>;
    readonly listPendingOutbox: (nowMs: number) => Effect.Effect<ReadonlyArray<BotOutboxRecord>>;
    readonly acknowledgeOutbox: (id: string, now: string) => Effect.Effect<boolean>;
    readonly deferOutbox: (id: string, nextAttemptAtMs: number) => Effect.Effect<void>;
    readonly listStalledOutbox: (before: string) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly taskId: string | null;
        readonly targetThreadId: string;
        readonly noticeThreadId: string;
        readonly noticeRunId: string | null;
        readonly queuedRunId: string;
        readonly activeAttemptId: string;
        readonly alreadyNoticed: boolean;
      }>
    >;
    readonly markOutboxQueueNoticed: (id: string, now: string) => Effect.Effect<void>;
    readonly markOutboxRetry: (
      id: string,
      error: string,
      nextAttemptAtMs: number,
    ) => Effect.Effect<void>;
    readonly markOutboxDead: (id: string, error: string, now: string) => Effect.Effect<void>;
    readonly getCheckpoint: (name: string) => Effect.Effect<number | null>;
    readonly saveCheckpoint: (
      name: string,
      lastSequence: number,
      now: string,
    ) => Effect.Effect<void>;
  }
>()("t3/bot-collab/BotCollabStore") {}

const make = Effect.gen(function* () {
  const ctx = yield* makeStoreCtx;
  const { sql, version } = ctx;

  const { ensureSchema } = makeSchemaOps(ctx);
  yield* ensureSchema;

  const bots = makeBotsOps(ctx);
  const items = makeItemsOps(ctx);
  const memory = makeMemoryOps(ctx);
  const peers = makePeersOps(ctx, items.openItem);
  const timeline = makeTimelineOps(ctx);
  const tasks = makeTasksOps(ctx);
  const taskLifecycle = makeTaskLifecycleOps(ctx, { getTask: tasks.getTask });
  const merge = makeMergeOps(ctx);
  const postMerge = makePostMergeOps(ctx);
  const questionsGates = makeQuestionsGatesOps(ctx, { getTask: tasks.getTask });
  const outbox = makeOutboxOps(ctx, items);

  const getSnapshot: BotCollabStore["Service"]["getSnapshot"] = Effect.fn(
    "BotCollabStore.getSnapshot",
  )(function* (filter) {
    const runId = filter?.runId;
    const coordinatorThreadId = filter?.coordinatorThreadId;
    const taskId = filter?.taskId;
    const statusOnly = filter?.statusOnly === true;
    const {
      bots,
      runs,
      tasks,
      questions,
      gates,
      events,
      items,
      itemRunLinks,
      memoryLines,
      memoryBatches,
      peerRequests,
      teamChanges,
      timelineRecords,
      ownedThreads,
    } = yield* Effect.all({
      teamChanges: statusOnly
        ? Effect.succeed([])
        : sql<RawTeamChangeRow>`
        SELECT * FROM bot_collab_team_changes ORDER BY created_at DESC LIMIT 30
      `,
      bots: statusOnly
        ? Effect.succeed([])
        : sql<RawBotRow>`
        SELECT * FROM bot_collab_bots
        WHERE deleted_at IS NULL
        ORDER BY sidebar_order ASC, created_at ASC, id ASC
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
                AND (${taskId ?? null} IS NULL OR t.id = ${taskId ?? null})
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
                AND (${taskId ?? null} IS NULL OR q.task_id = ${taskId ?? null})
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
      events: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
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
      items: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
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
      itemRunLinks: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
          ? sql<{ readonly bot_id: string; readonly item_id: string; readonly run_id: string }>`
            SELECT r.bot_id, r.item_id, r.run_id FROM bot_collab_item_runs r
            JOIN bot_collab_bots b ON b.id = r.bot_id
            WHERE b.home_thread_id = ${coordinatorThreadId} AND b.deleted_at IS NULL
            ORDER BY r.created_at DESC
            LIMIT 2000
          `
          : sql<{ readonly bot_id: string; readonly item_id: string; readonly run_id: string }>`
            SELECT r.bot_id, r.item_id, r.run_id FROM bot_collab_item_runs r
            JOIN bot_collab_bots b ON b.id = r.bot_id
            WHERE b.deleted_at IS NULL
            ORDER BY r.created_at DESC
            LIMIT 2000
          `,
      memoryLines: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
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
      memoryBatches: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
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
      peerRequests: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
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
      timelineRecords: statusOnly
        ? Effect.succeed([])
        : coordinatorThreadId
          ? sql<RawTimelineRow>`
            SELECT * FROM (
              SELECT t.* FROM bot_collab_timeline t
              WHERE t.thread_id = ${coordinatorThreadId}
                AND (t.kind != 'wrap_up' OR t.status != 'ready' OR EXISTS (
                  SELECT 1 FROM bot_collab_pending_wrap_ups w
                  WHERE w.bot_id = t.bot_id AND w.ready_record_id = t.id
                ))
              ORDER BY t.created_at DESC
              LIMIT 400
            ) ORDER BY created_at ASC
          `
          : sql<RawTimelineRow>`
            SELECT * FROM (
              SELECT t.* FROM bot_collab_timeline t
              JOIN bot_collab_bots b ON b.id = t.bot_id
              WHERE b.deleted_at IS NULL
                AND (t.kind != 'wrap_up' OR t.status != 'ready' OR EXISTS (
                  SELECT 1 FROM bot_collab_pending_wrap_ups w
                  WHERE w.bot_id = t.bot_id AND w.ready_record_id = t.id
                ))
              ORDER BY t.created_at DESC
              LIMIT 1000
            ) ORDER BY created_at ASC
          `,
      // Every thread a live Bot runs for itself, unbounded, so clients can keep them all out of
      // the owner's thread list however old they are.
      ownedThreads: statusOnly
        ? Effect.succeed([])
        : sql<RawOwnedThreadRow>`
        SELECT DISTINCT t.worker_thread_id AS thread_id, b.id AS bot_id, 'worker' AS kind,
          t.id AS task_id
        FROM bot_collab_tasks t
        JOIN bot_collab_runs r ON r.id = t.run_id
        JOIN bot_collab_bots b ON b.home_thread_id = r.coordinator_thread_id
        WHERE t.worker_thread_id IS NOT NULL AND b.deleted_at IS NULL
        UNION
        -- A relaunch on another model clears worker_thread_id; keep the older thread only while
        -- it is still openable and has actual worker activity.
        SELECT DISTINCT json_extract(e.payload_json, '$.workerThreadId') AS thread_id,
          b.id AS bot_id, 'worker' AS kind, e.task_id AS task_id
        FROM bot_collab_events e
        JOIN bot_collab_runs r ON r.id = e.run_id
        JOIN bot_collab_bots b ON b.home_thread_id = r.coordinator_thread_id
        JOIN orchestration_v2_projection_threads pt
          ON pt.thread_id = json_extract(e.payload_json, '$.workerThreadId')
         AND pt.deleted_at IS NULL
         AND pt.archived_at IS NULL
        WHERE e.event_type = 'task.dispatched' AND b.deleted_at IS NULL
          AND json_extract(e.payload_json, '$.workerThreadId') IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages m
              WHERE m.thread_id = pt.thread_id AND m.role != 'user'
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items ti
              WHERE ti.thread_id = pt.thread_id
            )
          )
        UNION
        SELECT DISTINCT tl.related_thread_id AS thread_id, b.id AS bot_id, 'upkeep' AS kind,
          NULL AS task_id
        FROM bot_collab_timeline tl
        JOIN bot_collab_bots b ON b.id = tl.bot_id
        WHERE tl.kind = 'upkeep_run' AND tl.related_thread_id IS NOT NULL AND b.deleted_at IS NULL
      `,
    });
    return {
      version: version(),
      bots: bots.map(decodeBot),
      runs: runs.map(decodeRun),
      tasks: tasks.map(decodeTask),
      questions: questions.map(decodeQuestion),
      gates: gates.map(decodeGate),
      events: events.map(decodeEvent),
      items: items.map(decodeItem),
      itemRunLinks: itemRunLinks.map((row) => ({
        botId: row.bot_id,
        itemId: row.item_id,
        runId: row.run_id,
      })),
      memoryLines: memoryLines.map(decodeMemoryLine),
      memoryBatches: memoryBatches.map(decodeMemoryBatch),
      peerRequests: peerRequests.map(decodePeerRequest),
      teamChanges: teamChanges.map(decodeTeamChange).map((change) => ({
        ...change,
        before: clipTeamChangeSoul(change.before),
        after: clipTeamChangeSoul(change.after),
      })),
      timelineRecords: timelineRecords.map(decodeTimeline),
      ownedThreads: ownedThreads.map((row) => ({
        threadId: row.thread_id,
        botId: row.bot_id,
        kind: row.kind,
        ...(row.task_id === null ? {} : { taskId: row.task_id }),
      })),
      patrolNextRunByBotId: {},
      tidyNextRunByBotId: {},
    } satisfies BotCollabSnapshot;
  }, Effect.orDie);

  return BotCollabStore.of({
    getSnapshot,
    bumpSnapshot: ctx.bumpSnapshot,
    ...bots,
    ...items,
    ...memory,
    ...peers,
    ...timeline,
    ...tasks,
    ...taskLifecycle,
    ...merge,
    ...postMerge,
    ...questionsGates,
    ...outbox,
    ensureSchema,
  });
});

/** A whole SOUL.md would ride every snapshot; the list only needs to show that it changed. */
function clipTeamChangeSoul(fields: BotTeamChangeFields): BotTeamChangeFields {
  return fields.soul !== undefined && fields.soul.length > 280
    ? { ...fields, soul: `${fields.soul.slice(0, 280)}…` }
    : fields;
}

export const layer = Layer.effect(BotCollabStore, make);
