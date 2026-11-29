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

/** "Queued" mini tag. The row's hover card says why; renders nothing for other tasks. */
export function BotQueuedTag(props: { readonly task: BotTaskRecord }) {
  const gt = useGT();
  if (!isQueuedBotTask(props.task)) return null;
  return (
    <span className="inline-flex h-4 shrink-0 items-center rounded-full border border-border bg-muted px-1.5 text-3xs leading-none font-medium text-muted-foreground">
      {gt("Queued", { $context: "tag: a worker task waiting for another task" })}
    </span>
  );
}
