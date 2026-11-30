import type { BotPublicStatus } from "@t3tools/shared/botItemStatus";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import type { BotDemand } from "./botDemands";
import { botPublicStatusLabel } from "./botStatusWords";

const DOT_CLASS: Record<BotPublicStatus, string> = {
  needs_you: "bg-warning",
  in_progress: "bg-info",
  accepted: "bg-success",
};

const WORD_CLASS: Record<BotPublicStatus, string> = {
  needs_you: "text-warning-foreground",
  in_progress: "text-info-foreground",
  accepted: "text-success-foreground",
};

/**
 * One demand as one list row: a status dot, its title and the status word. A finished one the
 * owner has not seen reads bold; once seen it fades until it leaves the list.
 */
export function BotDemandRow(props: {
  readonly demand: BotDemand;
  readonly onOpen: () => void;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const { demand } = props;
  const accepted = demand.status === "accepted";
  const seen = accepted && demand.listedSeenAt !== null;
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg py-1.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        seen && "opacity-50",
        props.className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[demand.status])}
      />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm text-foreground/85",
          accepted && !seen ? "font-semibold" : "font-medium",
        )}
      >
        {demand.title}
      </span>
      <span className={cn("shrink-0 text-2xs font-medium", WORD_CLASS[demand.status])}>
        {botPublicStatusLabel(gt, demand.status)}
      </span>
    </button>
  );
}
