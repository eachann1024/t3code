import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import { type AcpToolCallState } from "../runtimeModel.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type AcpSubagentTranscriptEntry } from "./types.ts";
import { type ActiveTextSegment, type ActiveTextStream } from "./textSegments.ts";

export interface AcpNativeBuildConfiguration {
  readonly modeId?: string;
  readonly configOptions: ReadonlyArray<{ readonly id: string; readonly value: string }>;
}

export interface ActiveAcpTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly outgoingPrompt?: ReadonlyArray<EffectAcpSchema.ContentBlock> | undefined;
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  readonly appContextCommittedSequence: Map<string, number>;
  appContextSequence: number;
  consumedPromptMessageId?: string;
  readonly user: ActiveTextStream;
  readonly assistant: ActiveTextStream;
  readonly reasoning: ActiveTextStream;
  /** Assistant segments closed since the last tool call: the replies that end the turn. */
  readonly closingAssistantSegments: Array<ActiveTextSegment>;
  providerRetry?:
    | {
        readonly failure: OrchestrationV2ProviderFailure;
        readonly retry: OrchestrationV2ProviderRetry;
        readonly startedAt: DateTime.Utc;
        readonly itemOrdinal: number;
      }
    | undefined;
  contextUsage: ThreadTokenUsageSnapshot | null;
  nativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null;
  readonly tools: Map<string, AcpToolCallState & { readonly backgroundCommandTaskId?: string }>;
  /** Confirmed T3 MCP tool outputs keyed by `${toolCallId}\0${tool}\0${inputHash}`. */
  readonly claimedToolResults: Map<string, unknown>;
  /** Image characters recovered into `claimedToolResults` this turn. */
  recoveredImageChars: number;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that already drained a recorded MCP result. */
  readonly drainedToolResultKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that reached terminal failure and must never do input-only recovery. */
  readonly blockedInputRecoveryKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys already tried for input-only recovery. */
  readonly attemptedInputRecoveryKeys: Set<string>;
  /** Tools the agent failed after Stop; later updates keep them interrupted. */
  readonly stoppedToolCallIds: Set<string>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  readonly subagents: Map<string, ActiveAcpSubagent>;
  readonly subagentsBySessionId: Map<string, ActiveAcpSubagent>;
  readonly pendingSubagentNotifications: Map<string, Array<EffectAcpSchema.SessionNotification>>;
  readonly toolCallIdsByBackgroundTaskId: Map<string, string>;
  /** Command ACKs register null; terminal results wait here for prompt settlement. */
  readonly backgroundCommands: Map<
    string,
    { readonly status: "completed" | "failed"; readonly output?: string } | null
  >;
  readonly persistentBackgroundTaskIds: Set<string>;
  readonly unawaitedToolCallIds: Set<string>;
  /** Monitor end notices lack output; wait for hydration or the safety timeout. */
  readonly awaitingBackgroundHydration: Set<string>;
  readonly pendingInjectedReport: Set<string>;
  /** Reports can precede monitor end notices; consume their completion marker without re-arming. */
  earlyInjectedReportObserved: boolean;
  readonly plans: Map<
    string,
    {
      readonly id: OrchestrationV2PlanArtifact["id"];
      readonly startedAt: DateTime.Utc;
      /** The turn that first reported the plan; later turns update its rows. */
      readonly origin: {
        readonly runId: ActiveAcpTurn["input"]["runId"];
        readonly rootNodeId: ActiveAcpTurn["input"]["rootNodeId"];
        readonly providerThreadId: ActiveAcpTurn["input"]["providerThread"]["id"];
        readonly providerTurnId: ActiveAcpTurn["providerTurnId"];
        readonly nativeItemId: string;
        readonly ordinal: number;
      };
      latest: OrchestrationV2PlanArtifact | null;
    }
  >;
  interrupted: boolean;
  finalized: boolean;
  finalizedStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  promptSettled: boolean;
  promptSettledStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  workAccepted: boolean;
  /** Settles with the turn's latest prompt; a prompt-steer replaces a settled one. */
  promptWireSettled: Deferred.Deferred<void, never>;
  /** Completed once `session/prompt` is the runtime's active prompt. */
  readonly promptDispatched: Deferred.Deferred<void, never>;
  /** Frees the runtime for the next prompt while the agent still holds this one's response. */
  foregroundIdle: Deferred.Deferred<void>;
  /** Counts the turn's prompts; only the latest one settles the turn. */
  promptSequence: number;
  /** The turn already resent a prompt after a resumable outcome failure. */
  outcomeResumed: boolean;
  /** Clock millis just before `session/prompt` was handed to the runtime. */
  promptSentAt: number | null;
  /** Completed when an update after dispatch matches `cancelAfterPromptStarts.isStart`. */
  readonly promptStarted: Deferred.Deferred<void, never>;
  promptUsage: EffectAcpSchema.Usage | undefined;
  backgroundFinalizeGeneration: number;
  /** `replyEndsWithUsageUpdate`: output arrived and its closing `usage_update` has not. */
  replyOpen: boolean;
  /** The agent's own id for this turn's prompt, from `forkFromTurn.nativeTurnId`. */
  nativePromptId: string | undefined;
  /** Clock millis of the prompt's last progress, for `promptInactivityTimeout`. */
  lastProgressAt: number;
  inactivityWatchdog: Fiber.Fiber<void> | undefined;
}

export type AcpRuntimeTeardownState =
  | { readonly _tag: "Idle" }
  | {
      readonly _tag: "InProgress";
      readonly completed: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
    }
  | { readonly _tag: "Failed"; readonly error: ProviderAdapter.ProviderAdapterProtocolError };

export interface ActiveAcpSubagent {
  task: OrchestrationV2Subagent;
  readonly rootSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  turnItemOrdinal: number;
  providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly parentProviderThreadId: ProviderThreadId;
  childSessionId: string | null;
  assistantText: string;
  readonly assistantMessages: Map<string, string>;
  // Messages whose latest text waits for a delayed flush.
  readonly pendingAssistantMessages: Set<string>;
  readonly childItemOrdinals: Map<string, number>;
  nextChildOrdinal: number;
  terminalStatusProjected: boolean;
  readonly toolState: Pick<ActiveAcpTurn, "tools" | "toolUpdatesSkipped" | "toolStartedAt">;
  // ACP has no interrupted tool status; keep forced interruption across late updates.
  readonly interruptedToolIds: Set<string>;
  readonly toolSessionIds: Map<string, string>;
  readonly transcriptEntryFingerprints: Map<string, string>;
  readonly transcriptStartedAt: Map<string, DateTime.Utc>;
  readonly transcriptOpenEntries: Map<string, AcpSubagentTranscriptEntry>;
  readonly lastTranscriptEntryKinds: Map<string, AcpSubagentTranscriptEntry["kind"]>;
  readonly transcriptDrainPermit: Semaphore.Semaphore;
  transcriptFollowerStop: Deferred.Deferred<void> | undefined;
  transcriptFollowerStarted: boolean;
  transcriptTrailingDrainStop: Deferred.Deferred<void> | undefined;
  transcriptTrailingDrainStarted: boolean;
}

export interface AcpNativeChildSession {
  parentSessionId: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  result: string | null;
  delegationId: string | null;
  prompt: string;
  subagent: ActiveAcpSubagent | undefined;
  owner: ActiveAcpTurn | undefined;
  readonly pending: Array<EffectAcpSchema.SessionNotification>;
}

export type AcpCarryoverSubagents = {
  readonly sessionId: string;
  /** The root's subscriber keeps ingesting, so late child terminals can still project. */
  readonly projectsLateTerminals: boolean;
  readonly subagents: ReadonlyArray<ActiveAcpSubagent>;
};

/** Writers update `order` and `messages` in place; readers copy them out. */
export interface SnapshotMessageState {
  readonly order: Array<string>;
  readonly messages: Map<string, OrchestrationV2ConversationMessage>;
  /** Messages loaded from thought chunks; `messages` stores them as assistant text. */
  readonly reasoningIds: ReadonlySet<OrchestrationV2ConversationMessage["id"]>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

export const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  loadingRole: null,
  loadingMessageId: null,
  loadingIndex: 0,
});
