import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type {
  BotCollabSnapshot,
  BotItemRecord,
  BotPeerRequestRecord,
  BotRecord,
  BotTaskRecord,
} from "./types";

function isWorkerActiveStatus(status: BotTaskRecord["status"]): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "waiting_reply" ||
    status === "waiting_gate" ||
    status === "stuck"
  );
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

/**
 * Selects the worker tasks to display directly beneath a Bot's row:
 * every currently active worker across its runs, plus up to 2 recent terminal
 * tasks from that Bot's latest run.
 */
export function getVisibleWorkerTasksForBot(
  bot: BotRecord,
  snapshot: BotCollabSnapshot,
): ReadonlyArray<BotTaskRecord> {
  const botRuns = snapshot.runs.filter((run) => run.coordinatorThreadId === bot.homeThreadId);
  if (botRuns.length === 0) return [];
  const botRunIds = new Set(botRuns.map((run) => run.id));
  const latestRunId = botRuns[0]!.id;
  // A queued task has no thread yet; it shows so its "Queued" tag can say what it waits for.
  const botTasks = snapshot.tasks.filter(
    (task) =>
      botRunIds.has(task.runId) &&
      (task.workerThreadId !== null || (task.status === "queued" && task.queue != null)),
  );
  const activeTasks = botTasks.filter((task) => isWorkerActiveStatus(task.status));
  const recentTerminalTasks = botTasks
    .filter(
      (task) =>
        task.runId === latestRunId && (task.status === "completed" || task.status === "failed"),
    )
    .slice(0, 2);
  return [...activeTasks, ...recentTerminalTasks];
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
