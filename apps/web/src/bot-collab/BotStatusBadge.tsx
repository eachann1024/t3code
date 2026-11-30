import type { BotPublicStatus } from "@t3tools/shared/botItemStatus";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { botPublicStatusLabel } from "./botStatusWords";

const BADGE_CLASS: Record<BotPublicStatus, string> = {
  in_progress: "bg-info/14 text-info-foreground",
  accepted: "bg-success/14 text-success-foreground",
  needs_you: "bg-warning/16 text-warning-foreground",
};

const DOT_CLASS: Record<BotPublicStatus, string> = {
  in_progress: "bg-info",
  accepted: "bg-success",
  needs_you: "bg-warning",
};

/** The badge for a demand's status. */
export function BotStatusBadge(props: {
  readonly status: BotPublicStatus;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs leading-none font-medium whitespace-nowrap",
        BADGE_CLASS[props.status],
        props.className,
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT_CLASS[props.status])} />
      {botPublicStatusLabel(gt, props.status)}
    </span>
  );
}

/** A dot and the status word, for the lists. */
export function BotStatusText(props: { readonly status: BotPublicStatus }) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-2xs font-medium",
        props.status === "in_progress" && "text-info-foreground",
        props.status === "accepted" && "text-success-foreground",
        props.status === "needs_you" && "text-warning-foreground",
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT_CLASS[props.status])} />
      {botPublicStatusLabel(gt, props.status)}
    </span>
  );
}
