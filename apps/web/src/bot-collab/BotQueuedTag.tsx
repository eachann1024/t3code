import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import type { BotTaskRecord } from "./types";

/** A queued worker task with a known reason; the tag says why it waits and on whom. */
export function isQueuedBotTask(task: BotTaskRecord): boolean {
  return task.status === "queued" && task.queue != null && task.queue.waitingOn.length > 0;
}

/** "Queued" mini tag; hovering lists the tasks it waits for. Renders nothing for other tasks. */
export function BotQueuedTag(props: { readonly task: BotTaskRecord }) {
  const gt = useGT();
  const queue = props.task.queue;
  if (props.task.status !== "queued" || !queue || queue.waitingOn.length === 0) return null;
  const names = queue.waitingOn.map((entry) => entry.title).join(", ");
  const label =
    queue.reason === "scope"
      ? gt("Waiting for {names}: it changes the same files", { names })
      : queue.reason === "limit"
        ? gt("Waiting for a free slot; running now: {names}", { names })
        : gt("Waiting for {names} to finish first", { names });
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span className="inline-flex h-4 shrink-0 cursor-default items-center rounded-full border border-border bg-muted px-1.5 text-3xs leading-none font-medium text-muted-foreground" />
      }
    >
      {gt("Queued", { $context: "tag: a worker task waiting for another task" })}
    </SharedTooltipTrigger>
  );
}
