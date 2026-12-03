// @effect-diagnostics deterministicKeys:off -- Keep the existing service key when moving the declaration.
import {
  ThreadId,
  type BotQuickAskEscalateInput,
  type BotQuickAskEscalateResult,
  type BotQuickAskInput,
  type BotQuickAskResult,
  type BotWrapUpTriggerInput,
  type BotWrapUpTriggerResult,
  type BotGlobalDefaultsPatch,
  type BotGlobalDefaults,
  type BotOverrideKey,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotHome from "./BotHome.ts";
import { type BotModelRoutingReadResult } from "./BotModelRouting.ts";
import { type BotRepoSettings } from "./types.ts";
import type {
  BotCollabSnapshot,
  BotGateRecord,
  BotItemRecord,
  BotMemoryBatchRecord,
  BotMemoryKind,
  BotMemoryLineRecord,
  BotQuestionRecord,
  BotRecord,
  BotRunRecord,
  BotTaskRecord,
  BotTeamChangeRecord,
} from "./types.ts";
import {
  BotCollabError,
  type BotDispatchInput,
  type BotAskInput,
  type BotReplyInput,
  type BotWorkerDoneInput,
  type BotGateCreateInput,
  type BotGateResolveInput,
  type BotCancelTaskInput,
  type BotTaskActionInput,
  type BotTaskActionResult,
  type BotCreateInput,
  type BotModelCandidates,
  type BotUpdateInput,
  type BotSelfProfileUpdateInput,
  type BotSelfProfileResult,
  type BotWriteFilesInput,
  type BotPatrolReportInput,
  type BotItemActionInput,
  type BotWrapUpInput,
  type BotMemoryAddFromBotInput,
  type BotPeerActionInput,
  type BotTeamActionInput,
  type BotTeamActionResult,
  type BotDeleteInput,
  type BotStatusExtras,
  type BotEventRouteInput,
  type BotEventRouteResult,
} from "./BotCollabServiceTypes.ts";

export class BotCollabService extends Context.Service<
  BotCollabService,
  {
    readonly getSnapshot: (runId?: string) => Effect.Effect<BotCollabSnapshot>;
    readonly getSnapshotForCaller: (input: {
      readonly callerThreadId: ThreadId;
      readonly runId?: string | undefined;
      readonly taskId?: string | undefined;
    }) => Effect.Effect<BotCollabSnapshot, BotCollabError>;
    /** True for a Bot's own conversation, which lists a shorter set of T3 tools up front. */
    readonly isCoordinatorThread: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly getStatusExtrasForCaller: (input: {
      readonly callerThreadId: ThreadId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<BotStatusExtras, BotCollabError>;
    readonly setRepoSettings: (input: BotRepoSettings) => Effect.Effect<BotRepoSettings>;
    readonly listRepoSettings: () => Effect.Effect<
      ReadonlyArray<BotRepoSettings & { readonly isOverride: boolean }>
    >;
    readonly resetRepoSettings: (input: {
      readonly repoPath: string;
    }) => Effect.Effect<{ readonly ok: true }>;
    readonly getGlobalDefaults: () => Effect.Effect<{
      readonly globalDefaults: BotGlobalDefaults;
      readonly builtInDefaults: BotGlobalDefaults;
    }>;
    readonly updateGlobalDefaults: (input: {
      readonly patch: BotGlobalDefaultsPatch;
    }) => Effect.Effect<{ readonly globalDefaults: BotGlobalDefaults }, BotCollabError>;
    readonly resetGlobalDefaults: () => Effect.Effect<
      { readonly globalDefaults: BotGlobalDefaults },
      BotCollabError
    >;
    readonly resetBotOverrides: (input: {
      readonly botId?: string | undefined;
      /** Required to reset every Bot, so a lost `botId` cannot widen the reset. */
      readonly all?: boolean | undefined;
      readonly fields?: ReadonlyArray<BotOverrideKey> | undefined;
    }) => Effect.Effect<
      { readonly ok: true; readonly count: number; readonly bots: ReadonlyArray<BotRecord> },
      BotCollabError
    >;
    readonly subscribeChanges: Stream.Stream<BotCollabSnapshot>;
    readonly subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot>;
    readonly dispatch: (
      input: BotDispatchInput,
    ) => Effect.Effect<
      { readonly run: BotRunRecord; readonly tasks: ReadonlyArray<BotTaskRecord> },
      BotCollabError
    >;
    readonly ask: (
      input: BotAskInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly reply: (
      input: BotReplyInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly workerDone: (
      input: BotWorkerDoneInput,
    ) => Effect.Effect<
      { readonly task: BotTaskRecord; readonly runStatus: BotRunRecord["status"] },
      BotCollabError
    >;
    readonly gateCreate: (
      input: BotGateCreateInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly gateResolve: (
      input: BotGateResolveInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly cancelTask: (
      input: BotCancelTaskInput,
    ) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner's retry of a failed task: it starts again from the queue. */
    readonly retryTask: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner gave up on a failed task. */
    readonly dismissTask: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner hands a task stuck on a merge conflict back to its worker. */
    readonly resolveConflictWithWorker: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    readonly taskAction: (
      input: BotTaskActionInput,
    ) => Effect.Effect<BotTaskActionResult, BotCollabError>;
    readonly createBot: (input: BotCreateInput) => Effect.Effect<BotRecord, BotCollabError>;
    readonly listBotModelOptions: (input: {
      readonly projectId?: string | undefined;
    }) => Effect.Effect<BotModelCandidates, BotCollabError>;
    readonly updateBot: (input: BotUpdateInput) => Effect.Effect<BotRecord, BotCollabError>;
    readonly reorderBots: (input: {
      readonly botIds: ReadonlyArray<string>;
    }) => Effect.Effect<{ readonly botIds: ReadonlyArray<string> }, BotCollabError>;
    readonly updateSelfProfile: (
      input: BotSelfProfileUpdateInput,
    ) => Effect.Effect<BotSelfProfileResult, BotCollabError>;
    readonly deleteBot: (
      input: BotDeleteInput,
    ) => Effect.Effect<{ readonly deleted: boolean }, BotCollabError>;
    readonly readBotFiles: (botId: string) => Effect.Effect<BotHome.BotFiles, BotCollabError>;
    readonly writeBotFiles: (
      input: BotWriteFilesInput,
    ) => Effect.Effect<BotHome.BotFiles, BotCollabError>;
    readonly getModelRouting: () => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly updateModelRouting: (
      input: unknown,
    ) => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly resetModelRouting: () => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly quickAsk: (
      input: BotQuickAskInput,
    ) => Effect.Effect<BotQuickAskResult, BotCollabError>;
    readonly escalateQuickAsk: (
      input: BotQuickAskEscalateInput,
    ) => Effect.Effect<BotQuickAskEscalateResult, BotCollabError>;
    readonly triggerDeterministicWrapUp: (
      input: BotWrapUpTriggerInput,
    ) => Effect.Effect<BotWrapUpTriggerResult, BotCollabError>;
    readonly tidyNow: (botId: string) => Effect.Effect<BotRecord, BotCollabError>;
    readonly patrolNow: (botId: string) => Effect.Effect<BotRecord, BotCollabError>;
    readonly patrolReport: (
      input: BotPatrolReportInput,
    ) => Effect.Effect<
      { readonly ok: boolean; readonly timelineId: string | null },
      BotCollabError
    >;
    readonly itemAction: (
      input: BotItemActionInput,
    ) => Effect.Effect<
      { readonly item?: BotItemRecord; readonly items?: ReadonlyArray<BotItemRecord> },
      BotCollabError
    >;
    readonly continueStaleItem: (input: {
      readonly itemId: string;
      readonly note?: string | undefined;
    }) => Effect.Effect<BotItemRecord, BotCollabError>;
    readonly dropItem: (input: {
      readonly itemId: string;
      readonly note?: string | undefined;
    }) => Effect.Effect<BotItemRecord, BotCollabError>;
    /** The owner looked at a finished Item; the lists drop it a while later. */
    readonly markItemSeen: (input: {
      readonly itemId: string;
    }) => Effect.Effect<void, BotCollabError>;
    readonly memoryAddFromBot: (input: BotMemoryAddFromBotInput) => Effect.Effect<
      {
        readonly lineId: string;
        readonly batchId: string;
        readonly kind: BotMemoryKind | "suggested" | "forgotten";
        readonly note?: string;
      },
      BotCollabError
    >;
    readonly addMemoryLine: (input: {
      readonly botId: string;
      readonly text: string;
      readonly topic?: string | null | undefined;
      readonly topicTitle?: string | null | undefined;
      readonly kind?: "rule" | "note" | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly editMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
      readonly text: string;
      /** The line's `updatedAt` the editor started from; a newer line is refused, not overwritten. */
      readonly expectedUpdatedAt?: string | undefined;
      readonly topic?: string | null | undefined;
      readonly topicTitle?: string | null | undefined;
      /** The Bot changed its own line in conversation, so the history says so. */
      readonly fromChat?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly forgetMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
      readonly fromChat?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly restoreMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly undoMemoryBatch: (input: {
      readonly botId: string;
      readonly batchId: string;
    }) => Effect.Effect<
      {
        readonly undoBatch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly wrapUp: (input: BotWrapUpInput) => Effect.Effect<
      {
        readonly ok: boolean;
        readonly steps: ReadonlyArray<{
          readonly step: string;
          readonly ok: boolean;
          readonly detail: string;
        }>;
        readonly willFold: boolean;
        readonly message: string;
      },
      BotCollabError
    >;
    readonly teamAction: (
      input: BotTeamActionInput,
    ) => Effect.Effect<BotTeamActionResult, BotCollabError>;
    readonly undoTeamChange: (input: {
      readonly changeId: string;
    }) => Effect.Effect<BotTeamChangeRecord, BotCollabError>;
    readonly peerAction: (input: BotPeerActionInput) => Effect.Effect<
      {
        readonly requestId: string;
        readonly status: string;
        readonly itemId: string | null;
        readonly refusalReason: string | null;
      },
      BotCollabError
    >;
    readonly routeEventToBot: (
      input: BotEventRouteInput,
    ) => Effect.Effect<BotEventRouteResult, ScheduledTaskService.BotEventRouteError>;
  }
>()("t3/bot-collab/BotCollabService") {}
