import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { BotCollabSnapshot, BotItemRecord, BotRecord, BotTaskRecord } from "./types";

/** A worker cancelled by the owner or the Bot is stored as a failure with this fixed note. */
export function isCancelledTask(task: BotTaskRecord): boolean {
  return task.status === "cancelled" || task.errorMessage === "Cancelled.";
}

export interface ThreadHierarchyLike {
  readonly id: string;
  readonly environmentId?: EnvironmentId | undefined;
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

export interface BotThreadOwnership {
  readonly bots?: BotCollabSnapshot["bots"];
  readonly ownedThreads?: BotCollabSnapshot["ownedThreads"];
  readonly runs: BotCollabSnapshot["runs"];
  readonly tasks: BotCollabSnapshot["tasks"];
}

/** A Bot owns its home conversation, listed workers and upkeep, and nested subagents. */
export function getBotOwnedThreadIds(
  snapshot: BotThreadOwnership,
  environmentId: EnvironmentId,
  threads?: ReadonlyArray<ThreadHierarchyLike>,
): ReadonlySet<string> {
  const owned = new Set<string>();
  const liveBotIds = new Set<string>();
  for (const bot of snapshot.bots ?? []) {
    if (bot.deletedAt !== null) continue;
    owned.add(bot.homeThreadId);
    liveBotIds.add(bot.id);
  }
  if (owned.size > 0) {
    const botRunIds = new Set(
      snapshot.runs.filter((run) => owned.has(run.coordinatorThreadId)).map((run) => run.id),
    );
    for (const task of snapshot.tasks) {
      if (botRunIds.has(task.runId) && task.workerThreadId !== null) owned.add(task.workerThreadId);
    }
  }
  for (const entry of snapshot.ownedThreads ?? []) {
    if (liveBotIds.has(entry.botId)) owned.add(entry.threadId);
  }
  if (threads && owned.size > 0) {
    const childrenByParent = new Map<string, string[]>();
    for (const thread of threads) {
      if (thread.environmentId !== undefined && thread.environmentId !== environmentId) continue;
      if (thread.lineage?.relationshipToParent !== "subagent") continue;
      const parentId = thread.parentThreadId ?? thread.lineage.parentThreadId ?? null;
      if (parentId === null) continue;
      const children = childrenByParent.get(parentId);
      if (children) children.push(thread.id);
      else childrenByParent.set(parentId, [thread.id]);
    }
    for (const id of owned) {
      for (const childId of childrenByParent.get(id) ?? []) owned.add(childId);
    }
  }
  return owned;
}

export function isBotOwnedThreadId(
  snapshot: BotThreadOwnership,
  environmentId: EnvironmentId | null,
  threads: ReadonlyArray<ThreadHierarchyLike> | undefined,
  threadId: string,
): boolean {
  return (
    environmentId !== null && getBotOwnedThreadIds(snapshot, environmentId, threads).has(threadId)
  );
}

/** Returns every scoped thread key owned by the Bots section (homes, workers, and descendants). */
export function getBotManagedThreadKeys(
  environmentId: EnvironmentId | null,
  snapshot: BotThreadOwnership,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (thread.isBotWorker === true) {
      keys.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    }
  }
  if (environmentId === null) return keys;
  for (const id of getBotOwnedThreadIds(snapshot, environmentId, threads)) {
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
