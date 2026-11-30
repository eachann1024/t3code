import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { BotCollabSnapshot, BotItemRecord, BotRecord, BotTaskRecord } from "./types";
import { parseBotWrapUpDetail } from "./botWrapUp";

/** A worker cancelled by the owner or the Bot is stored as a failure with this fixed note. */
export function isCancelledTask(task: BotTaskRecord): boolean {
  return task.status === "cancelled" || task.errorMessage === "Cancelled.";
}

/** Every Item whose conversation a wrap-up folded away; they have no card left to look at. */
export function getWrappedUpItemIds(
  snapshot: BotCollabSnapshot,
  botId: string,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const record of snapshot.timelineRecords ?? []) {
    if (record.botId !== botId || record.kind !== "wrap_up") continue;
    if (record.status !== "completed" && record.status !== "rebuilding") continue;
    for (const card of parseBotWrapUpDetail(record.detail).cards) ids.add(card.itemId);
  }
  return ids;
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
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (thread.isBotWorker === true) {
      keys.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    }
  }
  if (environmentId === null) return keys;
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
