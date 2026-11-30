import type { BotRecord } from "./types";

/** Missing or 0 keeps the historical created-at order. Later rows break ties by id. */
export function compareBotSidebarOrder(a: BotRecord, b: BotRecord): number {
  const order = (a.sidebarOrder ?? 0) - (b.sidebarOrder ?? 0);
  if (order !== 0) return order;
  const created = a.createdAt.localeCompare(b.createdAt);
  if (created !== 0) return created;
  return a.id.localeCompare(b.id);
}

export function orderBots(
  bots: ReadonlyArray<BotRecord>,
  pendingIds: ReadonlyArray<string> | null,
): BotRecord[] {
  const sorted = bots.filter((bot) => bot.deletedAt === null).toSorted(compareBotSidebarOrder);
  if (pendingIds === null) return sorted;
  const byId = new Map(sorted.map((bot) => [bot.id, bot]));
  const seen = new Set<string>();
  const ordered: BotRecord[] = [];
  for (const id of pendingIds) {
    const bot = byId.get(id);
    if (!bot || seen.has(id)) continue;
    seen.add(id);
    ordered.push(bot);
  }
  for (const bot of sorted) {
    if (!seen.has(bot.id)) ordered.push(bot);
  }
  return ordered;
}
