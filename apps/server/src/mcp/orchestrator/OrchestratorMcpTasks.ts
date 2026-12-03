import {
  type RunId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadTimelineItem,
  ProviderRequestKind,
  ThreadId,
  delegatedTaskGroupId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
} from "@t3tools/contracts";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { firstLineTitle } from "../firstLineTitle.ts";
import type * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
} from "../McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode, taskPrompt } from "../delegatedTaskModes.ts";
import { isLiveCallerShell } from "../threadAccess.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import type * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  failure,
  threadManagementFailure,
  agentStopReason,
  errorMessage,
  stableCommandId,
} from "./OrchestratorMcpShared.ts";
import type { OrchestratorMcpServiceShape } from "./OrchestratorMcpServiceShape.ts";
import type { makeOrchestratorMcpContext } from "./OrchestratorMcpContext.ts";
import type { makeModelTools } from "./OrchestratorMcpModels.ts";

const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;

const MAX_LISTED_TASKS = 10;

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
export function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

export function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
export function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

export function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = monitorUpdateRunIds(projection.messages, projection.runs);
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

export function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

export function makeTaskTools({
  threadManagement,
  threadLaunch,
  gitDriver,
  remoteDelegation,
  requireProject,
  requireCapability,
  loadThreadRecords,
  loadCallerRecords,
  loadTasks,
  loadThreadCaller,
  loadProviders,
  parentWorkspaceCwd,
  resolveTargetRechecking,
  requestKey,
}: {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly threadLaunch: ThreadLaunchService.ThreadLaunchService["Service"];
  readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
  readonly remoteDelegation: RemoteDelegation.RemoteDelegation["Service"];
  readonly requireProject: ReturnType<typeof makeOrchestratorMcpContext>["requireProject"];
  readonly requireCapability: ReturnType<typeof makeOrchestratorMcpContext>["requireCapability"];
  readonly loadThreadRecords: ReturnType<typeof makeOrchestratorMcpContext>["loadThreadRecords"];
  readonly loadCallerRecords: ReturnType<typeof makeOrchestratorMcpContext>["loadCallerRecords"];
  readonly loadTasks: ReturnType<typeof makeOrchestratorMcpContext>["loadTasks"];
  readonly loadThreadCaller: ReturnType<typeof makeOrchestratorMcpContext>["loadThreadCaller"];
  readonly loadProviders: ReturnType<typeof makeModelTools>["loadProviders"];
  readonly parentWorkspaceCwd: ReturnType<typeof makeModelTools>["parentWorkspaceCwd"];
  readonly resolveTargetRechecking: ReturnType<typeof makeModelTools>["resolveTargetRechecking"];
  readonly requestKey: ReturnType<typeof makeOrchestratorMcpContext>["requestKey"];
}) {
  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation = "task-status-acknowledge",
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* taskNotFound(scope, taskId);
    }
    if (task.childThreadId === null) {
      return yield* readRemoteTask(scope, task, waitTimedOut, acknowledgeTerminal);
    }
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls, {
      unsettled: task.result === null && task.cancelledRunId === undefined,
    });
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForRestart ? taskResultRun : undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [
      ...new Set(
        [taskResultRun?.id, terminalRun?.id, ...reportRuns.map((run) => run.id)].filter(
          (id): id is RunId => id !== undefined,
        ),
      ),
    ];
    const resultRecords = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const waitingForQuestion =
      (runStatus === "completed" || runStatus === "failed") &&
      childControls.runtimeRequests.some((request) => request.status === "pending");
    const workState =
      task.result !== null
        ? "result_available"
        : heldForRestart || waitingForQuestion
          ? "working"
          : taskWorkState;
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    const derivedResult =
      task.result !== null
        ? task.result
        : taskResultRun !== undefined && isTerminalTaskStatus(status)
          ? resultText(taskResultRun)
          : null;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const latestTerminalSummary = canExposeTaskRunResult(terminalRun)
      ? terminalRun.id === childRun?.id
        ? derivedResult
        : resultText(terminalRun)
      : null;
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const groupId = delegatedTaskGroupId(task);
    const result = {
      taskId: task.id,
      ...(groupId === undefined ? {} : { groupId }),
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) || task.completionDelivery?.state === "disposed"
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      acknowledgeTerminal &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      const acknowledgementRequestKey = yield* requestKey(undefined);
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: acknowledgementRequestKey,
            operation: acknowledgementOperation,
          }),
          parentThreadId: scope.thread.threadId,
          taskId,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, timeoutMs)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, Option.isNone(waited), true));
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    acknowledgeTerminal: boolean,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? (yield* remoteDelegation.runStatus(scope, task)) === "starting"
          ? "starting"
          : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    if (
      acknowledgeTerminal &&
      terminal &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: yield* requestKey(undefined),
            operation: "task-status-acknowledge",
          }),
          parentThreadId: scope.thread.threadId,
          taskId: task.id,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    const groupId = delegatedTaskGroupId(task);
    return {
      taskId: task.id,
      ...(groupId === undefined ? {} : { groupId }),
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: task.result,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, false, true);
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => readTask(scope, taskId, false, true)),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  return {
    readTask,
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      const title = firstLineTitle(input.title);
      const environmentId =
        input.target === undefined
          ? undefined
          : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
      if (input.target !== undefined && environmentId !== undefined) {
        yield* requireCapability(callerScope);
        const scope = yield* requireThreadScope(callerScope, "delegate_task");
        // The task's child runs as an ordinary thread there; this thread keeps the task.
        const { taskId } = yield* remoteDelegation.delegate(scope, {
          ...input,
          ...(title === undefined ? {} : { title }),
          target: { ...input.target, environmentId },
        });
        return yield* input.mode === "wait"
          ? awaitTask(scope, taskId, taskId, input.timeoutMs)
          : readTask(scope, taskId, false, true);
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      if (
        input.target?.projectId !== undefined &&
        input.target.projectId !== parent.thread.projectId
      ) {
        return yield* failure(
          "invalid_request",
          "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
        );
      }
      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Delegated tasks require an active run owned by this MCP provider session.",
        );
      }
      const providers = yield* loadProviders;
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "delegate-task",
      });
      const isRetryOfAcceptedDelegation = yield* threadManagement.hasReceipt(commandId);
      const target = yield* resolveTargetRechecking({
        parent,
        target: input.target,
        providers,
        cwd: yield* parentWorkspaceCwd(parent),
        skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
        skipAgentModeRefusal: isRetryOfAcceptedDelegation,
      });
      const runtimeMode = yield* resolveRuntimeMode(
        parent.thread.runtimeMode,
        input.runtimeMode,
        target,
      );
      const interactionMode = yield* resolveInteractionMode(
        parent.thread.interactionMode,
        input.interactionMode,
      );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      if (
        input.isolation === "worktree" &&
        !isRetryOfAcceptedDelegation &&
        (yield* threadLaunch.isNonGitProject(parent.thread.projectId))
      ) {
        // A plain project folder has no commit of its own; `HEAD` leaves each repository on its default branch.
        workspaceStrategy = { type: "worktree", baseRef: "HEAD", mirrorNodeModules: true };
      } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
        const project = yield* requireProject(parent.thread.projectId);
        const base = yield* gitDriver
          .resolveCommit({
            cwd: parent.thread.worktreePath ?? project.workspaceRoot,
            revision: "HEAD",
          })
          .pipe(
            Effect.mapError(() =>
              failure("invalid_request", "Unable to resolve the parent checkout commit."),
            ),
          );
        // Launch preparation creates the worktree from the project root, so a
        // parent checkout in another repository (such as a Git folder inside
        // Scratch) would hand it a commit it cannot find.
        if (parent.thread.worktreePath !== null) {
          yield* gitDriver
            .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
            .pipe(
              Effect.mapError(() =>
                failure(
                  "invalid_request",
                  `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                ),
              ),
            );
        }
        // Other repositories in the project can only match a branch name, so name the
        // parent's branch when it still points at the parent's commit.
        const branch = parent.thread.branch;
        const branchAtBase =
          branch !== null &&
          (yield* gitDriver
            .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
            .pipe(
              Effect.map((resolved) => resolved.commitSha === base.commitSha),
              Effect.orElseSucceed(() => false),
            ));
        workspaceStrategy = {
          type: "worktree",
          baseRef: branchAtBase ? branch : base.commitSha,
          startFromOrigin: false,
          mirrorNodeModules: true,
        };
      }
      const parentNodeId = parentRun.rootNodeId;
      // The command commits the child's preparing run, which only this call
      // prepares, so a caller that goes away must not stop it in between.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const result = yield* threadManagement
            .dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: taskPrompt(input),
              ...(title === undefined ? {} : { title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              group: { name: input.group ?? null, worktree: input.isolation === "worktree" },
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call until `awaitTask`
              // gives up the wait (timeout, cancelled call) and upgrades the wake.
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? threadManagementFailure(error)
                  : failure(
                      "orchestration_error",
                      `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
              ),
            );
          const taskEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.origin === "app_owned",
          );
          if (taskEvent?.event.type !== "subagent.updated") {
            return yield* failure(
              "orchestration_error",
              "Delegated task command did not produce a task projection.",
            );
          }
          const taskId = taskEvent.event.payload.id;
          const childThreadId = taskEvent.event.payload.childThreadId;
          const childRunEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "run.created" && stored.event.threadId === childThreadId,
          );
          if (
            childThreadId !== null &&
            childRunEvent?.event.type === "run.created" &&
            childRunEvent.event.payload.workspacePreparation !== undefined
          ) {
            yield* threadLaunch.prepareRun({
              commandId,
              threadId: childThreadId,
              runId: childRunEvent.event.payload.id,
            });
          }
          return yield* input.mode === "wait"
            ? awaitTask(scope, taskId, key, input.timeoutMs, restore)
            : restore(readTask(scope, taskId, false, true));
        }),
      );
    }),
    mergeTaskGroup: Effect.fn("OrchestratorMcpService.mergeTaskGroup")(
      function* (callerScope, groupId) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "task_group_merge");
        if (parent.thread.runtimeMode !== "full-access") {
          return yield* failure(
            "capability_denied",
            "Merging delegated worktrees requires full access. The user can merge from the group card.",
          );
        }
        return yield* threadManagement.mergeDelegatedGroup({
          threadId: scope.thread.threadId,
          groupId,
        });
      },
    ),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, false, true);
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* taskNotFound(scope, input.taskId);
        }
        return yield* remoteDelegation.cancel(scope, remoteTask, input);
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs", "messages"], { messageRoles: ["user"] })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          stopped.messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== input.taskId &&
              run.id !== current.childRunId &&
              !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove its queued turns, including the parent's follow-ups and held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      if (
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === input.taskId || run.id === current.childRunId),
        )
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
  } satisfies Pick<
    OrchestratorMcpServiceShape,
    "delegateTask" | "mergeTaskGroup" | "taskStatus" | "cancelTask"
  > & { readonly readTask: typeof readTask };
}
