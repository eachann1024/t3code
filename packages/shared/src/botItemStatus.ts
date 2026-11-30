/**
 * What the owner sees for one demand (an Item): three words, whatever the Bot is doing inside.
 * Retrying, fixing, merging, installing and queueing all read as "in_progress".
 */
export type BotPublicStatus = "in_progress" | "accepted" | "needs_you";

/** A question or approval the Bot gets this long to answer before it becomes the owner's. */
const BOT_OWNER_GRACE_MS = 60_000;
/** A failed worker or merge conflict gets this long for the Bot's own retries before it does. */
const BOT_AUTO_HANDLING_MS = 3 * 60_000;
/** A failed worker stops asking after this long if nobody retried or gave it up. */
const FAILED_ASKS_MS = 24 * 3_600_000;
/** A finished demand stays in the lists this long after it closed. Seeing it does not extend that. */
const BOT_ACCEPTED_LISTED_MS = 30 * 60_000;

export interface BotStatusItemLike {
  readonly state: "in_progress" | "waiting" | "stale" | "done" | "dropped";
  readonly workerTaskId: string | null;
  readonly workerTaskIds?: ReadonlyArray<string> | undefined;
}

export interface BotStatusTaskLike {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly mergeState?: string | null | undefined;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotStatusQuestionLike {
  readonly taskId: string;
  readonly status: string;
  readonly createdAt: string;
}

export interface BotStatusGateLike {
  readonly status: string;
  readonly blockedTaskIds: ReadonlyArray<string>;
  readonly createdAt: string;
}

export function botItemTaskIds(item: BotStatusItemLike): ReadonlyArray<string> {
  return item.workerTaskIds ?? (item.workerTaskId ? [item.workerTaskId] : []);
}

function isCancelled(task: BotStatusTaskLike): boolean {
  return task.status === "cancelled" || task.errorMessage === "Cancelled.";
}

/** How a task is stuck for good: failed or in conflict, and nobody started the same job again. */
export function botTaskTrouble(
  task: BotStatusTaskLike,
  tasks: ReadonlyArray<BotStatusTaskLike>,
): "failed" | "conflict" | null {
  const trouble =
    task.mergeState === "conflict" && task.status === "stuck"
      ? "conflict"
      : task.status === "failed" && !isCancelled(task)
        ? "failed"
        : null;
  if (trouble === null) return null;
  const retried = tasks.some(
    (other) =>
      other.id !== task.id &&
      other.title === task.title &&
      other.createdAt > task.createdAt &&
      !isCancelled(other),
  );
  return retried ? null : trouble;
}

/**
 * Whether the owner has to decide something for these tasks. `nextDueAtMs` is when a grace
 * period ends, so a caller can look again then.
 */
export function botTasksNeedOwner(input: {
  readonly tasks: ReadonlyArray<BotStatusTaskLike>;
  readonly questions: ReadonlyArray<BotStatusQuestionLike>;
  readonly gates: ReadonlyArray<BotStatusGateLike>;
  readonly nowMs: number;
}): { readonly needsOwner: boolean; readonly nextDueAtMs: number | null } {
  const { tasks, nowMs } = input;
  const ids = new Set(tasks.map((task) => task.id));
  let nextDueAtMs: number | null = null;
  const due = (createdAt: string, graceMs: number): boolean => {
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return true;
    const dueMs = createdMs + graceMs;
    if (dueMs <= nowMs) return true;
    nextDueAtMs = nextDueAtMs === null ? dueMs : Math.min(nextDueAtMs, dueMs);
    return false;
  };
  let needsOwner = false;
  for (const question of input.questions) {
    if (question.status === "pending" && ids.has(question.taskId)) {
      if (due(question.createdAt, BOT_OWNER_GRACE_MS)) needsOwner = true;
    }
  }
  for (const gate of input.gates) {
    if (gate.status === "pending" && gate.blockedTaskIds.some((id) => ids.has(id))) {
      if (due(gate.createdAt, BOT_OWNER_GRACE_MS)) needsOwner = true;
    }
  }
  for (const task of tasks) {
    const trouble = botTaskTrouble(task, tasks);
    if (trouble === null) continue;
    const settledMs = Date.parse(task.updatedAt);
    if (trouble === "failed" && Number.isFinite(settledMs) && nowMs - settledMs > FAILED_ASKS_MS) {
      continue;
    }
    if (due(task.updatedAt, BOT_AUTO_HANDLING_MS)) needsOwner = true;
  }
  return { needsOwner, nextDueAtMs };
}

export function botItemPublicStatus(input: {
  readonly item: BotStatusItemLike;
  readonly tasksById: ReadonlyMap<string, BotStatusTaskLike>;
  readonly questions: ReadonlyArray<BotStatusQuestionLike>;
  readonly gates: ReadonlyArray<BotStatusGateLike>;
  readonly nowMs: number;
}): { readonly status: BotPublicStatus | null; readonly nextDueAtMs: number | null } {
  const { item } = input;
  if (item.state === "dropped") return { status: null, nextDueAtMs: null };
  if (item.state === "done") return { status: "accepted", nextDueAtMs: null };
  if (item.state === "waiting" || item.state === "stale") {
    return { status: "needs_you", nextDueAtMs: null };
  }
  const tasks = botItemTaskIds(item).flatMap((id) => {
    const task = input.tasksById.get(id);
    return task ? [task] : [];
  });
  const { needsOwner, nextDueAtMs } = botTasksNeedOwner({
    tasks,
    questions: input.questions,
    gates: input.gates,
    nowMs: input.nowMs,
  });
  return { status: needsOwner ? "needs_you" : "in_progress", nextDueAtMs };
}

/** When an accepted demand leaves the lists. Close time wins; `lastMovedAt` covers a missing one. */
export function botAcceptedListedUntilMs(input: {
  readonly closedAt?: string | null | undefined;
  readonly lastMovedAt?: string | null | undefined;
}): number | null {
  const closedMs = Date.parse(input.closedAt ?? "");
  const startMs = Number.isFinite(closedMs) ? closedMs : Date.parse(input.lastMovedAt ?? "");
  return Number.isFinite(startMs) ? startMs + BOT_ACCEPTED_LISTED_MS : null;
}

/** Accepted demands leave the lists 30 minutes after they closed. Every other status stays. */
export function isBotDemandListed(input: {
  readonly status: BotPublicStatus | null;
  readonly closedAt?: string | null | undefined;
  readonly lastMovedAt?: string | null | undefined;
  readonly nowMs: number;
}): boolean {
  if (input.status === null) return false;
  if (input.status !== "accepted") return true;
  const untilMs = botAcceptedListedUntilMs(input);
  return untilMs === null || input.nowMs < untilMs;
}
