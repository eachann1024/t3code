import {
  BotPatrolUpdatePatch,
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
import { BotCollabService } from "./BotCollabService.ts";
import { BOT_TASK_KINDS } from "./BotModelRouting.ts";
import type { BotCollabError, BotDispatchTaskInput } from "./BotCollabServiceTypes.ts";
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

const BotTaskKindInput = Schema.Literals(BOT_TASK_KINDS);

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
  kind: Schema.optional(BotTaskKindInput),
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
  kind: Schema.optional(BotTaskKindInput),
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
  modelFallbackTo: Schema.NullOr(Schema.String),
  modelFallbackReason: Schema.NullOr(Schema.String),
  modelSource: Schema.NullOr(Schema.Literals(["owner_configured", "owner_named"])),
});

const BotDispatchTool = Tool.make("bot_dispatch", {
  description:
    "Start worker tasks: `tasks`, or one task from the top-level `title` and `spec`. They run in parallel, also when their scopes overlap; only `dependsOn` makes one wait. `repo` (absolute path of a git repository) gives each worker its own checkout of the latest branch; when the project's auto-merge setting is on T3 rebases and merges the commits when the worker finishes, otherwise they stay on the worker's own branch. `scope` is a label only; a top-level `scope` or `repo` applies to the tasks that set none. `itemId` links an Item you own (open or finished; a finished one reopens) instead of a new one: pass it whenever the owner's message revises, adds to or redoes an existing demand, since each dispatch to an Item is one more iteration of that demand; leave it out only for a wholly new demand. Without it, a task that depends on a task of an Item, or follows an owner quote of one of your earlier messages, joins that Item anyway. And `autoClose: true` closes it once its tasks have merged. `requiresGate` or `gateId` holds a task for a `bot_gate` decision. Without `target`, the Bot's worker model is used, or the Bot's own model when none is set; a model table the owner configured by `kind` (implement, fix, investigate, chore, review, web, design, hard) only adds fallbacks. `target` wins and `targetReason` says why. Change a task that exists with `bot_task`.",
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
    "Worker only: pause this worker and ask the coordinator a question. End your turn right after; you are woken when it is answered.",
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
    "Answer a worker's pending question (`questionId`). The worker wakes once all its questions are answered.",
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
    "Worker only: submit your final report (`status`, `summary`, `result`, `changedFiles`, optional `board`), once per dispatch and again after T3 hands a merge back. `summary` goes to the owner as written: plain words, at most 3 lines, no commit ids, file paths or jargon. Attach `board` only when ≥3 metrics, comparison table, bars, trend, or structured cards help (blocks: `kpi`, `bars`, `line`, `table`, `cards`; omit for simple results). Commit everything in your folder first; when T3 merges for you, do not create a branch. Set `needsCoordinator: true` with a one-line `needsCoordinatorReason` when the coordinator must act or relay an important owner notice (e.g. app rebuilt, please restart).",
  parameters: Schema.Struct({
    taskId: Schema.optional(TrimmedNonEmptyString),
    dispatchId: Schema.optional(TrimmedNonEmptyString),
    status: Schema.Literals(["completed", "failed"]),
    summary: TrimmedNonEmptyString,
    result: Schema.optional(Schema.String),
    board: Schema.optional(Schema.Unknown),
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
  description: "Create, approve, reject or list decision gates of this run.",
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
    "Inspect collaboration state: active and the latest finished runs (`runId` or `taskId` narrows to one; `taskId` also returns that task's full stored `result`), task statuses with merge commit SHA and pre-commit exit receipts, pending questions, gates, `demandCount` and `demands` (one per Item, with iteration count and status; finished ones only the newest 20: use these, never count tasks), repo HEADs and wrap-up diagnostics. A task's `state` line says whether it runs, waits (and why: parallel limit, `dependsOn`), merges, conflicts or was cancelled.",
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
    /** One entry per demand (Item), counted by the server. Iterations are versions of one demand. */
    demandCount: Schema.Int,
    demands: Schema.Array(
      Schema.Struct({
        itemId: Schema.String,
        number: Schema.Int,
        title: Schema.String,
        iterations: Schema.Int,
        status: Schema.Literals(["in_progress", "accepted", "needs_you"]),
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
    "Remove a finished task's worker folder. T3 already removes a successful task's folder itself; use this for failed or cancelled tasks, or once whatever kept it is fixed. Never removes uncommitted, untracked, unmerged or locked work.",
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
    "Report how many places the current scheduled patrol checked (`lookedAt`) and found (`found`).",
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
    "Numbered Items on your plate: `list`, `open`, `update`, `wait` (with `waitingReason`), or `close` as `done` or `dropped`. Close with a 1–2 line readable conclusion in `note`: it goes onto the result card. Optionally attach `board` on `close`/`update` when a structured visual summary helps.",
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
    board: Schema.optional(Schema.Unknown),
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
    'Change your own memory. `add` saves one short line (`text`; `kind: "rule"` puts it under the owner\'s rules, anything else is a note; `topic` files it), `edit` rewrites the line `lineId` to `text`, `forget` archives it. A line that repeats a saved one is merged into it. Rejects secrets.',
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
    "Reach another Bot: `ask` for input while you keep the job, `reply` to a peer's ask (`requestId`), or `handover` a job onto its plate.",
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
    "Update your own name, description or avatar (`avatarColor`, `avatarUrl` or `clearAvatarImage`). Never another Bot's.",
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

const BotTeamMemberSchema = Schema.Struct({
  botId: Schema.String,
  name: Schema.String,
  role: Schema.Literals(["member", "lead"]),
  description: Schema.String,
  paused: Schema.Boolean,
  awaitingOwner: Schema.Boolean,
  patrolOn: Schema.Boolean,
  openItems: Schema.Int,
  waitingItems: Schema.Int,
});

const BotTeamTool = Tool.make("bot_team", {
  description:
    "Lead Bot only. Manage the other Bots: `list` them with their open Items, `read` one (its SOUL.md and Items), `update` one (`name`, `description`, `avatarColor`, `soul` as the whole new SOUL.md, `patrol` schedule, or `paused: true` to switch it off), or `create` one (`name`, optional `description` and `soul`). An update takes effect at once, is recorded with the old values, and your owner can take it back; give `reason` in one line. A created Bot stays switched off until your owner switches it on. You cannot switch a Bot on, delete one, or change yourself. To give a Bot work use `bot_peer` `handover`; you are woken when it closes that job.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "update", "create"]),
    targetBotId: Schema.optional(TrimmedNonEmptyString),
    name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_LENGTH))),
    description: Schema.optional(
      Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_LENGTH)),
    ),
    avatarColor: Schema.optional(BotAvatarColor),
    soul: Schema.optional(Schema.String),
    paused: Schema.optional(Schema.Boolean),
    patrol: Schema.optional(BotPatrolUpdatePatch),
    reason: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    members: Schema.optional(Schema.Array(BotTeamMemberSchema)),
    member: Schema.optional(BotTeamMemberSchema),
    soul: Schema.optional(Schema.String),
    items: Schema.optional(Schema.Array(Schema.String)),
    changeId: Schema.optional(Schema.String),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Manage the Bot team")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotWrapUpTool = Tool.make("bot_wrap_up", {
  description:
    "Wrap up: verify finished workers from their recorded merge SHAs and pre-commit exit status, check that every repo you or your workers touched is clean (`repos` adds others) and that Items are in order, and report every blocker at once; a check that cannot run is a blocker. Worker folders are cleaned only when nothing blocks. Then the conversation folds by Item once this turn and any queued messages end: closed Items become result cards, other turns and the latest ones stay word for word. Nothing is deleted from the thread.",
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
    "Change a task of yours: `amend` (set `spec`, `appendSpec`, `title`, `scope`, `dependsOn`, `target` or `itemId`; on a running task the change reaches its worker as a message), `cancel` (a queued task; when others depend on it pass `dependentAction` `remove`, or `repoint` with `replaceWithTaskId`), `merge` (queued `sourceTaskId` into queued `taskId`; its dependents move to `taskId`), `reorder` (queued tasks of one run via `taskIds`, or `taskId` with `beforeTaskId` or `afterTaskId`) or `takeover` (stop the running worker, then continue the same task in the same folder and Item once that run has stopped; uncommitted changes and commits stay; if the old run cannot be stopped, no new worker starts). `appendSpec` or `note` on takeover is added to the continuation.",
  parameters: Schema.Struct({
    action: Schema.Literals(["amend", "cancel", "merge", "reorder", "takeover"]),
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
    outcome: Schema.Literals([
      "amended",
      "forwarded",
      "cancelled",
      "merged",
      "reordered",
      "taken_over",
    ]),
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
  .annotate(Tool.Title, "Amend, cancel, merge, reorder, or take over bot tasks")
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
  BotTeamTool,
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
  readonly modelFallbackTo?: string | null | undefined;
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
    modelFallbackTo: task.modelFallbackTo ?? null,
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
                kind: item.kind ?? input.kind,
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
              kind: input.kind,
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
              board: input.board,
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
            demandCount: extras.demandCount,
            demands: [...extras.demands],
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
              board: input.board,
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
      bot_team: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "bot_team");
          const service = yield* requireService();
          const result = yield* service
            .teamAction({
              callerThreadId: threadScope.thread.threadId,
              action: input.action,
              targetBotId: input.targetBotId,
              name: input.name,
              description: input.description,
              avatarColor: input.avatarColor,
              soul: input.soul,
              paused: input.paused,
              patrol: input.patrol,
              reason: input.reason,
            })
            .pipe(Effect.mapError(mapCollabError));
          return {
            message: result.message,
            ...(result.members !== undefined ? { members: [...result.members] } : {}),
            ...(result.member !== undefined ? { member: result.member } : {}),
            ...(result.soul !== undefined ? { soul: result.soul } : {}),
            ...(result.items !== undefined ? { items: [...result.items] } : {}),
            ...(result.changeId !== undefined ? { changeId: result.changeId } : {}),
          };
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
