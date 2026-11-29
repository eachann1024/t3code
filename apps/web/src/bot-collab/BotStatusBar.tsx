import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import type { BotAttention } from "./botAttention";
import { botStatusWordLabel } from "./botStatusWords";
import type { BotTaskRecord } from "./types";

interface StatusEntry {
  readonly key: string;
  readonly title: string;
  readonly label: string;
  readonly tone: "waiting" | "working" | "problem";
  readonly threadId: string | null;
}

/**
 * One line over the chat: how many helpers are on it and how many things wait for the owner.
 * It is empty when nothing is going on; opened, it lists each job and opens the one clicked.
 */
export function BotStatusBar(props: {
  readonly attention: BotAttention;
  readonly onOpenWorker?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { waiting, working } = props.attention;
  if (waiting.length === 0 && working.length === 0) return null;

  const entries: ReadonlyArray<StatusEntry> = [
    ...waiting.map((item): StatusEntry => {
      const task: BotTaskRecord | null = item.task;
      const problem = item.kind === "failed" || item.kind === "conflict";
      return {
        key: item.id,
        title: task?.title ?? (item.kind === "gate" ? item.gate.title : ""),
        label: botStatusWordLabel(gt, problem ? "problem" : "needs_you"),
        tone: problem ? "problem" : "waiting",
        threadId: task?.workerThreadId ?? null,
      };
    }),
    ...working.map((task): StatusEntry => ({
      key: task.id,
      title: task.title,
      label: botStatusWordLabel(gt, "working"),
      tone: "working",
      threadId: task.workerThreadId,
    })),
  ];
  const parts = [
    working.length > 0 ? `${botStatusWordLabel(gt, "working")} ${working.length}` : null,
    waiting.length > 0 ? `${botStatusWordLabel(gt, "needs_you")} ${waiting.length}` : null,
  ].filter((part) => part !== null);

  return (
    <div className="flex shrink-0 justify-center px-3 pt-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-muted/60 px-3 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              waiting.length > 0 ? "bg-warning" : "bg-info",
            )}
          />
          <span className="truncate">{parts.join(" · ")}</span>
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
        </PopoverTrigger>
        <PopoverPopup align="center" padding="none" width="md">
          <ul className="m-0 flex list-none flex-col p-1">
            {entries.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  disabled={entry.threadId === null || props.onOpenWorker === undefined}
                  onClick={() => {
                    if (entry.threadId === null) return;
                    setOpen(false);
                    props.onOpenWorker?.(entry.threadId);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-start text-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground">{entry.title}</span>
                  <span
                    className={cn(
                      "shrink-0",
                      entry.tone === "problem" && "text-destructive-foreground",
                      entry.tone === "waiting" && "text-warning-foreground",
                      entry.tone === "working" && "text-muted-foreground",
                    )}
                  >
                    {entry.label}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
