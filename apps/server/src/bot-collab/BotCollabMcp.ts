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
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BotAvatarColor,
  type BotTaskMergeState,
  type BotTaskModelSource,
  type BotTaskQueue,
} from "./types.ts";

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
  targetReason: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  itemId: Schema.optional(TrimmedNonEmptyString),
  autoClose: Schema.optional(Schema.Boolean),
  repo: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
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
  targetReason: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  itemId: Schema.optional(TrimmedNonEmptyString),
  autoClose: Schema.optional(Schema.Boolean),
  repo: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});

const STATUS_FINISHED_RUNS = 3;

const BotTaskSummarySchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  /** One line: running, queued behind which task and why, merging, merge conflict. */
  state: Schema.String,
  repo: Schema.NullOr(Schema.String),
  scope: Schema.Array(Schema.String),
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
  mergedCommitSha: Schema.NullOr(Schema.String),
  preCommitExitCode: Schema.NullOr(Schema.Int),
  modelFallbackCount: Schema.Int,
  modelFallbackFrom: Schema.NullOr(Schema.String),
  modelFallbackReason: Schema.NullOr(Schema.String),
  modelSource: Schema.NullOr(Schema.Literals(["owner_configured", "owner_named"])),
});

const BotDispatchTool = Tool.make("bot_dispatch", {
  description:
    "Start one or more new bot worker tasks. They run in parallel, also when their scopes overlap; only `dependsOn` makes a task wait for another. To change a task that exists use `bot_task`. `repo` (absolute path of the git repository) gives each worker its own detached working directory of the latest checkout (no branch is created); T3 rebases and fast-forwards it when the worker finishes (a conflict goes back to the worker, never forced). `scope` is only a label (a top-level `scope`/`repo` applies to every task in `tasks` that sets none); files changed outside it are named in the done notice. Each task without `itemId` gets its own Item, opened for you from the task title with `autoClose` on; `itemId` links an open Item you own instead, and `autoClose: true` closes it once every linked task has merged and nothing is unanswered. Without `target` the worker model configured in Bot settings is used; `target` picks another model and `targetReason` records why. Also supports `gateId`/`requiresGate`. The coordinator is woken only when workers ask, get stuck or fail, or ask for it; a clean merge is shown to the owner without waking you.",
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
    "Worker action: pause only this worker and ask the coordinator Bot a question. End your turn immediately after calling; you will be automatically woken when replied.",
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
  .annotate(Tool.Title, "Ask coordinator as bot worker")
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
    "Worker action: submit final completion report (status, summary, result, changedFiles). Call once per worker dispatch, and again after T3 hands a merge back or refuses one that was not ready. `summary` is shown to the owner as is: plain everyday words, at most 3 lines, no commit ids, file paths or jargon. With a T3-made directory, commit everything first (no branch): T3 then rebases your commits onto the branch, fast-forwards it and schedules downstream tasks. The coordinator is only woken if something is wrong, or if you set `needsCoordinator: true` (with a one-line `needsCoordinatorReason`) because it must act on this.",
  parameters: Schema.Struct({
    taskId: Schema.optional(TrimmedNonEmptyString),
    dispatchId: Schema.optional(TrimmedNonEmptyString),
    status: Schema.Literals(["completed", "failed"]),
    summary: TrimmedNonEmptyString,
    result: Schema.optional(Schema.String),
    changedFiles: Schema.optional(Schema.Array(Schema.String)),
    needsCoordinator: Schema.optional(Schema.Boolean),
    needsCoordinatorReason: Schema.optional(Schema.String),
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
    "Inspect bot collaboration runs (active and the latest few finished; `runId` or `taskId` narrows to one, and `taskId` also returns that task's full stored `result`), worker statuses (with merge commit SHA & pre-commit hook exit receipts), pending questions, decision gates, repo HEAD states, wrap-up diagnostics, and `desktopInstall` (current running bundle SHA, staged bundle SHA, and main SHA). Each task's `state` says in one line whether it is running, queued (and behind which task: overlapping scope, parallel limit or dependsOn; queued tasks can be amended/cancelled/merged/reordered with `bot_task`), merging, merge conflict, or cancelled.",
  parameters: Schema.Struct({
    runId: Schema.optional(TrimmedNonEmptyString),
    /** Reads one task, including its full stored `result` that the wake message leaves out. */
    taskId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    /** Runs left out of an unfiltered call: only active and the latest few finished ones are listed. */
    omittedRuns: Schema.optional(Schema.Int),
    runs: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        objective: Schema.String,
        status: Schema.String,
        coordinatorThreadId: Schema.String,
      }),
    ),
    tasks: Schema.Array(
      Schema.Struct({
        ...BotTaskSummarySchema.fields,
        result: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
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
    desktopInstall: Schema.NullOr(
      Schema.Struct({
        receiptPath: Schema.String,
        runningSha: Schema.NullOr(Schema.String),
        stagedSha: Schema.NullOr(Schema.String),
        mainSha: Schema.NullOr(Schema.String),
        status: Schema.String,
        artifactDigest: Schema.NullOr(Schema.String),
        updatedAt: Schema.NullOr(Schema.String),
      }),
    ),
    repos: Schema.Array(
      Schema.Struct({
        repoPath: Schema.String,
        branch: Schema.NullOr(Schema.String),
        headSha: Schema.NullOr(Schema.String),
        dirty: Schema.Boolean,
        postMergeEnabled: Schema.Boolean,
      }),
    ),
    wrapUpDiagnostic: Schema.NullOr(
      Schema.Struct({
        lastSkipReason: Schema.NullOr(Schema.String),
        lastSkipDetail: Schema.NullOr(Schema.String),
        lastSkipAt: Schema.NullOr(Schema.String),
        contextPercent: Schema.NullOr(Schema.Number),
        contextEstimated: Schema.Boolean,
      }),
    ),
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
    "Reclaim a finished worker task's folder. T3 already removes a successful task's folder itself and its done notice names any it kept and why; use this once that is fixed, or for failed/cancelled tasks. Never removes uncommitted, untracked, unmerged, locked or unreadable work or patch files.",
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

const BotPatrolReportTool = Tool.make("bot_patrol_report", {
  description:
    "Report counts of places checked and findings discovered for the current scheduled patrol run.",
  parameters: Schema.Struct({
    lookedAt: Schema.Int,
    found: Schema.Int,
    summary: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    ok: Schema.Boolean,
    timelineId: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Report patrol counts")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotItemSchema = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  origin: Schema.String,
  assigneeType: Schema.String,
  assigneeLabel: Schema.NullOr(Schema.String),
  workerTaskId: Schema.NullOr(Schema.String),
  workerTaskIds: Schema.Array(Schema.String),
  state: Schema.String,
  waitingReason: Schema.NullOr(Schema.String),
  lastMovedAt: Schema.String,
});

const BotItemTool = Tool.make("bot_item", {
  description:
    "Manage numbered Items on the Bot's plate: list, open, update, put into waiting with a reason, or close (`done` / `dropped`; write a 1–2 line readable conclusion in `note` for the result card).",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "open", "update", "wait", "close"]),
    itemId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    origin: Schema.optional(Schema.Literals(["owner", "patrol", "handover"])),
    originDetail: Schema.optional(Schema.String),
    assigneeType: Schema.optional(Schema.Literals(["bot", "worker"])),
    assigneeLabel: Schema.optional(Schema.String),
    workerTaskId: Schema.optional(TrimmedNonEmptyString),
    state: Schema.optional(Schema.Literals(["in_progress", "waiting", "stale", "done", "dropped"])),
    waitingReason: Schema.optional(Schema.String),
    note: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    item: Schema.optional(BotItemSchema),
    items: Schema.optional(Schema.Array(BotItemSchema)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Manage Bot plate items")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotMemoryTool = Tool.make("bot_memory", {
  description:
    'Change your own memory. `add` saves one short line (`text`); `kind: "rule"` puts it under the owner\'s rules, anything else is a note; a line that repeats a saved one is merged into it. `edit` rewrites the saved line `lineId` to `text`; `forget` archives `lineId`. Each line\'s id is in brackets at its end. In a turn your owner did not start (a worker, a peer, a schedule or T3 woke you), `add` is only offered to them as a suggestion (`kind: "suggested"`) and `edit`/`forget` are refused. Rejects secrets.',
  parameters: Schema.Struct({
    action: Schema.Literals(["add", "edit", "forget"]),
    text: Schema.optional(TrimmedNonEmptyString),
    lineId: Schema.optional(TrimmedNonEmptyString),
    topic: Schema.optional(TrimmedNonEmptyString),
    topicTitle: Schema.optional(TrimmedNonEmptyString),
    kind: Schema.optional(Schema.Literals(["rule", "note"])),
  }),
  success: Schema.Struct({
    lineId: Schema.String,
    batchId: Schema.String,
    kind: Schema.String,
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Change Bot memory")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotPeerTool = Tool.make("bot_peer", {
  description:
    "Ask another Bot for input (`ask`), answer a peer ask (`reply`), or hand over a job to a peer Bot's plate (`handover`). Paused peers refuse immediately.",
  parameters: Schema.Struct({
    action: Schema.Literals(["ask", "reply", "handover"]),
    targetBotId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(TrimmedNonEmptyString),
    requestId: Schema.optional(TrimmedNonEmptyString),
    reply: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    requestId: Schema.String,
    status: Schema.String,
    itemId: Schema.NullOr(Schema.String),
    refusalReason: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Communicate with peer Bots")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotProfileTool = Tool.make("bot_profile", {
  description:
    "Update this Bot's own profile (name, description, or avatar color/image from an http(s) URL, or clear avatar image). Never edits other Bots.",
  parameters: Schema.Struct({
    name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_LENGTH))),
    description: Schema.optional(
      Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_LENGTH)),
    ),
    avatarColor: Schema.optional(BotAvatarColor),
    avatarUrl: Schema.optional(TrimmedNonEmptyString),
    clearAvatarImage: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    botId: Schema.String,
    name: Schema.String,
    description: Schema.String,
    avatarColor: BotAvatarColor,
    hasCustomAvatarImage: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update own Bot profile")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotWrapUpTool = Tool.make("bot_wrap_up", {
  description:
    "Verify finished workers automatically from recorded merge commit SHAs and pre-commit hook exit status, check that every repo you or your workers touched is clean (`repos` adds others) and that Items are in order, and report every blocker at once; a check that cannot run is a blocker. Worker folders are cleaned only when nothing blocks. The conversation folds by Item once this turn and any queued messages end: closed Items become result cards, turns not linked to an Item and the latest turns stay word for word with references to their tools and attachments. Nothing is deleted from the thread.",
  parameters: Schema.Struct({
    mode: Schema.Literals(["full", "soft"]),
    accepted: Schema.optional(Schema.Boolean),
    memorySaved: Schema.Boolean,
    repos: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    cards: Schema.optional(
      Schema.Array(
        Schema.Struct({
          itemId: TrimmedNonEmptyString,
          conclusion: Schema.optional(Schema.String),
          leftovers: Schema.optional(Schema.String),
          keyResults: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    ),
    next: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    ok: Schema.Boolean,
    steps: Schema.Array(
      Schema.Struct({ step: Schema.String, ok: Schema.Boolean, detail: Schema.String }),
    ),
    willFold: Schema.Boolean,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wrap up and fold Bot context")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotTaskTool = Tool.make("bot_task", {
  description:
    'Change your own worker tasks: `amend` (replace `spec` or append `appendSpec`, update `title`, `scope`, `dependsOn`, `target`, or `itemId`; if the task is already running, forwards the update as a steer message to its worker thread instead of failing), `cancel` (cancel an unstarted queued task; if downstream tasks depend on it, pass `dependentAction: "remove"` or `"repoint"` + `replaceWithTaskId`), `merge` (fold queued `sourceTaskId` into queued `taskId`, cancel `sourceTaskId`, and redirect its dependents to `taskId`), or `reorder` (re-sequence queued tasks in the same run via `taskIds` or `taskId` + `beforeTaskId`/`afterTaskId`).',
  parameters: Schema.Struct({
    action: Schema.Literals(["amend", "cancel", "merge", "reorder"]),
    taskId: Schema.optional(TrimmedNonEmptyString),
    sourceTaskId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    spec: Schema.optional(TrimmedNonEmptyString),
    appendSpec: Schema.optional(TrimmedNonEmptyString),
    scope: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    target: Schema.optional(OrchestratorMcpTarget),
    targetReason: Schema.optional(TrimmedNonEmptyString),
    runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
    interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
    itemId: Schema.optional(TrimmedNonEmptyString),
    note: Schema.optional(Schema.String),
    dependentAction: Schema.optional(Schema.Literals(["remove", "repoint"])),
    replaceWithTaskId: Schema.optional(TrimmedNonEmptyString),
    taskIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    beforeTaskId: Schema.optional(TrimmedNonEmptyString),
    afterTaskId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    outcome: Schema.Literals(["amended", "forwarded", "cancelled", "merged", "reordered"]),
    message: Schema.String,
    task: Schema.optional(BotTaskSummarySchema),
    cancelledTask: Schema.optional(BotTaskSummarySchema),
    tasks: Schema.optional(Schema.Array(BotTaskSummarySchema)),
    forwardedToThreadId: Schema.optional(Schema.String),
    updatedDependentTaskIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Amend, cancel, merge, or reorder queued bot tasks")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BotCollabToolkit = Toolkit.make(
  BotDispatchTool,
  BotTaskTool,
  BotAskTool,
  BotReplyTool,
  BotWorkerDoneTool,
  BotGateTool,
  BotStatusTool,
  BotCleanupTool,
  BotPatrolReportTool,
  BotItemTool,
  BotMemoryTool,
  BotPeerTool,
  BotProfileTool,
  BotWrapUpTool,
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
  readonly repoPath: string | null;
  readonly scope: ReadonlyArray<string>;
  readonly mergeState: BotTaskMergeState | null;
  readonly mergeNote: string | null;
  readonly mergedCommitSha?: string | null | undefined;
  readonly preCommitExitCode?: number | null | undefined;
  readonly modelFallbackCount?: number | undefined;
  readonly modelFallbackFrom?: string | null | undefined;
  readonly modelFallbackReason?: string | null | undefined;
  readonly targetReason?: string | null | undefined;
  readonly queue: BotTaskQueue | null;
}) {
  return {
    id: task.id,
    runId: task.runId,
    title: task.title,
    status: task.status,
    state: clipStateLine(describeTaskState(task)),
    repo: task.repoPath,
    scope: [...task.scope],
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
    mergedCommitSha: task.mergedCommitSha ?? null,
    preCommitExitCode: task.preCommitExitCode ?? null,
    modelFallbackCount: task.modelFallbackCount ?? 0,
    modelFallbackFrom: task.modelFallbackFrom ?? null,
    modelFallbackReason: task.modelFallbackReason ?? null,
    modelSource: (task.targetReason ? "owner_named" : "owner_configured") as BotTaskModelSource,
  };
}

const clipStateLine = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 300 ? flat : `${flat.slice(0, 299)}…`;
};

function describeTaskState(task: {
  readonly status: string;
  readonly mergeState: BotTaskMergeState | null;
  readonly mergeNote: string | null;
  readonly queue: BotTaskQueue | null;
}): string {
  if (task.mergeState === "merging" && task.status === "running") return "merging";
  if (task.mergeState === "conflict" && (task.status === "running" || task.status === "stuck")) {
    const who = task.status === "running" ? "handed back to the worker" : "needs the coordinator";
    return `merge conflict (${who}): ${task.mergeNote ?? ""}`.trim();
  }
  if (task.mergeState === "merged") return `completed, ${task.mergeNote ?? "merged"}`;
  if (task.status === "queued" && task.queue) {
    const names = task.queue.waitingOn.map((t) => `${t.taskId} (${t.title})`).join(", ");
    switch (task.queue.reason) {
      case "scope":
        return `queued: scope overlaps ${names} (can amend/cancel/merge/reorder via bot_task)`;
      case "limit":
        return `queued: parallel limit reached (running: ${names}; can amend/cancel/merge/reorder via bot_task)`;
      case "depends":
        return `queued: waiting for dependsOn ${names} (can amend/cancel/merge/reorder via bot_task)`;
    }
  }
  if (task.status === "queued") {
    return "queued (can amend/cancel/merge/reorder via bot_task)";
  }
  return task.status;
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
            // A top-level `itemId` beside `tasks` names the Item the batch works on; it goes to the
            // first task, unless a task already names its own.
            const sharedItemId = input.tasks.some((item) => item.itemId !== undefined)
              ? undefined
              : input.itemId;
            for (const [index, item] of input.tasks.entries()) {
              taskList.push({
                alias: item.alias,
                title: item.title,
                spec: item.spec,
                dependsOn: item.dependsOn,
                gateId: item.gateId,
                requiresGate: item.requiresGate,
                gateTitle: item.gateTitle,
                gateQuestion: item.gateQuestion,
                itemId: item.itemId ?? (index === 0 ? sharedItemId : undefined),
                autoClose: item.autoClose ?? input.autoClose,
                repo: item.repo ?? input.repo,
                scope: item.scope ?? input.scope,
                target: normalizeTarget(
                  item.target,
                  item.runtimeMode ?? input.runtimeMode,
                  item.interactionMode ?? input.interactionMode,
                ),
                targetReason: item.targetReason ?? input.targetReason,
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
              itemId: input.itemId,
              autoClose: input.autoClose,
              repo: input.repo,
              scope: input.scope,
              target: normalizeTarget(input.target, input.runtimeMode, input.interactionMode),
              targetReason: input.targetReason,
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
      bot_task: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_task");
          const caller = yield* ThreadAccess.readCaller();
          const service = yield* requireService();
          const result = yield* service
            .taskAction({
              callerThreadId: threadScope.thread.threadId,
              callerLimits: caller.limits,
              action: input.action,
              taskId: input.taskId,
              sourceTaskId: input.sourceTaskId,
              title: input.title,
              spec: input.spec,
              appendSpec: input.appendSpec,
              scope: input.scope,
              dependsOn: input.dependsOn,
              target: normalizeTarget(input.target, input.runtimeMode, input.interactionMode),
              targetReason: input.targetReason,
              itemId: input.itemId,
              note: input.note,
              dependentAction: input.dependentAction,
              replaceWithTaskId: input.replaceWithTaskId,
              taskIds: input.taskIds,
              beforeTaskId: input.beforeTaskId,
              afterTaskId: input.afterTaskId,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            outcome: result.outcome,
            message: result.message,
            ...(result.task ? { task: toTaskSummary(result.task) } : {}),
            ...(result.cancelledTask ? { cancelledTask: toTaskSummary(result.cancelledTask) } : {}),
            ...(result.tasks ? { tasks: result.tasks.map(toTaskSummary) } : {}),
            ...(result.forwardedToThreadId
              ? { forwardedToThreadId: result.forwardedToThreadId }
              : {}),
            ...(result.updatedDependentTaskIds
              ? { updatedDependentTaskIds: [...result.updatedDependentTaskIds] }
              : {}),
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
            next: "End your turn now. The coordinator Bot will reply automatically.",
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
              needsCoordinator: input.needsCoordinator,
              needsCoordinatorReason: input.needsCoordinatorReason,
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
          const [fullSnapshot, extras] = yield* Effect.all([
            service
              .getSnapshotForCaller({
                callerThreadId: threadScope.thread.threadId,
                runId: input.runId,
              })
              .pipe(Effect.mapError(mapCollabError)),
            service
              .getStatusExtrasForCaller({
                callerThreadId: threadScope.thread.threadId,
                runId: input.runId,
              })
              .pipe(Effect.mapError(mapCollabError)),
          ]);
          // History is not the status: unfiltered, list active runs and the latest few finished ones.
          const wantedTask =
            input.taskId === undefined
              ? undefined
              : fullSnapshot.tasks.find((task) => task.id === input.taskId);
          const focused = input.runId !== undefined || input.taskId !== undefined;
          const keptRunIds = new Set(
            focused
              ? wantedTask
                ? [wantedTask.runId]
                : fullSnapshot.runs.map((run) => run.id)
              : [
                  ...fullSnapshot.runs.filter((run) => run.status === "active"),
                  ...fullSnapshot.runs
                    .filter((run) => run.status !== "active")
                    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
                    .slice(0, STATUS_FINISHED_RUNS),
                ].map((run) => run.id),
          );
          const keptTasks = fullSnapshot.tasks.filter((task) =>
            input.taskId === undefined ? keptRunIds.has(task.runId) : task.id === input.taskId,
          );
          const keptTaskIds = new Set(keptTasks.map((task) => task.id));
          const snapshot = {
            runs: fullSnapshot.runs.filter((run) => keptRunIds.has(run.id)),
            tasks: keptTasks,
            questions: fullSnapshot.questions.filter((q) => keptTaskIds.has(q.taskId)),
            gates: fullSnapshot.gates.filter((gate) => keptRunIds.has(gate.runId)),
          };
          return {
            ...(snapshot.runs.length < fullSnapshot.runs.length && !focused
              ? { omittedRuns: fullSnapshot.runs.length - snapshot.runs.length }
              : {}),
            runs: snapshot.runs.map((run) => ({
              id: run.id,
              objective: run.objective,
              status: run.status,
              coordinatorThreadId: run.coordinatorThreadId,
            })),
            tasks: snapshot.tasks.map((task) => ({
              ...toTaskSummary(task),
              ...(input.taskId === undefined ? {} : { result: task.result }),
            })),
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
            desktopInstall: extras.desktopInstall,
            repos: [...extras.repos],
            wrapUpDiagnostic: extras.wrapUpDiagnostic,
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
      bot_wrap_up: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_wrap_up");
          const service = yield* requireService();
          const result = yield* service
            .wrapUp({
              callerThreadId: threadScope.thread.threadId,
              mode: input.mode,
              accepted: input.accepted ?? false,
              memorySaved: input.memorySaved,
              repos: input.repos ?? [],
              cards: input.cards ?? [],
              next: input.next ?? null,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            ok: result.ok,
            steps: result.steps.map((step) => ({ ...step })),
            willFold: result.willFold,
            message: result.message,
          };
        }),
      ),
      bot_patrol_report: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(
            scope,
            "bot_patrol_report",
          );
          const service = yield* requireService();
          return yield* service
            .patrolReport({
              callerThreadId: threadScope.thread.threadId,
              lookedAt: input.lookedAt,
              found: input.found,
              summary: input.summary,
            })
            .pipe(Effect.mapError(mapCollabError));
        }),
      ),
      bot_item: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_item");
          const service = yield* requireService();
          const result = yield* service
            .itemAction({
              callerThreadId: threadScope.thread.threadId,
              action: input.action,
              itemId: input.itemId,
              title: input.title,
              origin: input.origin,
              originDetail: input.originDetail,
              assigneeType: input.assigneeType,
              assigneeLabel: input.assigneeLabel,
              workerTaskId: input.workerTaskId,
              state: input.state,
              waitingReason: input.waitingReason,
              note: input.note,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            ...(result.item
              ? {
                  item: {
                    id: result.item.id,
                    number: result.item.number,
                    title: result.item.title,
                    origin: result.item.origin,
                    assigneeType: result.item.assigneeType,
                    assigneeLabel: result.item.assigneeLabel,
                    workerTaskId: result.item.workerTaskId,
                    workerTaskIds: [
                      ...(result.item.workerTaskIds ??
                        (result.item.workerTaskId ? [result.item.workerTaskId] : [])),
                    ],
                    state: result.item.state,
                    waitingReason: result.item.waitingReason,
                    lastMovedAt: result.item.lastMovedAt,
                  },
                }
              : {}),
            ...(result.items
              ? {
                  items: result.items.map((item) => ({
                    id: item.id,
                    number: item.number,
                    title: item.title,
                    origin: item.origin,
                    assigneeType: item.assigneeType,
                    assigneeLabel: item.assigneeLabel,
                    workerTaskId: item.workerTaskId,
                    workerTaskIds: [
                      ...(item.workerTaskIds ?? (item.workerTaskId ? [item.workerTaskId] : [])),
                    ],
                    state: item.state,
                    waitingReason: item.waitingReason,
                    lastMovedAt: item.lastMovedAt,
                  })),
                }
              : {}),
          };
        }),
      ),
      bot_memory: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_memory");
          const service = yield* requireService();
          return yield* service
            .memoryAddFromBot({
              callerThreadId: threadScope.thread.threadId,
              action: input.action,
              lineId: input.lineId,
              text: input.text,
              topic: input.topic,
              topicTitle: input.topicTitle,
              kind: input.kind,
            })
            .pipe(Effect.mapError(mapCollabError));
        }),
      ),
      bot_peer: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_peer");
          const service = yield* requireService();
          return yield* service
            .peerAction({
              callerThreadId: threadScope.thread.threadId,
              action: input.action,
              targetBotId: input.targetBotId,
              title: input.title,
              body: input.body,
              requestId: input.requestId,
              reply: input.reply,
            })
            .pipe(Effect.mapError(mapCollabError));
        }),
      ),
      bot_profile: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_profile");
          const service = yield* requireService();
          return yield* service
            .updateSelfProfile({
              callerThreadId: threadScope.thread.threadId,
              name: input.name,
              description: input.description,
              avatarColor: input.avatarColor,
              avatarUrl: input.avatarUrl,
              clearAvatarImage: input.clearAvatarImage,
            })
            .pipe(Effect.mapError(mapCollabError));
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof BotCollabToolkit.tools>;

    return handlers;
  }),
);
