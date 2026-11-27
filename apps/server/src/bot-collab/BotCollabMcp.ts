import {
  OrchestratorMcpFailure,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTarget,
  TrimmedNonEmptyString,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as LinkOrigin from "../mcp/linkOrigin.ts";
import * as ThreadAccess from "../mcp/threadAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  type BotCollabError,
  type BotDispatchTaskInput,
  BotCollabService,
} from "./BotCollabService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const BotTaskSpecInput = Schema.Struct({
  alias: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  spec: TrimmedNonEmptyString,
  dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  gateId: Schema.optional(TrimmedNonEmptyString),
  requiresGate: Schema.optional(Schema.Boolean),
  gateTitle: Schema.optional(TrimmedNonEmptyString),
  gateQuestion: Schema.optional(TrimmedNonEmptyString),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});

const BotDispatchInputSchema = Schema.Struct({
  objective: Schema.optional(TrimmedNonEmptyString),
  newRun: Schema.optional(Schema.Boolean),
  runId: Schema.optional(TrimmedNonEmptyString),
  tasks: Schema.optional(Schema.Array(BotTaskSpecInput)),
  title: Schema.optional(TrimmedNonEmptyString),
  spec: Schema.optional(TrimmedNonEmptyString),
  dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  gateId: Schema.optional(TrimmedNonEmptyString),
  requiresGate: Schema.optional(Schema.Boolean),
  gateTitle: Schema.optional(TrimmedNonEmptyString),
  gateQuestion: Schema.optional(TrimmedNonEmptyString),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});

const BotTaskSummarySchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  dispatchId: Schema.NullOr(Schema.String),
  workerThreadId: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  worktreeCleanedAt: Schema.NullOr(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  gateId: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  changedFiles: Schema.Array(Schema.String),
});

const BotDispatchTool = Tool.make("bot_dispatch", {
  description:
    "Dispatch one or more bot worker tasks in isolated git worktrees (supports cross-provider/model `target`, `dependsOn` task DAGs, and `gateId`/`requiresGate`). Coordinator is woken when workers ask, finish, or get stuck.",
  parameters: BotDispatchInputSchema,
  success: Schema.Struct({
    runId: Schema.String,
    runStatus: Schema.String,
    tasks: Schema.Array(BotTaskSummarySchema),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Dispatch bot worker tasks")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotAskTool = Tool.make("bot_ask", {
  description:
    "Worker action: pause only this worker and ask the coordinator or user a question. End your turn immediately after calling; you will be automatically woken when replied.",
  parameters: Schema.Struct({
    taskId: Schema.optional(TrimmedNonEmptyString),
    dispatchId: Schema.optional(TrimmedNonEmptyString),
    question: TrimmedNonEmptyString,
    options: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  }),
  success: Schema.Struct({
    questionId: Schema.String,
    taskId: Schema.String,
    dispatchId: Schema.String,
    status: Schema.String,
    next: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Ask coordinator or user as bot worker")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotReplyTool = Tool.make("bot_reply", {
  description:
    "Reply to a pending worker question (`questionId`). Unpauses the worker once all pending questions are answered and wakes it automatically.",
  parameters: Schema.Struct({
    questionId: TrimmedNonEmptyString,
    answer: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    questionId: Schema.String,
    taskId: Schema.String,
    status: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Reply to bot worker question")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotWorkerDoneTool = Tool.make("bot_worker_done", {
  description:
    "Worker action: submit final completion report (status, summary, result, changedFiles). May be called only once per worker dispatch; automatically schedules downstream tasks and wakes the coordinator.",
  parameters: Schema.Struct({
    taskId: Schema.optional(TrimmedNonEmptyString),
    dispatchId: Schema.optional(TrimmedNonEmptyString),
    status: Schema.Literals(["completed", "failed"]),
    summary: TrimmedNonEmptyString,
    result: Schema.optional(Schema.String),
    changedFiles: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    taskId: Schema.String,
    status: Schema.String,
    runStatus: Schema.String,
    changedFiles: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Submit bot worker completion")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotGateSchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  question: Schema.String,
  blockedTaskIds: Schema.Array(Schema.String),
  status: Schema.String,
  resolutionNote: Schema.NullOr(Schema.String),
});

const BotGateTool = Tool.make("bot_gate", {
  description: "Create, approve, reject, or list decision gates owned by this coordinator run.",
  parameters: Schema.Struct({
    action: Schema.Literals(["create", "approve", "reject", "list"]),
    runId: Schema.optional(TrimmedNonEmptyString),
    gateId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    question: Schema.optional(TrimmedNonEmptyString),
    blockedTaskIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    note: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    gate: Schema.optional(BotGateSchema),
    gates: Schema.optional(Schema.Array(BotGateSchema)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Manage bot decision gates")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotStatusTool = Tool.make("bot_status", {
  description:
    "Inspect bot collaboration runs, worker statuses, pending questions, and decision gates for this coordinator thread.",
  parameters: Schema.Struct({
    runId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    runs: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        objective: Schema.String,
        status: Schema.String,
        coordinatorThreadId: Schema.String,
      }),
    ),
    tasks: Schema.Array(BotTaskSummarySchema),
    questions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        taskId: Schema.String,
        question: Schema.String,
        status: Schema.String,
        answer: Schema.NullOr(Schema.String),
      }),
    ),
    gates: Schema.Array(BotGateSchema),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Inspect bot collaboration status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotCleanupTool = Tool.make("bot_cleanup", {
  description:
    "Safely reclaim the isolated worktree of a completed or failed bot worker task (preserves dirty worktrees with uncommitted changes).",
  parameters: Schema.Struct({
    taskId: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    taskId: Schema.String,
    cleaned: Schema.Boolean,
    removedPaths: Schema.Array(Schema.String),
    kept: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        reason: Schema.String,
      }),
    ),
    reason: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Clean up finished bot worker worktree")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BotCollabToolkit = Toolkit.make(
  BotDispatchTool,
  BotAskTool,
  BotReplyTool,
  BotWorkerDoneTool,
  BotGateTool,
  BotStatusTool,
  BotCleanupTool,
);

function mapCollabError(error: BotCollabError): OrchestratorMcpFailure {
  const code =
    error.code === "unauthorized"
      ? "capability_denied"
      : error.code === "provider_unavailable" ||
          error.code === "model_unavailable" ||
          error.code === "runtime_mode_escalation_denied" ||
          error.code === "interaction_mode_escalation_denied" ||
          error.code === "task_not_found" ||
          error.code === "thread_not_found" ||
          error.code === "run_not_found" ||
          error.code === "invalid_request"
        ? error.code
        : "orchestration_error";
  return new OrchestratorMcpFailure({ code, message: error.detail });
}

function toTaskSummary(task: {
  readonly id: string;
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly dispatchId: string | null;
  readonly workerThreadId: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly worktreeCleanedAt: string | null;
  readonly dependsOn: ReadonlyArray<string>;
  readonly gateId: string | null;
  readonly summary: string | null;
  readonly changedFiles: ReadonlyArray<string>;
}) {
  return {
    id: task.id,
    runId: task.runId,
    title: task.title,
    status: task.status,
    dispatchId: task.dispatchId,
    workerThreadId: task.workerThreadId,
    providerInstanceId: task.providerInstanceId,
    model: task.model,
    worktreePath: task.worktreePath,
    branch: task.branch,
    worktreeCleanedAt: task.worktreeCleanedAt,
    dependsOn: [...task.dependsOn],
    gateId: task.gateId,
    summary: task.summary,
    changedFiles: [...task.changedFiles],
  };
}

function resolveConcreteRuntimeMode(
  mode: OrchestratorMcpRuntimeMode | undefined,
): RuntimeMode | undefined {
  return mode === undefined || mode === "inherit" ? undefined : mode;
}

function resolveConcreteInteractionMode(
  mode: OrchestratorMcpInteractionMode | undefined,
): ProviderInteractionMode | undefined {
  return mode === undefined || mode === "inherit" ? undefined : mode;
}

function normalizeTarget(
  target: OrchestratorMcpTarget | undefined,
  runtimeMode?: OrchestratorMcpRuntimeMode,
  interactionMode?: OrchestratorMcpInteractionMode,
): BotDispatchTaskInput["target"] {
  const concreteRuntimeMode = resolveConcreteRuntimeMode(runtimeMode);
  const concreteInteractionMode = resolveConcreteInteractionMode(interactionMode);
  if (!target && concreteRuntimeMode === undefined && concreteInteractionMode === undefined) {
    return undefined;
  }
  return {
    ...(target?.providerInstanceId ? { providerInstanceId: target.providerInstanceId } : {}),
    ...(target?.driverKind ? { driverKind: target.driverKind } : {}),
    ...(target?.model ? { model: target.model } : {}),
    ...(target?.options
      ? {
          options: target.options.map((opt) => ({
            id: opt.id,
            value: opt.value,
          })),
        }
      : {}),
    ...(concreteRuntimeMode !== undefined ? { runtimeMode: concreteRuntimeMode } : {}),
    ...(concreteInteractionMode !== undefined ? { interactionMode: concreteInteractionMode } : {}),
  };
}

export const handlersLayer = McpToolAccess.toLayer(
  BotCollabToolkit,
  Effect.gen(function* () {
    const serviceOption = yield* Effect.serviceOption(BotCollabService);
    const requireService = Effect.fn("BotCollabMcp.requireService")(function* () {
      if (Option.isNone(serviceOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "BotCollabService is not available in this server configuration.",
        });
      }
      return serviceOption.value;
    });

    const handlers = {
      bot_dispatch: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_dispatch");
          const caller = yield* ThreadAccess.readCaller();
          const linkOrigin = LinkOrigin.fencingLinkOrigin(caller);
          const service = yield* requireService();
          const taskList: Array<BotDispatchTaskInput> = [];
          if (input.tasks && input.tasks.length > 0) {
            for (const item of input.tasks) {
              taskList.push({
                alias: item.alias,
                title: item.title,
                spec: item.spec,
                dependsOn: item.dependsOn,
                gateId: item.gateId,
                requiresGate: item.requiresGate,
                gateTitle: item.gateTitle,
                gateQuestion: item.gateQuestion,
                target: normalizeTarget(
                  item.target,
                  item.runtimeMode ?? input.runtimeMode,
                  item.interactionMode ?? input.interactionMode,
                ),
              });
            }
          } else if (input.title && input.spec) {
            taskList.push({
              title: input.title,
              spec: input.spec,
              dependsOn: input.dependsOn,
              gateId: input.gateId,
              requiresGate: input.requiresGate,
              gateTitle: input.gateTitle,
              gateQuestion: input.gateQuestion,
              target: normalizeTarget(input.target, input.runtimeMode, input.interactionMode),
            });
          } else {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Provide either `tasks` or both `title` and `spec`.",
            });
          }
          const result = yield* service
            .dispatch({
              coordinatorThreadId: threadScope.thread.threadId,
              callerThreadId: threadScope.thread.threadId,
              callerLimits: caller.limits,
              ...(linkOrigin !== undefined ? { callerLinkOrigin: linkOrigin } : {}),
              runId: input.runId,
              objective: input.objective,
              newRun: input.newRun,
              tasks: taskList,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            runId: result.run.id,
            runStatus: result.run.status,
            tasks: result.tasks.map(toTaskSummary),
          };
        }),
      ),
      bot_ask: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_ask");
          const service = yield* requireService();
          const result = yield* service
            .ask({
              callerThreadId: threadScope.thread.threadId,
              taskId: input.taskId,
              dispatchId: input.dispatchId,
              question: input.question,
              options: input.options,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            questionId: result.question.id,
            taskId: result.task.id,
            dispatchId: result.question.dispatchId,
            status: result.task.status,
            next: "End your turn now. You will be automatically woken when the coordinator or user replies.",
          };
        }),
      ),
      bot_reply: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_reply");
          const service = yield* requireService();
          const result = yield* service
            .reply({
              questionId: input.questionId,
              answer: input.answer,
              answeredBy: "coordinator",
              callerThreadId: threadScope.thread.threadId,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            questionId: result.question.id,
            taskId: result.task.id,
            status: result.task.status,
          };
        }),
      ),
      bot_worker_done: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(
            scope,
            "bot_worker_done",
          );
          const service = yield* requireService();
          const result = yield* service
            .workerDone({
              callerThreadId: threadScope.thread.threadId,
              taskId: input.taskId,
              dispatchId: input.dispatchId,
              status: input.status,
              summary: input.summary,
              result: input.result,
              changedFiles: input.changedFiles,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            taskId: result.task.id,
            status: result.task.status,
            runStatus: result.runStatus,
            changedFiles: [...result.task.changedFiles],
          };
        }),
      ),
      bot_gate: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_gate");
          const service = yield* requireService();
          if (input.action === "list") {
            const snapshot = yield* service
              .getSnapshotForCaller({
                callerThreadId: threadScope.thread.threadId,
                runId: input.runId,
              })
              .pipe(Effect.mapError(mapCollabError));
            return {
              gates: snapshot.gates.map((gate) => ({
                id: gate.id,
                runId: gate.runId,
                title: gate.title,
                question: gate.question,
                blockedTaskIds: [...gate.blockedTaskIds],
                status: gate.status,
                resolutionNote: gate.resolutionNote,
              })),
            };
          }
          if (input.action === "create") {
            if (!input.title || !input.question) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "`title` and `question` are required to create a gate.",
              });
            }
            const gate = yield* service
              .gateCreate({
                coordinatorThreadId: threadScope.thread.threadId,
                runId: input.runId,
                title: input.title,
                question: input.question,
                blockedTaskIds: input.blockedTaskIds,
              })
              .pipe(Effect.mapError(mapCollabError));
            return {
              gate: {
                id: gate.id,
                runId: gate.runId,
                title: gate.title,
                question: gate.question,
                blockedTaskIds: [...gate.blockedTaskIds],
                status: gate.status,
                resolutionNote: gate.resolutionNote,
              },
            };
          }
          if (!input.gateId) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "`gateId` is required to approve or reject a gate.",
            });
          }
          const gate = yield* service
            .gateResolve({
              gateId: input.gateId,
              decision: input.action === "approve" ? "approved" : "rejected",
              note: input.note,
              resolvedBy: "coordinator",
              callerThreadId: threadScope.thread.threadId,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            gate: {
              id: gate.id,
              runId: gate.runId,
              title: gate.title,
              question: gate.question,
              blockedTaskIds: [...gate.blockedTaskIds],
              status: gate.status,
              resolutionNote: gate.resolutionNote,
            },
          };
        }),
      ),
      bot_status: McpToolAccess.readsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_status");
          const service = yield* requireService();
          const snapshot = yield* service
            .getSnapshotForCaller({
              callerThreadId: threadScope.thread.threadId,
              runId: input.runId,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            runs: snapshot.runs.map((run) => ({
              id: run.id,
              objective: run.objective,
              status: run.status,
              coordinatorThreadId: run.coordinatorThreadId,
            })),
            tasks: snapshot.tasks.map(toTaskSummary),
            questions: snapshot.questions.map((q) => ({
              id: q.id,
              taskId: q.taskId,
              question: q.question,
              status: q.status,
              answer: q.answer,
            })),
            gates: snapshot.gates.map((gate) => ({
              id: gate.id,
              runId: gate.runId,
              title: gate.title,
              question: gate.question,
              blockedTaskIds: [...gate.blockedTaskIds],
              status: gate.status,
              resolutionNote: gate.resolutionNote,
            })),
          };
        }),
      ),
      bot_cleanup: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_cleanup");
          const service = yield* requireService();
          const result = yield* service
            .cleanupWorktree({
              taskId: input.taskId,
              callerThreadId: threadScope.thread.threadId,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            taskId: result.taskId,
            cleaned: result.cleaned,
            removedPaths: [...result.removedPaths],
            kept: result.kept.map((item) => ({ path: item.path, reason: item.reason })),
            reason: result.reason,
          };
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof BotCollabToolkit.tools>;

    return handlers;
  }),
);
