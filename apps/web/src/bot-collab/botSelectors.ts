import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type {
  BotCollabSnapshot,
  BotItemRecord,
  BotPeerRequestRecord,
  BotRecord,
  BotTaskRecord,
} from "./types";
import { parseBotWrapUpDetail } from "./botWrapUp";

/**
 * The server is merging this worker's commits right now. Only the server's own
 * merge state counts: tasks without a repo or merge record (older ones, or ones
 * with nothing to merge) are never "merging".
 */
export function isWorkerAwaitingMerge(task: BotTaskRecord): boolean {
  return task.mergeState === "merging" && task.status === "running";
}

/** A live merge hit a conflict and the worker still has to fix it. */
export function isWorkerMergeConflict(task: BotTaskRecord): boolean {
  return task.mergeState === "conflict" && (task.status === "running" || task.status === "stuck");
}

/** A finished worker stays in the sidebar this long after it settles, then leaves it for good. */
const FINISHED_WORKER_LISTED_MS = 30 * 60_000;

/**
 * When the task settled, from the worker's own done time. updatedAt is not used for a
 * completed task: it is rewritten by later bookkeeping. A cancelled task never submits
 * a done time, so its last write is when it settled. A missing or unreadable time counts
 * as long ago.
 */
export function finishedWorkerSettledAtMs(task: BotTaskRecord): number | null {
  if (isWorkerAwaitingMerge(task) || isWorkerMergeConflict(task)) return null;
  if (task.status !== "completed" && task.status !== "cancelled") return null;
  const settledMs = Date.parse(
    task.workerDoneSubmittedAt ?? (task.status === "cancelled" ? task.updatedAt : ""),
  );
  return Number.isFinite(settledMs) ? settledMs : 0;
}

/**
 * Settled worker tasks that a wrap-up already folded into a result card: the Bot's
 * conversation was rebuilt without them, so the sidebar no longer lists them.
 */
export function getCompactedTaskIds(snapshot: BotCollabSnapshot, botId: string): Set<string> {
  const foldedItemIds = new Set<string>();
  for (const record of snapshot.timelineRecords ?? []) {
    if (record.botId !== botId || record.kind !== "wrap_up") continue;
    if (record.status !== "completed" && record.status !== "rebuilding") continue;
    for (const card of parseBotWrapUpDetail(record.detail).cards) foldedItemIds.add(card.itemId);
  }
  const taskIds = new Set<string>();
  if (foldedItemIds.size === 0) return taskIds;
  for (const item of snapshot.items ?? []) {
    if (item.botId !== botId || !foldedItemIds.has(item.id)) continue;
    for (const id of item.workerTaskIds ?? (item.workerTaskId ? [item.workerTaskId] : [])) {
      taskIds.add(id);
    }
  }
  return taskIds;
}

export interface ThreadHierarchyLike {
  readonly id: string;
  readonly parentThreadId?: string | null | undefined;
  readonly lineage?:
    | {
        readonly parentThreadId?: string | null | undefined;
        readonly relationshipToParent?: "fork" | "subagent" | null | undefined;
      }
    | null
    | undefined;
}

export function getBotForHomeThread(
  snapshot: BotCollabSnapshot,
  threadId: string,
): BotRecord | null {
  const bots = snapshot.bots ?? [];
  return bots.find((bot) => bot.deletedAt === null && bot.homeThreadId === threadId) ?? null;
}

/**
 * Collects every thread id owned by any active Bot: the Bot's home conversation,
 * every worker and memory upkeep thread the server lists for it, every worker
 * thread in the loaded runs, and any nested subagents spawned underneath them.
 */
function getAllBotOwnedThreadIds(
  snapshot: BotCollabSnapshot,
  threads?: ReadonlyArray<ThreadHierarchyLike>,
): ReadonlySet<string> {
  const owned = new Set<string>();
  const botHomeIds = new Set<string>();
  for (const bot of snapshot.bots ?? []) {
    if (bot.deletedAt !== null) continue;
    owned.add(bot.homeThreadId);
    botHomeIds.add(bot.homeThreadId);
  }
  const liveBotIds = new Set(
    (snapshot.bots ?? []).filter((bot) => bot.deletedAt === null).map((bot) => bot.id),
  );
  for (const entry of snapshot.ownedThreads ?? []) {
    if (liveBotIds.has(entry.botId)) owned.add(entry.threadId);
  }
  if (botHomeIds.size > 0) {
    const botRunIds = new Set<string>();
    for (const run of snapshot.runs) {
      if (botHomeIds.has(run.coordinatorThreadId)) {
        botRunIds.add(run.id);
      }
    }
    for (const task of snapshot.tasks) {
      if (botRunIds.has(task.runId) && task.workerThreadId !== null) {
        owned.add(task.workerThreadId);
      }
    }
  }
  if (threads && threads.length > 0 && owned.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const thread of threads) {
        // A fork or side chat is the owner's own conversation, not the Bot's work.
        if (thread.lineage?.relationshipToParent !== "subagent") continue;
        const parentId = thread.parentThreadId ?? thread.lineage.parentThreadId ?? null;
        if (parentId !== null && owned.has(parentId) && !owned.has(thread.id)) {
          owned.add(thread.id);
          changed = true;
        }
      }
    }
  }
  return owned;
}

export function isBotOwnedThreadId(
  snapshot: BotCollabSnapshot,
  threads: ReadonlyArray<ThreadHierarchyLike> | undefined,
  threadId: string,
): boolean {
  return getAllBotOwnedThreadIds(snapshot, threads).has(threadId);
}

/** Returns every scoped thread key owned by the Bots section (homes, workers, and descendants). */
export function getBotManagedThreadKeys(
  environmentId: EnvironmentId | null,
  snapshot: BotCollabSnapshot,
  threads?: ReadonlyArray<ThreadHierarchyLike>,
): ReadonlySet<string> {
  if (environmentId === null) return new Set();
  const keys = new Set<string>();
  for (const id of getAllBotOwnedThreadIds(snapshot, threads)) {
    keys.add(scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id))));
  }
  return keys;
}

export function getBotItems(
  snapshot: BotCollabSnapshot,
  botId: string,
): ReadonlyArray<BotItemRecord> {
  return (snapshot.items ?? []).filter((item) => item.botId === botId);
}

export function getBotPendingOutgoingPeerAsk(
  snapshot: BotCollabSnapshot,
  botId: string,
): { readonly request: BotPeerRequestRecord; readonly targetBot: BotRecord | null } | null {
  const bots = snapshot.bots ?? [];
  const pending = (snapshot.peerRequests ?? []).filter(
    (req) => req.fromBotId === botId && req.kind === "ask" && req.status === "pending",
  );
  if (pending.length === 0) return null;
  const latest = pending.reduce((acc, candidate) =>
    candidate.createdAt.localeCompare(acc.createdAt) > 0 ? candidate : acc,
  );
  const targetBot = bots.find((bot) => bot.deletedAt === null && bot.id === latest.toBotId) ?? null;
  return { request: latest, targetBot };
}

/** The Bot a child thread (worker or upkeep) belongs to, and what kind of thread it is. */
export function getBotChildThreadOwner(
  snapshot: BotCollabSnapshot,
  threadId: string,
): { readonly bot: BotRecord; readonly kind: "worker" | "upkeep" } | null {
  const bots = (snapshot.bots ?? []).filter((bot) => bot.deletedAt === null);
  const listed = (snapshot.ownedThreads ?? []).find((entry) => entry.threadId === threadId);
  if (listed) {
    const bot = bots.find((candidate) => candidate.id === listed.botId);
    if (bot) return { bot, kind: listed.kind };
  }
  const task = snapshot.tasks.find((candidate) => candidate.workerThreadId === threadId);
  if (task) {
    const run = snapshot.runs.find((candidate) => candidate.id === task.runId);
    const bot = run
      ? bots.find((candidate) => candidate.homeThreadId === run.coordinatorThreadId)
      : undefined;
    if (bot) return { bot, kind: "worker" };
  }
  return null;
}

/** Worker tasks of a Bot's runs that have a thread, oldest first. */
export function getBotWorkerTasks(
  snapshot: BotCollabSnapshot,
  bot: BotRecord,
): ReadonlyArray<BotTaskRecord> {
  const runIds = new Set(
    snapshot.runs
      .filter((run) => run.coordinatorThreadId === bot.homeThreadId)
      .map((run) => run.id),
  );
  return snapshot.tasks.filter((task) => runIds.has(task.runId) && task.workerThreadId !== null);
}

/** True while a finished worker is still inside its listed window. */
export function isFinishedWorkerListed(task: BotTaskRecord, nowMs: number): boolean {
  const settledMs = finishedWorkerSettledAtMs(task);
  return settledMs !== null && settledMs > 0 && nowMs - settledMs < FINISHED_WORKER_LISTED_MS;
}
