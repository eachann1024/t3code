import {
  type BotOverrideKey,
  ThreadId,
  type BotEventActionTier,
  type BotWrapUpUpdatePatch,
  type BotPatrolUpdatePatch,
  type BotStaleItemsUpdatePatch,
  type BotTidyUpdatePatch,
  type ModelSelection,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { type CallerLimits } from "../mcp/threadAccess.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import { type BotTaskKind } from "./BotModelRouting.ts";
import { type BotAvatarColor, type BotRole } from "./types.ts";
import {
  type BotAvatarSpec,
  type BotItemAssigneeType,
  type BotItemOrigin,
  type BotItemState,
  type BotStaleAfterDays,
  type BotTaskRecord,
  type BotTaskTarget,
} from "./types.ts";

export class BotCollabError extends Schema.TaggedError<BotCollabError>()("BotCollabError", {
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface BotDispatchTaskInput {
  readonly alias?: string | undefined;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly gateId?: string | undefined;
  readonly requiresGate?: boolean | undefined;
  readonly gateTitle?: string | undefined;
  readonly gateQuestion?: string | undefined;
  readonly target?: BotTaskTarget | undefined;
  /** The owner's words naming this model. Required when `target` is not the configured worker model. */
  readonly targetReason?: string | undefined;
  /** The kind of work. Without `target`, its table is the fallback after the Bot's worker model. */
  readonly kind?: BotTaskKind | undefined;
  readonly itemId?: string | undefined;
  /** Close the linked Item once every linked task has merged and nothing is unanswered. */
  readonly autoClose?: boolean | undefined;
  /** A path in the git repository to work on directly on its current branch; read-only tasks run concurrently while write tasks queue per repository. */
  readonly repo?: string | undefined;
  /** Paths or globs the task will touch. Overlap does not queue; only `dependsOn` does. */
  readonly scope?: ReadonlyArray<string> | undefined;
}

export interface BotDispatchInput {
  readonly coordinatorThreadId: ThreadId;
  readonly callerThreadId?: ThreadId | undefined;
  readonly callerLimits?: CallerLimits | undefined;
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly runId?: string | undefined;
  readonly objective?: string | undefined;
  readonly newRun?: boolean | undefined;
  readonly eventDedupeKey?: string | undefined;
  readonly tasks: ReadonlyArray<BotDispatchTaskInput>;
}

export interface BotAskInput {
  readonly callerThreadId: ThreadId;
  readonly taskId?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly question: string;
  readonly options?: ReadonlyArray<string> | undefined;
}

export interface BotReplyInput {
  readonly questionId: string;
  readonly answer: string;
  readonly answeredBy: "coordinator" | "user";
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotWorkerDoneInput {
  readonly callerThreadId: ThreadId;
  readonly taskId?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly status: "completed" | "failed";
  readonly summary: string;
  readonly result?: string | undefined;
  readonly board?: unknown;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
  /** Wake the coordinator for this report even though the work landed cleanly. */
  readonly needsCoordinator?: boolean | undefined;
  readonly needsCoordinatorReason?: string | undefined;
}

export interface BotGateCreateInput {
  readonly coordinatorThreadId: ThreadId;
  readonly runId?: string | undefined;
  readonly title: string;
  readonly question: string;
  readonly blockedTaskIds?: ReadonlyArray<string> | undefined;
}

export interface BotGateResolveInput {
  readonly gateId: string;
  readonly decision: "approved" | "rejected";
  readonly note?: string | undefined;
  readonly resolvedBy: "user" | "coordinator";
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotCancelTaskInput {
  readonly taskId: string;
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotTaskActionInput {
  readonly callerThreadId: ThreadId;
  readonly callerLimits?: CallerLimits | undefined;
  readonly action: "amend" | "cancel" | "reorder" | "takeover";
  readonly taskId?: string | undefined;
  readonly sourceTaskId?: string | undefined;
  readonly title?: string | undefined;
  readonly spec?: string | undefined;
  readonly appendSpec?: string | undefined;
  readonly scope?: ReadonlyArray<string> | undefined;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly target?: BotTaskTarget | undefined;
  /** The owner's words naming this model. Required when `target` is not the configured worker model. */
  readonly targetReason?: string | undefined;
  readonly itemId?: string | undefined;
  readonly note?: string | undefined;
  readonly dependentAction?: "remove" | "repoint" | undefined;
  readonly replaceWithTaskId?: string | undefined;
  readonly taskIds?: ReadonlyArray<string> | undefined;
  readonly beforeTaskId?: string | undefined;
  readonly afterTaskId?: string | undefined;
}

export interface BotTaskActionResult {
  readonly outcome: "amended" | "forwarded" | "cancelled" | "reordered" | "taken_over";
  readonly message: string;
  readonly task?: BotTaskRecord | undefined;
  readonly cancelledTask?: BotTaskRecord | undefined;
  readonly tasks?: ReadonlyArray<BotTaskRecord> | undefined;
  readonly forwardedToThreadId?: string | undefined;
  readonly updatedDependentTaskIds?: ReadonlyArray<string> | undefined;
}

/** Providers that can host a Bot's conversation, and the model a new Bot gets when none is picked. */
export interface BotModelCandidates {
  readonly instanceIds: ReadonlyArray<string>;
  readonly defaultSelection: ModelSelection | null;
}

export interface BotCreateInput {
  readonly name: string;
  readonly avatar?: BotAvatarSpec | undefined;
  readonly description?: string | undefined;
  readonly instructions?: string | undefined;
  readonly projectId?: string | undefined;
  readonly modelSelection?:
    | (Omit<ModelSelection, "instanceId"> & { readonly instanceId: string })
    | undefined;
  readonly workerModelSelection?: ModelSelection | null | undefined;
  /** The owner's UI language, e.g. "zh"; seeds SOUL.md and the greeting in it. */
  readonly locale?: string | undefined;
  /** Set when the lead creates it: the Bot starts switched off and says nothing until the owner turns it on. */
  readonly createdByBotId?: string | undefined;
}

export interface BotUpdateInput {
  readonly botId: string;
  readonly expectedHomeThreadId?: string | undefined;
  readonly name?: string | undefined;
  readonly avatar?: BotAvatarSpec | undefined;
  readonly avatarPatch?:
    | {
        readonly color?: BotAvatarColor | undefined;
        readonly image?: string | null | undefined;
      }
    | undefined;
  readonly description?: string | undefined;
  readonly instructions?: string | undefined;
  /** Moves the Bot (its conversation, schedules and later runs) to another project's folder. */
  readonly projectId?: string | undefined;
  readonly paused?: boolean | undefined;
  /** Only the owner sets this; naming a lead stands the previous one down. */
  readonly role?: BotRole | undefined;
  readonly tidy?: BotTidyUpdatePatch | undefined;
  readonly patrol?: BotPatrolUpdatePatch | undefined;
  readonly workerModelSelection?: ModelSelection | null | undefined;
  readonly staleAfterDays?: BotStaleAfterDays | undefined;
  readonly staleItems?: BotStaleItemsUpdatePatch | undefined;
  readonly wrapUp?: BotWrapUpUpdatePatch | undefined;
  readonly workLimitMinutes?: number | undefined;
  /** Settings to make this Bot's own, even where the value matches what it already runs with. */
  readonly overrideFields?: ReadonlyArray<BotOverrideKey> | undefined;
}

export interface BotSelfProfileUpdateInput {
  readonly callerThreadId: ThreadId;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly avatarColor?: BotAvatarColor | undefined;
  readonly avatarUrl?: string | undefined;
  readonly clearAvatarImage?: boolean | undefined;
}

export interface BotSelfProfileResult {
  readonly botId: string;
  readonly name: string;
  readonly description: string;
  readonly avatarColor: BotAvatarColor;
  readonly hasCustomAvatarImage: boolean;
}

export interface BotWriteFilesInput {
  readonly botId: string;
  readonly soul?: string | undefined;
  readonly memory?: string | undefined;
  /** The `ChangedAt` each file had when it was read; a mismatch refuses the save. */
  readonly soulChangedAt?: number | undefined;
  readonly memoryChangedAt?: number | undefined;
}

export interface BotPatrolReportInput {
  readonly callerThreadId: ThreadId;
  readonly lookedAt: number;
  readonly found: number;
  readonly summary?: string | undefined;
}

export interface BotItemActionInput {
  readonly callerThreadId: ThreadId;
  readonly action: "list" | "open" | "update" | "wait" | "close";
  readonly itemId?: string | undefined;
  readonly title?: string | undefined;
  readonly origin?: BotItemOrigin | undefined;
  readonly originDetail?: string | undefined;
  readonly assigneeType?: BotItemAssigneeType | undefined;
  readonly assigneeLabel?: string | undefined;
  readonly workerTaskId?: string | undefined;
  readonly state?: BotItemState | undefined;
  readonly waitingReason?: string | undefined;
  readonly note?: string | undefined;
  readonly board?: unknown;
}

export interface BotWrapUpInput {
  readonly callerThreadId: ThreadId;
  readonly mode: BotWrapUp.WrapUpMode;
  readonly accepted: boolean;
  readonly memorySaved: boolean;
  readonly repos: ReadonlyArray<string>;
  readonly cards: ReadonlyArray<BotWrapUp.WrapUpCardInput>;
  readonly next: string | null;
}

export interface BotMemoryAddFromBotInput {
  readonly callerThreadId: ThreadId;
  /** `add` when left out. `edit` and `forget` take `lineId`. */
  readonly action?: "add" | "edit" | "forget" | undefined;
  readonly lineId?: string | undefined;
  readonly text?: string | undefined;
  readonly topic?: string | undefined;
  readonly topicTitle?: string | undefined;
  /** `rule` for a rule the owner wants followed; anything else is a note. */
  readonly kind?: "rule" | "note" | undefined;
}

export interface BotPeerActionInput {
  readonly callerThreadId: ThreadId;
  readonly action: "ask" | "reply" | "handover";
  readonly targetBotId?: string | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly requestId?: string | undefined;
  readonly reply?: string | undefined;
}

export interface BotTeamActionInput {
  readonly callerThreadId: ThreadId;
  readonly action: "list" | "read" | "update" | "create";
  readonly targetBotId?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly avatarColor?: BotAvatarColor | undefined;
  /** The whole new SOUL.md text. */
  readonly soul?: string | undefined;
  /** A lead may switch a Bot off; only the owner switches one on. */
  readonly paused?: boolean | undefined;
  readonly patrol?: BotPatrolUpdatePatch | undefined;
  /** One line saying why, shown to the owner beside the change. */
  readonly reason?: string | undefined;
}

export interface BotTeamMember {
  readonly botId: string;
  readonly name: string;
  readonly role: BotRole;
  readonly description: string;
  readonly paused: boolean;
  /** True for a Bot the lead created that the owner has not switched on yet. */
  readonly awaitingOwner: boolean;
  readonly patrolOn: boolean;
  readonly openItems: number;
  readonly waitingItems: number;
}

export interface BotTeamActionResult {
  readonly members?: ReadonlyArray<BotTeamMember> | undefined;
  readonly member?: BotTeamMember | undefined;
  readonly soul?: string | undefined;
  readonly items?: ReadonlyArray<string> | undefined;
  readonly changeId?: string | undefined;
  readonly message: string;
}

export interface BotDeleteInput {
  readonly botId: string;
  readonly deleteHomeThread?: boolean | undefined;
}
export interface BotRepoStatus {
  readonly repoPath: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly dirty: boolean;
  readonly postMergeEnabled: boolean;
}

/** One demand (Item) as the owner counts it: iterations are versions of it, not more demands. */
export interface BotDemandStatus {
  readonly itemId: string;
  readonly number: number;
  readonly title: string;
  readonly iterations: number;
  readonly status: "in_progress" | "accepted" | "needs_you";
}

export interface BotStatusExtras {
  /** Every demand that was not dropped, also the finished ones `demands` leaves out. */
  readonly demandCount: number;
  readonly demands: ReadonlyArray<BotDemandStatus>;
  readonly repos: ReadonlyArray<BotRepoStatus>;
  readonly wrapUpDiagnostic: {
    readonly lastSkipReason: string | null;
    readonly lastSkipDetail: string | null;
    readonly lastSkipAt: string | null;
    readonly contextPercent: number | null;
    readonly contextEstimated: boolean;
  } | null;
}

export interface BotEventRouteInput {
  readonly botId: string;
  readonly tier: BotEventActionTier;
  readonly dedupeKey: string;
  readonly title: string;
  readonly summary: string;
  readonly payloadText: string;
  readonly gateDegradedOrGray: boolean;
  readonly gateNotice?: string | undefined;
  readonly dryRun?: boolean | undefined;
}

export interface BotEventRouteResult {
  readonly tier: BotEventActionTier;
  readonly wouldWakeCoordinator: boolean;
  readonly previewText?: string | undefined;
}
