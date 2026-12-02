import type { BotPublicStatus } from "@t3tools/shared/botItemStatus";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import type { BotDemand } from "./botDemands";
import { botPublicStatusLabel } from "./botStatusWords";
import { BotTakeoverBeacon } from "./BotTakeoverBeacon";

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
  const needsYou = demand.status === "needs_you";
  const accepted = demand.status === "accepted";
  const seen = accepted && demand.listedSeenAt !== null;
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        needsYou
          ? "relative overflow-hidden border border-warning/40 bg-warning/12 px-2.5 py-2 hover:bg-warning/18"
          : "py-1.5 hover:bg-accent/40",
        seen && "opacity-50",
        props.className,
      )}
    >
      {needsYou ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 w-1/2 animate-bot-takeover-sheen bg-gradient-to-r from-transparent via-warning/18 to-transparent motion-reduce:animate-none"
        />
      ) : null}
      {needsYou ? (
        <BotTakeoverBeacon tone="needs_you" size="md" className="relative z-10" />
      ) : (
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[demand.status])}
        />
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm",
          needsYou
            ? "relative z-10 font-semibold text-foreground"
            : cn("text-foreground/85", accepted && !seen ? "font-semibold" : "font-medium"),
        )}
      >
        {demand.title}
      </span>
      <span
        className={cn(
          "shrink-0",
          needsYou
            ? "relative z-10 rounded-full bg-warning px-2 py-0.5 text-3xs font-semibold text-warning-on-solid"
            : cn("text-2xs font-medium", WORD_CLASS[demand.status]),
        )}
      >
        {botPublicStatusLabel(gt, demand.status)}
      </span>
    </button>
  );
}
