export type BotTaskStatus =
  | "queued"
  | "running"
  | "waiting_reply"
  | "waiting_gate"
  | "stuck"
  | "completed"
  | "failed";

export type BotRunStatus = "active" | "completed" | "failed";
export type BotQuestionStatus = "pending" | "answered";
export type BotGateStatus = "pending" | "approved" | "rejected";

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

export interface BotCollabSnapshot {
  readonly version?: number;
  readonly runs: ReadonlyArray<BotRunRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly questions: ReadonlyArray<BotQuestionRecord>;
  readonly gates: ReadonlyArray<BotGateRecord>;
  readonly events: ReadonlyArray<BotCollabEventRecord>;
}

export interface BotCleanupWorktreeResult {
  readonly taskId: string;
  readonly cleaned: boolean;
  readonly removedPaths: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly reason: string | null;
}
