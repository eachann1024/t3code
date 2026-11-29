import { useGT } from "gt-react";

import type { BotTaskRecord } from "./types";

/** A queued worker task with a known reason; the tag says why it waits and on whom. */
export function isQueuedBotTask(task: BotTaskRecord): boolean {
  return task.status === "queued" && task.queue != null && task.queue.waitingOn.length > 0;
}

/** Why a queued task waits, and on whom; null for any other task. */
export function botQueuedReason(gt: ReturnType<typeof useGT>, task: BotTaskRecord): string | null {
  const queue = task.queue;
  if (task.status !== "queued" || !queue || queue.waitingOn.length === 0) return null;
  const names = queue.waitingOn.map((entry) => entry.title).join(", ");
  return queue.reason === "scope"
    ? gt("Waiting for {names}: it changes the same files", { names })
    : queue.reason === "limit"
      ? gt("Waiting for a free slot; running now: {names}", { names })
      : gt("Waiting for {names} to finish first", { names });
}
