import type {
  OrchestrationV2LinkOrigin,
  ProviderInteractionMode,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const BotTaskStatus = Schema.Literals([
  "queued",
  "running",
  "waiting_reply",
  "waiting_gate",
  "stuck",
  "completed",
  "failed",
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

export interface BotTaskRecord {
  readonly id: string;
  readonly runId: string;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly gateId: string | null;
  readonly target: BotTaskTarget | null;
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
  readonly changedFiles: ReadonlyArray<string>;
  readonly workerDoneSubmittedAt: string | null;
  readonly errorMessage: string | null;
  readonly lastActivityAt: string | null;
  readonly stuckNotifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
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
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAtMs: number;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

export interface BotCollabSnapshot {
  readonly version: number;
  readonly runs: ReadonlyArray<BotRunRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly questions: ReadonlyArray<BotQuestionRecord>;
  readonly gates: ReadonlyArray<BotGateRecord>;
  readonly events: ReadonlyArray<BotCollabEventRecord>;
}
