import { useGT } from "gt-react";

import { isWorkerAwaitingMerge, isWorkerMergeConflict } from "./botSelectors";
import type { BotItemRecord, BotTaskRecord } from "./types";

/** The four words the owner sees for anything a Bot is doing. */
export type BotStatusWord = "needs_you" | "working" | "done" | "problem";

/** The dot colour that goes with each word. */
export type BotStatusTone = "running" | "waiting" | "done" | "failed";

const BOT_STATUS_WORD_TONE: Record<BotStatusWord, BotStatusTone> = {
  needs_you: "waiting",
  working: "running",
  done: "done",
  problem: "failed",
};

export function botTaskStatusWord(task: BotTaskRecord): BotStatusWord {
  if (isWorkerMergeConflict(task)) return "problem";
  if (isWorkerAwaitingMerge(task)) return "working";
  switch (task.status) {
    case "waiting_reply":
      return "needs_you";
    case "stuck":
    case "failed":
      return "problem";
    case "completed":
    case "cancelled":
      return "done";
    case "queued":
    case "waiting_gate":
    case "running":
      return "working";
  }
}

export function botItemStatusWord(item: BotItemRecord): BotStatusWord | null {
  switch (item.state) {
    case "waiting":
    case "stale":
      return "needs_you";
    case "in_progress":
      return "working";
    case "done":
      return "done";
    case "dropped":
      return null;
  }
}

export function botStatusWordLabel(gt: ReturnType<typeof useGT>, word: BotStatusWord): string {
  switch (word) {
    case "needs_you":
      return gt("Needs you", { $context: "Bot status: needs the owner" });
    case "working":
      return gt("Working", { $context: "Bot status: busy right now" });
    case "done":
      return gt("Done", { $context: "Bot status: finished" });
    case "problem":
      return gt("Problem", { $context: "Bot status: failed or stuck" });
  }
}

/** A word with the colour of its dot. */
export function botStatusWordParts(
  gt: ReturnType<typeof useGT>,
  word: BotStatusWord,
): { readonly label: string; readonly tone: BotStatusTone } {
  return { label: botStatusWordLabel(gt, word), tone: BOT_STATUS_WORD_TONE[word] };
}

/** A word with a count, for group headings and tabs. */
export function botStatusWordCountLabel(
  gt: ReturnType<typeof useGT>,
  word: BotStatusWord,
  count: number,
): string {
  return `${botStatusWordLabel(gt, word)} · ${count}`;
}

/** What a Bot as a whole is doing: a status word, or a resting state. */
export type BotLiveState = "needs_you" | "working" | "idle" | "paused";

export function botLiveStateLabel(gt: ReturnType<typeof useGT>, state: BotLiveState): string {
  switch (state) {
    case "idle":
      return gt("Idle");
    case "paused":
      return gt("Paused");
    default:
      return botStatusWordLabel(gt, state);
  }
}
