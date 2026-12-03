/**
 * The server wakes a Bot with plain-text records such as "[Bot Worker Done]". They are for the
 * Bot; the owner follows the same work on the demand cards.
 */
const NOTICE_HEADERS = new Set([
  "[Bot Worker Done]",
  "[Bot Worker Failed]",
  "[Bot Worker Escalation]",
  "[Bot Worker Question]",
  "[Bot Worker Gate]",
  "[Bot Watchdog Alert]",
  "[Bot Merge Conflict]",
  "[Bot Merge Returned]",
  "[Bot Post-Merge Check & Install]",
  "[Bot Post-Merge Still Running]",
  "[Bot Post-Merge Interrupted]",
  "[Bot Work Limit]",
  "[Bot Report Reminder]",
  "[Patrol Report]",
  "[Peer Bot Request Closed]",
  "[Bot Owner Follow-up]",
]);

const NOTICE_HEADER_PREFIXES = [
  "[Decision Gate ",
  "[Peer Bot Reply from ",
  "[Peer Bot Handover from ",
  "[Peer Bot Ask from ",
  "[Handover finished by ",
  "[Handover dropped by ",
  "[Wrap-up blocked ",
  "[Wrap-up · ",
  "[Context rebuilt · ",
  "[Event: ",
];

export function isBotNoticeText(text: string): boolean {
  const trimmed = text.trimStart();
  const closeIdx = trimmed.indexOf("]");
  if (!trimmed.startsWith("[") || closeIdx <= 1) return false;
  const header = trimmed.slice(0, closeIdx + 1);
  if (header.includes("\n")) return false;
  return (
    NOTICE_HEADERS.has(header) || NOTICE_HEADER_PREFIXES.some((prefix) => header.startsWith(prefix))
  );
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
