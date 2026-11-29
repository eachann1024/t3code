import { useGT } from "gt-react";

import { isWorkerAwaitingMerge, isWorkerMergeConflict } from "./botSelectors";
import type { BotItemRecord, BotTaskRecord } from "./types";

/** The four words the owner sees for anything a Bot is doing. */
export type BotStatusWord = "needs_you" | "working" | "done" | "problem";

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
