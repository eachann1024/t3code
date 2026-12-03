import {
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type MessageId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { type PiRpcConnection, type PiRpcRecord } from "../rpc.ts";

export interface PiStreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  flushScheduled: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

export type PiCompactionStatus = "running" | "completed" | "failed" | "cancelled";

export interface PiCompactionState {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
}

export interface PiProviderRetryState {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

export type PiMessageTokenUsage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "inputTokens" | "cachedInputTokens" | "outputTokens"
>;

export interface ActivePiTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  nextItemOrdinal: number;
  messageOrdinal: number;
  readonly streamItems: Map<string, PiStreamItemState>;
  readonly toolArgs: Map<string, unknown>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  readonly commandOutputBytes: Map<string, number>;
  interrupted: boolean;
  nativeAborted: boolean;
  sawAgentActivity: boolean;
  sawModelOutput: boolean;
  adoptedWake: boolean;
  promptMayBeCommandOnly: boolean;
  latestCompactionAfterTokens: number | null;
  lastLiveUsedTokens: number | null;
  lastMessageUsage: PiMessageTokenUsage | undefined;
  settleProbeGeneration: number;
  /** An extension may start compaction immediately after Pi emits agent_settled. */
  settleWhenIdle: boolean;
  /** Pi fails a cancelled compact's response too; that is a stop, not a turn failure. */
  compactionCancelled: boolean;
  manualCompactInFlight: boolean;
  activeCompaction: PiCompactionState | null;
  activeProviderRetry: PiProviderRetryState | null;
  failure: ReturnType<typeof makeProviderFailure> | null;
  rejectedPromptFailure: ReturnType<typeof makeProviderFailure> | null;
  /** Steers Pi queued in send order; it reads them at a step boundary, after running tools return. */
  readonly unreadSteers: Array<MessageId>;
  stopTreeRefs?: PiTurnTreeRefs | null;
  /** The provider/model Pi reported on its latest assistant message. */
  reportedModel?: string;
}

export interface PiTurnTreeRefs {
  /** Omitted keeps the synthetic ref; null means the turn left nothing on the active branch. */
  readonly nativeTurnRef: OrchestrationV2ProviderRef | null | undefined;
  readonly leafId: string | null;
  readonly retainedNativeTurnIds: ReadonlyArray<string> | undefined;
}

export interface PiPromptSend {
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly kind: "turn_start" | "steer";
  readonly record: PiRpcRecord;
  readonly messageId?: MessageId;
}

export interface PiThreadState {
  providerThread: OrchestrationV2ProviderThread;
  activeTurn: ActivePiTurn | null;
  /** Files an extension moved this thread off (ctx.newSession); queued turns may still name them. */
  readonly supersededSessionFiles: Set<string>;
}

export const isLiveSessionOf = (state: PiThreadState, nativeId: string | null | undefined) =>
  nativeId === state.providerThread.nativeThreadRef?.nativeId ||
  (nativeId != null && state.supersededSessionFiles.has(nativeId));

export interface PiWake {
  readonly state: PiThreadState;
  readonly events: Array<PiRpcRecord>;
}

export interface PiSessionState {
  connection: PiRpcConnection;
  initialActivationPending: boolean;
  sessionEntity: OrchestrationV2ProviderSession;
  threadState: PiThreadState | null;
  registrationInProgress: boolean;
  stopRequested: boolean;
  unsolicitedActivityDetected: boolean;
  // Turn failures can leave Pi alive; pump termination retires the runtime.
  runtimeRetired: boolean;
  pendingWake: PiWake | null;
  extensionStatusReset: {
    previous: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>;
    readonly touched: Set<string>;
    readonly ready: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
  } | null;
  rollbackBarrier: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError> | null;
  closed: boolean;
}

export interface PiModelState {
  appliedModel: string | null;
  appliedThinking: string | null;
  appliedSessionName: string | null;
  baselineModel: { provider: string; modelId: string } | null;
  baselineThinking: string | null;
  contextWindow: number | null;
  discoveredModels: ReadonlyArray<unknown> | null;
}

export interface PiPromptQueue {
  pendingPromptResponsesDrained: Deferred.Deferred<
    void,
    ProviderAdapter.ProviderAdapterProtocolError
  > | null;
  pendingPromptResponses: Array<PiPromptSend & { readonly id: string }>;
  pendingCompactResponses: Array<{
    readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
    readonly kind: "turn_start" | "steer";
  }>;
  // Pi rejects every prompt while it compacts, including compaction an
  // extension starts after the turn settled. Hold prompts until it ends.
  nativeCompacting: boolean;
  heldPrompts: Array<PiPromptSend>;
  // Prompts sent before the pump observed compaction_start are rejected
  // after it; they precede every prompt held since.
  rejectedHeldCount: number;
  // A just-released prompt has not started its run yet, so a settle probe
  // racing it would see Pi idle. Its ack re-arms the probe instead.
  releasedPromptTurnId: OrchestrationV2ProviderTurn["id"] | null;
}
