import type { BotTimelineRecord } from "./types";

/**
 * The server wakes a Bot with plain-text records such as "[Bot Worker Done]". For the owner each
 * one reads as a single line, so the lines are recognised here and nothing else is touched.
 */
export type BotNotice =
  | {
      /** A note the server filed in the conversation instead of waking the Bot. */
      readonly kind: "recorded";
      readonly title: string;
      readonly failed: boolean;
      readonly installed: boolean;
      readonly taskId: string | null;
    }
  | { readonly kind: "done"; readonly taskId: string | null; readonly title: string }
  | { readonly kind: "problem"; readonly taskId: string | null; readonly title: string }
  | { readonly kind: "conflict"; readonly taskId: string | null; readonly title: string }
  | {
      readonly kind: "installed";
      readonly checksFailed: boolean;
      readonly installFailed: boolean;
    };

const TASK_LINE = /(bottask_[A-Za-z0-9]+) \(([^)\n]*)\)/;

export function parseBotNotice(text: string): BotNotice | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("[Bot ")) return null;
  const header = trimmed.slice(0, trimmed.indexOf("]") + 1);
  const task = TASK_LINE.exec(trimmed);
  const taskId = task?.[1] ?? null;
  const title = task?.[2]?.trim() ?? "";
  switch (header) {
    case "[Bot Worker Done]":
      return /^Status: failed/m.test(trimmed)
        ? { kind: "problem", taskId, title }
        : { kind: "done", taskId, title };
    case "[Bot Worker Failed]":
    case "[Bot Worker Escalation]":
    case "[Bot Watchdog Alert]":
      return { kind: "problem", taskId, title };
    case "[Bot Merge Conflict]":
      return { kind: "conflict", taskId, title };
    case "[Bot Post-Merge Check & Install]": {
      const install = /^Desktop Install: (.*)$/m.exec(trimmed)?.[1] ?? "";
      return {
        kind: "installed",
        checksFailed: /^Checks: .*\bfailed\b/m.test(trimmed),
        installFailed: /\bfailed\b/i.test(install),
      };
    }
    default:
      return null;
  }
}

export function isBotInstallNoticeText(text: string): boolean {
  return text.trimStart().startsWith("[Bot Post-Merge Check & Install]");
}

const INSTALLED_TITLE = /已装好|\binstalled\b/i;

export function isInstalledNoticeRecord(record: BotTimelineRecord): boolean {
  return (
    record.kind === "notice" && record.status !== "failed" && INSTALLED_TITLE.test(record.title)
  );
}

export function recordNotice(record: BotTimelineRecord): BotNotice {
  return {
    kind: "recorded",
    title: record.title,
    failed: record.status === "failed",
    installed: isInstalledNoticeRecord(record),
    taskId: record.relatedTaskId,
  };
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
