/**
 * The server wakes a Bot with plain-text records such as "[Bot Worker Done]". They are for the
 * Bot; the owner follows the same work on the demand cards.
 */
const NOTICE_HEADERS = new Set([
  "[Bot Worker Done]",
  "[Bot Worker Failed]",
  "[Bot Worker Escalation]",
  "[Bot Watchdog Alert]",
  "[Bot Merge Conflict]",
  "[Bot Post-Merge Check & Install]",
]);

export function isBotNoticeText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("[Bot ")) return false;
  return NOTICE_HEADERS.has(trimmed.slice(0, trimmed.indexOf("]") + 1));
}

export interface BotWorkerAssignment {
  readonly taskId: string | null;
  readonly title: string;
  readonly coordinatorThreadId: string | null;
}

/**
 * The first message a worker gets: a header line carrying the title, then the instructions and spec.
 * Older builds headed it "[Orca Bot Worker Assignment]" and listed Task ID / Title / Coordinator ids.
 */
export function parseBotWorkerAssignment(text: string): BotWorkerAssignment | null {
  const trimmed = text.trimStart();
  if (
    !trimmed.startsWith("[Bot Worker Assignment]") &&
    !trimmed.startsWith("[Orca Bot Worker Assignment]")
  ) {
    return null;
  }
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(trimmed)?.[1]?.trim();
  const headerTitle = /^\[(?:Orca )?Bot Worker Assignment\][ \t]*(.*)$/m.exec(trimmed)?.[1]?.trim();
  return {
    taskId: field("Task ID") ?? null,
    title: field("Task Title") ?? headerTitle ?? "",
    coordinatorThreadId: field("Coordinator Thread ID") ?? null,
  };
}
