import type { BotTaskRecord } from "./types.ts";

const DEFAULT_WATCHDOG_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PREP_WATCHDOG_TIMEOUT_MS = 10 * 60_000;
/** A command, tool or subagent still running earns this much silence before the worker counts as stuck. */
const RUNNING_TOOL_WATCHDOG_MIN_MS = 45 * 60_000;
export const WATCHDOG_CHECK_INTERVAL_MS = 30_000;

/** A finished worker or upkeep thread stays listed this long, then is archived. */
export const FINISHED_THREAD_ARCHIVE_MS = 0;

export const EVENT_CHECKPOINT_NAME = "orchestration_event_sink";

export function readWatchdogTimeoutMs(): number {
  const raw = process.env["T3_FORK_BOT_WATCHDOG_MS"];
  if (!raw) return DEFAULT_WATCHDOG_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_WATCHDOG_TIMEOUT_MS;
}

export function readPrepWatchdogTimeoutMs(execTimeoutMs: number): number {
  return Math.min(Math.max(execTimeoutMs * 2, DEFAULT_PREP_WATCHDOG_TIMEOUT_MS), 30 * 60_000);
}

export function readRunningToolWatchdogTimeoutMs(execTimeoutMs: number): number {
  return Math.max(execTimeoutMs, RUNNING_TOOL_WATCHDOG_MIN_MS);
}

/** A pending gate is the Bot's to settle: woken when it is made, then again after 10, 20 and 30 minutes at most. */
export const GATE_REWAKE_MS = 10 * 60_000;
export const GATE_REWAKE_MAX = 3;

export function gateWakeText(gate: {
  readonly id: string;
  readonly title: string;
  readonly question: string;
}): string {
  return `[Bot Worker Gate]\nGate ID: ${gate.id} (${gate.title})\nQuestion: ${gate.question}\nDecide this gate yourself using \`bot_gate\` (\`action: "approve" | "reject"\`, \`gateId: "${gate.id}"\`). Do NOT ask the owner.`;
}

/**
 * Counted working time, and a merge or post-merge phase, before the coordinator is woken. A
 * Bot's own setting decides for its workers (off until set); a chat that is not a Bot keeps 30 minutes.
 */
export const CHAT_WORK_LIMIT_MS = 30 * 60_000;

export function readWorkLimitOverrideMs(): number | null {
  const raw = process.env["T3_FORK_BOT_WORK_LIMIT_MS"];
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : null;
}

const TAKEOVER_CONTINUATION =
  "[Takeover continuation] The previous worker was stopped. Continue in this same folder. Keep every uncommitted change and commit. Do not reset, clean, check out another branch, or delete the folder.";

export function takeoverLeftAsIs(taskId: string, task: BotTaskRecord | null | undefined): string {
  if (task?.status === "failed" && task.errorMessage === "Cancelled.") {
    return `Task ${taskId} was cancelled while its worker was stopping. No new worker was started.`;
  }
  if (task?.status === "completed" || task?.status === "failed" || task?.status === "cancelled") {
    return `Task ${taskId} is already ${task.status}. No new worker was started.`;
  }
  return `Task ${taskId} changed before a new worker could start. No new worker was started, and the folder was not reset, cleaned, or deleted.`;
}

export function withTakeoverSpec(spec: string, note: string | undefined): string {
  const extra = note?.trim() ? `\n\n${note.trim()}` : "";
  if (spec.includes("[Takeover continuation]")) {
    return extra === "" ? spec : `${spec}${extra}`;
  }
  return `${spec}\n\n${TAKEOVER_CONTINUATION}${extra}`;
}

export function formatWorkSpan(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(sec / 60);
  return min > 0 ? `${min} min (${sec}s)` : `${sec}s`;
}

export function postMergeLimitText(input: {
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly step: string;
  readonly elapsedMs: number;
  readonly bucket: number;
  readonly taskIds: ReadonlyArray<string>;
  readonly attached: boolean;
}): string {
  return [
    `[Bot Post-Merge Still Running]`,
    `Repo: ${input.repoPath} (${input.targetBranch})`,
    `Step: ${input.step}`,
    `Elapsed: ${formatWorkSpan(input.elapsedMs)} (notice ${input.bucket})`,
    `Merged tasks: ${input.taskIds.join(", ") || "(none)"}`,
    input.attached
      ? `The check is stopped after 15 min and the install after 20 min when they exceed that. This notice is because the phase itself has lasted this long. T3 has not killed the current command.`
      : `The command for this step is still running after a restart, so the clock continues from the original start. T3 is not attached to its output and has not killed it.`,
    `Optional: wait for that timeout, or decide what to do if this step is the one that is stuck.`,
  ].join("\n");
}

export function postMergeInterruptedText(input: {
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly step: string;
  readonly elapsedMs: number;
  readonly taskIds: ReadonlyArray<string>;
  readonly retry: boolean;
}): string {
  return [
    `[Bot Post-Merge Interrupted]`,
    `Repo: ${input.repoPath} (${input.targetBranch})`,
    `Step: ${input.step}`,
    input.retry
      ? `The command stopped during a restart. T3 queued the checks again.`
      : `The command stopped before T3 could record the result. Check its outcome before running the step again.`,
    `Elapsed before it disappeared: ${formatWorkSpan(input.elapsedMs)}`,
    `Merged tasks: ${input.taskIds.join(", ") || "(none)"}`,
  ].join("\n");
}

export function detectCycleInDag(
  adjacency: ReadonlyMap<string, ReadonlyArray<string>>,
): string | null {
  const state = new Map<string, number>();
  const stack: Array<string> = [];

  const dfs = (node: string): string | null => {
    state.set(node, 1);
    stack.push(node);
    const deps = adjacency.get(node) ?? [];
    for (const dep of deps) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const cycleStart = stack.indexOf(dep);
        return [...stack.slice(cycleStart), dep].join(" -> ");
      }
      if (depState === 0) {
        const nested = dfs(dep);
        if (nested !== null) return nested;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of adjacency.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      const cycle = dfs(node);
      if (cycle !== null) return cycle;
    }
  }
  return null;
}
