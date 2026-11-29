import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { isWorkerAwaitingMerge } from "./botSelectors";
import type { BotTaskRecord } from "./types";

export type SidebarWorkerTagKind =
  | "working"
  | "queued"
  | "waiting_reply"
  | "merging"
  | "stuck"
  | "conflict"
  | "done"
  | "cancelled";

/**
 * The one status a sidebar worker row shows. A worker that reported done stays
 * "merging" or "conflict" until its commits are in the target branch.
 */
function sidebarWorkerTagKind(task: BotTaskRecord): SidebarWorkerTagKind {
  if (task.mergeState === "conflict") return "conflict";
  if (isWorkerAwaitingMerge(task) || task.mergeState === "merging") return "merging";
  switch (task.status) {
    case "queued":
    case "waiting_gate":
      return "queued";
    case "waiting_reply":
      return "waiting_reply";
    case "stuck":
      return "stuck";
    case "completed":
      return "done";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "stuck";
    case "running":
      return "working";
  }
}

const TAG_CLASS: Record<SidebarWorkerTagKind, string> = {
  working: "border-info/30 bg-info/10 text-info-foreground",
  queued: "border-border bg-muted text-muted-foreground",
  waiting_reply: "border-warning/30 bg-warning/10 text-warning-foreground",
  merging:
    "border-violet-300/70 bg-violet-500/10 text-violet-700 dark:border-violet-700/70 dark:text-violet-300",
  stuck: "border-destructive/30 bg-destructive/10 text-destructive-foreground",
  conflict: "border-warning/30 bg-warning/10 text-warning-foreground",
  done: "border-success/30 bg-success/10 text-success-foreground",
  cancelled: "border-border bg-muted text-muted-foreground line-through",
};

/** The colored status pill on a sidebar worker row. */
export function BotWorkerStatusTag(props: { readonly task: BotTaskRecord }) {
  const gt = useGT();
  const kind = sidebarWorkerTagKind(props.task);
  const label = workerTagLabel(gt, kind);
  return (
    <span
      className={cn(
        "inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-3xs leading-none font-medium",
        TAG_CLASS[kind],
      )}
    >
      {kind === "done" ? <CheckIcon aria-hidden="true" className="size-2.5" /> : null}
      {label}
    </span>
  );
}

function workerTagLabel(gt: ReturnType<typeof useGT>, kind: SidebarWorkerTagKind): string {
  switch (kind) {
    case "working":
      return gt("Worker", { $context: "tag: a dispatched worker that has started" });
    case "queued":
      return gt("Queued", { $context: "tag: a worker task that has not started yet" });
    case "waiting_reply":
      return gt("Waiting for a reply", {
        $context: "tag: a worker paused until the Bot answers",
      });
    case "merging":
      return gt("Merging", { $context: "tag: a worker's commits are joining the branch" });
    case "stuck":
      return gt("Stuck", { $context: "tag: a worker that stopped making progress" });
    case "conflict":
      return gt("Conflict", { $context: "tag: a worker whose merge hit a conflict" });
    case "done":
      return gt("Done", { $context: "tag: a worker whose result is in the branch" });
    case "cancelled":
      return gt("Cancelled", { $context: "tag: a worker task that was cancelled" });
  }
}
