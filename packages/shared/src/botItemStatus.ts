/**
 * What the owner sees for one demand (an Item): three words, whatever the Bot is doing inside.
 * Retrying, fixing, merging, installing and queueing all read as "in_progress".
 */
export type BotPublicStatus = "in_progress" | "accepted" | "needs_you";

/** A question the Bot gets this long to answer before it becomes the owner's. */
const BOT_OWNER_GRACE_MS = 60_000;
/** A failed worker gets this long for the Bot's own retries before it does. */
const BOT_AUTO_HANDLING_MS = 3 * 60_000;
/** A failed worker stops asking after this long if nobody retried or gave it up. */
const FAILED_ASKS_MS = 24 * 3_600_000;
/**
 * A stuck worker is handed back to the Bot when it sticks, then again every 10 minutes,
 * three times at most. The owner sees it once that run of notices is over.
 */
export const BOT_STUCK_REWAKE_MS = 10 * 60_000;
export const BOT_STUCK_REWAKE_MAX = 3;
const BOT_STUCK_OWNER_AFTER_MS = BOT_STUCK_REWAKE_MS * (BOT_STUCK_REWAKE_MAX + 1);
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
  readonly stuckNotifiedAt?: string | null | undefined;
}

export interface BotStatusQuestionLike {
  readonly taskId: string;
  readonly status: string;
  readonly createdAt: string;
}

export function botItemTaskIds(item: BotStatusItemLike): ReadonlyArray<string> {
  return item.workerTaskIds?.length
    ? item.workerTaskIds
    : item.workerTaskId
      ? [item.workerTaskId]
      : [];
}

function isCancelled(task: BotStatusTaskLike): boolean {
  return task.status === "cancelled" || task.errorMessage === "Cancelled.";
}

function replacedByLaterTask(
  task: BotStatusTaskLike,
  tasks: ReadonlyArray<BotStatusTaskLike>,
): boolean {
  return tasks.some(
    (other) =>
      other.id !== task.id &&
      other.title === task.title &&
      other.createdAt > task.createdAt &&
      !isCancelled(other),
  );
}

/** When a plain stuck task becomes the owner's, or null when this reminder does not apply. */
function botStuckEscalatesAtMs(task: BotStatusTaskLike): number | null {
  if (task.status !== "stuck") return null;
  const started = Date.parse(task.stuckNotifiedAt ?? task.updatedAt);
  if (!Number.isFinite(started)) return null;
  return started + BOT_STUCK_OWNER_AFTER_MS;
}

export function botStuckNeedsOwner(
  task: BotStatusTaskLike,
  tasks: ReadonlyArray<BotStatusTaskLike>,
  nowMs: number,
): boolean {
  const at = botStuckEscalatesAtMs(task);
  return at !== null && at <= nowMs && !replacedByLaterTask(task, tasks);
}

/** How a task is stuck for good: failed, and nobody started the same job again. */
export function botTaskTrouble(
  task: BotStatusTaskLike,
  tasks: ReadonlyArray<BotStatusTaskLike>,
): "failed" | null {
  if (task.status !== "failed" || isCancelled(task)) return null;
  return replacedByLaterTask(task, tasks) ? null : "failed";
}

function ownerDueAtMs(timestamp: string, graceMs: number): number {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms + graceMs : Number.NEGATIVE_INFINITY;
}

function questionOwnerDueAtMs(question: BotStatusQuestionLike): number | null {
  return question.status === "pending"
    ? ownerDueAtMs(question.createdAt, BOT_OWNER_GRACE_MS)
    : null;
}

export function botQuestionNeedsOwner(question: BotStatusQuestionLike, nowMs: number): boolean {
  const dueAt = questionOwnerDueAtMs(question);
  return dueAt !== null && dueAt <= nowMs;
}

function failureOwnerWindow(task: BotStatusTaskLike) {
  const dueAt = ownerDueAtMs(task.updatedAt, BOT_AUTO_HANDLING_MS);
  return {
    dueAt,
    expiresAt: Number.isFinite(dueAt)
      ? dueAt - BOT_AUTO_HANDLING_MS + FAILED_ASKS_MS
      : Number.POSITIVE_INFINITY,
  };
}

export function botFailedNeedsOwner(
  task: BotStatusTaskLike,
  tasks: ReadonlyArray<BotStatusTaskLike>,
  nowMs: number,
): boolean {
  if (botTaskTrouble(task, tasks) === null) return false;
  const { dueAt, expiresAt } = failureOwnerWindow(task);
  return dueAt <= nowMs && nowMs < expiresAt;
}

/**
 * Whether the owner has to decide something for these tasks. A decision gate is the Bot's to
 * settle with `bot_gate`, so a pending one is never the owner's. `nextDueAtMs` is when a grace
 * period ends, so a caller can look again then.
 */
export function botTasksNeedOwner(input: {
  readonly tasks: ReadonlyArray<BotStatusTaskLike>;
  readonly questions: ReadonlyArray<BotStatusQuestionLike>;
  readonly nowMs: number;
}): { readonly needsOwner: boolean; readonly nextDueAtMs: number | null } {
  const { tasks, nowMs } = input;
  if (tasks.length === 0) return { needsOwner: false, nextDueAtMs: null };
  const ids = new Set(tasks.map((task) => task.id));
  let nextDueAtMs: number | null = null;
  const schedule = (at: number) => {
    if (Number.isFinite(at) && at > nowMs) {
      nextDueAtMs = nextDueAtMs === null ? at : Math.min(nextDueAtMs, at);
    }
  };
  let needsOwner = false;
  for (const question of input.questions) {
    if (!ids.has(question.taskId)) continue;
    const at = questionOwnerDueAtMs(question);
    if (at === null) continue;
    if (at <= nowMs) needsOwner = true;
    else schedule(at);
  }
  for (const task of tasks) {
    const escalatesAt = botStuckEscalatesAtMs(task);
    if (escalatesAt !== null && !replacedByLaterTask(task, tasks)) {
      if (escalatesAt <= nowMs) needsOwner = true;
      else schedule(escalatesAt);
    }
    if (botTaskTrouble(task, tasks) === null) continue;
    const { dueAt, expiresAt } = failureOwnerWindow(task);
    if (nowMs >= expiresAt) continue;
    if (nowMs >= dueAt) needsOwner = true;
    else schedule(dueAt);
    schedule(expiresAt);
  }
  return { needsOwner, nextDueAtMs };
}

export function botItemPublicStatus(input: {
  readonly item: BotStatusItemLike;
  readonly tasksById: ReadonlyMap<string, BotStatusTaskLike>;
  readonly questions: ReadonlyArray<BotStatusQuestionLike>;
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
