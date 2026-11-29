import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { useNowAfter } from "../hooks/useDeadline";
import { useBotCollabState } from "./botCollabClient";
import { getBotWorkerTasks, getCompactedTaskIds, isWorkerMergeConflict } from "./botSelectors";
import type {
  BotCollabSnapshot,
  BotGateRecord,
  BotQuestionRecord,
  BotRecord,
  BotTaskRecord,
} from "./types";

/** A question or approval the Bot is given this long to answer before it becomes the owner's. */
const OWNER_GRACE_MS = 60_000;
/** A failed worker stops asking after this long if nobody retried or gave it up. */
const FAILED_ASKS_MS = 24 * 3_600_000;

export type BotAttentionItem =
  | {
      readonly kind: "question";
      readonly id: string;
      readonly task: BotTaskRecord;
      readonly question: BotQuestionRecord;
    }
  | {
      readonly kind: "gate";
      readonly id: string;
      readonly task: BotTaskRecord | null;
      readonly gate: BotGateRecord;
    }
  | { readonly kind: "failed"; readonly id: string; readonly task: BotTaskRecord }
  | { readonly kind: "conflict"; readonly id: string; readonly task: BotTaskRecord };

export interface BotAttention {
  /** Things only the owner can settle, oldest first. */
  readonly waiting: ReadonlyArray<BotAttentionItem>;
  /** Workers still on it, including ones the Bot is about to answer. */
  readonly working: ReadonlyArray<BotTaskRecord>;
  /** When the next unanswered question turns into the owner's, to re-evaluate then. */
  readonly nextDueAtMs: number | null;
}

/** A worker cancelled by the owner or the Bot is stored as a failure with this fixed note. */
export function isCancelledTask(task: BotTaskRecord): boolean {
  return task.status === "cancelled" || task.errorMessage === "Cancelled.";
}

function isFailedTask(task: BotTaskRecord): boolean {
  return task.status === "failed" && !isCancelledTask(task);
}

const WORKING_STATUSES: ReadonlySet<BotTaskRecord["status"]> = new Set([
  "queued",
  "running",
  "waiting_reply",
  "waiting_gate",
  "stuck",
]);

function selectBotAttention(
  snapshot: BotCollabSnapshot,
  bot: BotRecord,
  nowMs: number,
): BotAttention {
  const compacted = getCompactedTaskIds(snapshot, bot.id);
  const tasks = getBotWorkerTasks(snapshot, bot).filter((task) => !compacted.has(task.id));
  const taskById = new Map(tasks.map((task) => [task.id, task] as const));
  const runIds = new Set(
    snapshot.runs.filter((run) => run.coordinatorThreadId === bot.homeThreadId).map((r) => r.id),
  );

  const waiting: Array<BotAttentionItem & { readonly sortKey: string }> = [];
  const waitingTaskIds = new Set<string>();
  let nextDueAtMs: number | null = null;
  const notDueYet = (createdAt: string): boolean => {
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return false;
    const due = createdMs + OWNER_GRACE_MS;
    if (due <= nowMs) return false;
    nextDueAtMs = nextDueAtMs === null ? due : Math.min(nextDueAtMs, due);
    return true;
  };

  for (const question of snapshot.questions) {
    if (question.status !== "pending" || !runIds.has(question.runId)) continue;
    const task = taskById.get(question.taskId);
    if (!task || notDueYet(question.createdAt)) continue;
    waitingTaskIds.add(task.id);
    waiting.push({
      kind: "question",
      id: question.id,
      task,
      question,
      sortKey: question.createdAt,
    });
  }
  for (const gate of snapshot.gates) {
    if (gate.status !== "pending" || !runIds.has(gate.runId) || notDueYet(gate.createdAt)) {
      continue;
    }
    const task = gate.blockedTaskIds.map((id) => taskById.get(id)).find((t) => t !== undefined);
    for (const id of gate.blockedTaskIds) waitingTaskIds.add(id);
    waiting.push({ kind: "gate", id: gate.id, task: task ?? null, gate, sortKey: gate.createdAt });
  }

  for (const task of tasks) {
    if (isWorkerMergeConflict(task) && task.status === "stuck") {
      waitingTaskIds.add(task.id);
      waiting.push({ kind: "conflict", id: task.id, task, sortKey: task.updatedAt });
      continue;
    }
    if (!isFailedTask(task)) continue;
    const settledMs = Date.parse(task.updatedAt);
    if (Number.isFinite(settledMs) && nowMs - settledMs > FAILED_ASKS_MS) continue;
    // Someone already started the same job again.
    const retried = tasks.some(
      (other) =>
        other.id !== task.id &&
        other.title === task.title &&
        other.createdAt > task.createdAt &&
        !isCancelledTask(other),
    );
    if (retried) continue;
    waitingTaskIds.add(task.id);
    waiting.push({ kind: "failed", id: task.id, task, sortKey: task.updatedAt });
  }

  waiting.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  const working = tasks.filter(
    (task) => WORKING_STATUSES.has(task.status) && !waitingTaskIds.has(task.id),
  );
  return {
    waiting: waiting.map(({ sortKey: _sortKey, ...item }) => item),
    working,
    nextDueAtMs,
  };
}

export function useBotAttention(environmentId: EnvironmentId, bot: BotRecord | null): BotAttention {
  const { snapshot } = useBotCollabState(environmentId);
  const [dueAtMs, setDueAtMs] = useState<number | null>(null);
  const nowMs = useNowAfter(dueAtMs);
  const attention = bot
    ? selectBotAttention(snapshot, bot, nowMs)
    : { waiting: [], working: [], nextDueAtMs: null };
  if (dueAtMs !== attention.nextDueAtMs) setDueAtMs(attention.nextDueAtMs);
  return attention;
}
