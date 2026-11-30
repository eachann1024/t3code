import type { BotPublicStatus } from "@t3tools/shared/botItemStatus";
import { useGT } from "gt-react";
import { CheckIcon, CircleIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { botPublicStatusLabel } from "./botStatusWords";

const BADGE_CLASS: Record<BotPublicStatus, string> = {
  in_progress: "border-info/30 bg-info/10 text-info-foreground",
  accepted: "border-success/30 bg-success/10 text-success-foreground",
  needs_you: "border-destructive/30 bg-destructive/10 text-destructive-foreground",
};

const DOT_CLASS: Record<BotPublicStatus, string> = {
  in_progress: "bg-info",
  accepted: "bg-success",
  needs_you: "bg-destructive",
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
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs leading-none font-semibold whitespace-nowrap",
        BADGE_CLASS[props.status],
        props.className,
      )}
    >
      {props.status === "accepted" ? (
        <CheckIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
      ) : props.status === "needs_you" ? (
        <span aria-hidden="true" className="font-bold">
          !
        </span>
      ) : (
        <CircleIcon aria-hidden="true" className="size-2.5" strokeWidth={3} />
      )}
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
        props.status === "needs_you" && "text-destructive-foreground",
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT_CLASS[props.status])} />
      {botPublicStatusLabel(gt, props.status)}
    </span>
  );
}
