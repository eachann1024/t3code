import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  isOrchestrationV2WorkActive,
  delegatedTaskGroupId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { type ProjectionRecords } from "../ProjectionStore.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { monitorUpdateRunIds } from "@t3tools/provider-core/server/subagentProjection";
import { type TaskLifecycleState } from "../taskLifecycle.ts";
import { isLiveRun } from "./runState.ts";

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

const DELEGATED_BATCH_MAX_WAIT_MS = 5 * 60 * 1000;

const DELEGATED_STARTUP_FAILURE_WAIT_MS = 1_500;

const MODEL_STARTUP_FAILURE =
  /\b(?:(?:unknown|unsupported|invalid|no such)[ _-]model|model[ _-](?:not[ _-]found|unavailable|not[ _-]supported)|model\b[^\r\n]{0,256}\b(?:not found|does not exist|not available|unavailable|not supported|no longer supported)|(?:did not (?:recognize|accept)|does not contain) the (?:selected )?model|no endpoints found)\b|模型.{0,128}(?:不存在|未找到|不可用|不支持)|找不到模型/iu;

const PI_FAILURE_STAGE =
  /\bPi \[stage=(startup|first-request|mid-run) model=([^\]\s]+)\] ([\s\S]+)/u;

const PI_STARTUP_CONFIGURATION_FAILURE =
  /^(?:The provider (?:rejected the credentials \(HTTP 401\)|denied access \(HTTP 403\)|endpoint was not found \(HTTP 404\))|The model provider's credentials are missing or invalid|Pi launch arguments are invalid|Pi model IDs must use provider\/model format)\.$/u;

const TRANSIENT_DELEGATED_FAILURE =
  /(?:^|[\W_])(?:429|rate[ _-]?limit(?:ed|ing)?|too many requests|time[ _-]?out|timed out|ETIMEDOUT|quota|resource[ _-]exhausted|deadline[ _-]exceeded|temporarily unavailable|overloaded)(?=$|[\W_])|限流|超时|配额/iu;

function delegatedStartupFailure(task: OrchestrationV2Subagent) {
  if (task.status !== "failed" || task.result === null) return undefined;
  const result = task.result.trim();
  const piFailure = PI_FAILURE_STAGE.exec(result);
  const reportedModel = piFailure?.[2];
  const model =
    reportedModel !== undefined && reportedModel !== "unknown"
      ? reportedModel
      : (task.executedModel ?? task.modelSelection?.model ?? task.model);
  if (
    model === null ||
    piFailure?.[1] === "mid-run" ||
    result.includes("\n\nLast assistant message before the run failed:") ||
    TRANSIENT_DELEGATED_FAILURE.test(result)
  )
    return undefined;

  const diagnostic = piFailure?.[3] ?? result;
  // Gateways can include a different request ID outside the actual error message.
  const message = /"message"\s*:\s*("(?:[^"\\]|\\["\\/bfnrt]|\\u[\da-fA-F]{4})*")/u.exec(
    diagnostic,
  )?.[1];
  let reason = diagnostic;
  if (message !== undefined) {
    try {
      reason = makeProviderFailure({ message: JSON.parse(message) as string }).message;
    } catch {
      // A truncated provider response still has its stored diagnostic.
    }
  }
  reason = reason
    .replace(/\s*,\s*(?:url|request[ _-]?id):.*$/isu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (
    !MODEL_STARTUP_FAILURE.test(reason) &&
    !MODEL_STARTUP_FAILURE.test(diagnostic) &&
    !(piFailure !== null && PI_STARTUP_CONFIGURATION_FAILURE.test(reason))
  )
    return undefined;
  const key = JSON.stringify([
    task.runId,
    task.remoteChild?.environmentId ?? null,
    task.providerInstanceId,
    model,
    reason,
  ]);
  return { model, reason, key };
}

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  const tasksById = new Map<string, OrchestrationV2Subagent>(tasks.map((task) => [task.id, task]));
  const failureById = new Map<string, NonNullable<ReturnType<typeof delegatedStartupFailure>>>();
  const failureGroups = new Map<string, Array<string>>();
  for (const taskId of taskIds) {
    const task = tasksById.get(taskId);
    const failure = task === undefined ? undefined : delegatedStartupFailure(task);
    if (failure === undefined) continue;
    failureById.set(taskId, failure);
    const group = failureGroups.get(failure.key);
    if (group === undefined) failureGroups.set(failure.key, [taskId]);
    else group.push(taskId);
  }
  return taskIds
    .flatMap((taskId) => {
      const task = tasksById.get(taskId);
      const failure = failureById.get(taskId);
      const group = failure === undefined ? undefined : failureGroups.get(failure.key);
      if (failure !== undefined && group !== undefined && group.length > 1) {
        if (group[0] !== taskId) return [];
        const reason =
          failure.reason.length <= 512 ? failure.reason : `${failure.reason.slice(0, 511)}…`;
        const summary = `${group.length} delegated tasks failed for the same reason. Model ${failure.model}. Reason ${reason}`;
        const detail = `${summary}\nUse task_status with each task ID to read the results. Task IDs ${group.join(", ")}.`;
        remainingBytes -= Buffer.byteLength(detail);
        return [detail];
      }
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return [detail];
        }
      }
      return [`${label}. Use task_status with taskId ${taskId} to read the result.`];
    })
    .join("\n\n");
}

export const parentTaskSyncBackoff = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

// Startup recovery settles whatever the child-to-parent sync still missed after this window.
export const parentTaskSyncRetry = parentTaskSyncBackoff.pipe(
  Schedule.upTo({ duration: Duration.hours(1) }),
);

export function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function delegatedCompletionIsResolved(task: OrchestrationV2Subagent): boolean {
  const state = task.completionDelivery?.state;
  return state === "acknowledged" || state === "delivered" || state === "disposed";
}

export function selectDelegatedCompletionTasks(
  parentRun: OrchestrationV2Run,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  now: DateTime.Utc,
  flushCompleted: boolean,
) {
  const nowMs = DateTime.toEpochMillis(now);
  const parentIsLive = isLiveRun(parentRun);
  const siblings = tasks.filter(
    (task) => task.origin === "app_owned" && task.runId === parentRun.id,
  );
  const hasActiveSibling = siblings.some(
    (task) =>
      isOrchestrationV2WorkActive(task.status) &&
      task.cancelledRunId === undefined &&
      !delegatedCompletionIsResolved(task),
  );
  const groupSizes = new Map<string, number>();
  for (const sibling of siblings) {
    const id = delegatedTaskGroupId(sibling);
    if (id !== undefined) groupSizes.set(id, (groupSizes.get(id) ?? 0) + 1);
  }
  const failureDeadlines = new Map<string, number>();
  const candidates = siblings.flatMap((task) => {
    const groupId = delegatedTaskGroupId(task);
    if (groupId !== undefined && (groupSizes.get(groupId) ?? 0) > 1) return [];

    if (task.completionDelivery?.state !== "pending" || !isTerminalDelegatedTaskStatus(task.status))
      return [];
    const completedAt = DateTime.toEpochMillis(task.completedAt ?? task.updatedAt);
    const deadline = completedAt + DELEGATED_BATCH_MAX_WAIT_MS;
    const waitsForBlockingRead =
      parentIsLive &&
      (task.group !== undefined || task.completionWake !== "always") &&
      nowMs < deadline;
    const failureKey = waitsForBlockingRead ? undefined : delegatedStartupFailure(task)?.key;
    if (failureKey !== undefined) {
      const failureDeadline = completedAt + DELEGATED_STARTUP_FAILURE_WAIT_MS;
      failureDeadlines.set(
        failureKey,
        Math.min(failureDeadlines.get(failureKey) ?? failureDeadline, failureDeadline),
      );
    }
    return [{ task, deadline, waitsForBlockingRead, failureKey }];
  });
  const flushSuccesses =
    flushCompleted ||
    !hasActiveSibling ||
    candidates.some(({ task, deadline, failureKey, waitsForBlockingRead }) => {
      if (waitsForBlockingRead) return false;
      if (task.status === "completed") return deadline <= nowMs;
      return failureKey === undefined || failureDeadlines.get(failureKey)! <= nowMs;
    });
  const ready: Array<OrchestrationV2Subagent> = [];
  let nextDeadline: number | undefined;
  for (const { task, deadline, waitsForBlockingRead, failureKey } of candidates) {
    const waitUntil = failureKey === undefined ? deadline : failureDeadlines.get(failureKey)!;
    if (
      waitUntil > nowMs &&
      (waitsForBlockingRead ||
        failureKey !== undefined ||
        (task.status === "completed" && !flushSuccesses))
    ) {
      nextDeadline = Math.min(nextDeadline ?? waitUntil, waitUntil);
    } else {
      ready.push(task);
    }
  }
  return { ready, nextDeadline };
}

export function delegatedLifecycleState(
  status: OrchestrationV2Subagent["status"],
): TaskLifecycleState {
  switch (status) {
    case "pending":
    case "idle":
      return "queued";
    case "waiting":
      return "waiting_question";
    case "interrupted":
      return "cancelled";
    case "running":
    case "completed":
    case "failed":
    case "cancelled":
      return status;
  }
}

export function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

export const DELEGATED_CHILD_RUN_WINDOW = 20;

export type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

/**
 * Callers pass the task's latest work run. A cancel also covers it when the run the cancel stopped
 * can never be a result: it ended before starting, or it completed as a monitor acknowledgement.
 */
export function cancelCoversRun(
  controls: Pick<DelegatedChildControls, "runs" | "messages">,
  cancelledRunId: RunId | undefined,
  run: OrchestrationV2Run,
): boolean {
  if (cancelledRunId === run.id) return true;
  if (cancelledRunId === undefined) return false;
  const cancelled = controls.runs.find((candidate) => candidate.id === cancelledRunId);
  if (cancelled === undefined || cancelled.completedAt === null) return false;
  const neverResult =
    cancelled.startedAt === null ||
    (cancelled.status === "completed" &&
      monitorUpdateRunIds(controls.messages, [cancelled]).has(cancelled.id));
  return neverResult && runRanAfter(cancelled, run);
}

export function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
export function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages, controls.runs);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}
