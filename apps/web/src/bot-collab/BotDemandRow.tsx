import { cn } from "~/lib/utils";
import type { BotDemand } from "./botDemands";
import { BotStatusText } from "./BotStatusBadge";

/**
 * One demand as one list row: its title over its status. A finished one the owner has not seen
 * reads bold; once seen it fades until it leaves the list.
 */
export function BotDemandRow(props: {
  readonly demand: BotDemand;
  readonly onOpen: () => void;
  readonly className?: string | undefined;
}) {
  const { demand } = props;
  const accepted = demand.status === "accepted";
  const seen = accepted && demand.listedSeenAt !== null;
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className={cn(
        "flex w-full min-w-0 cursor-pointer flex-col items-start gap-0.5 rounded-lg py-1.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        seen && "opacity-50",
        props.className,
      )}
    >
      <span
        className={cn(
          "max-w-full truncate text-sm text-foreground/85",
          accepted && !seen ? "font-semibold" : "font-medium",
        )}
      >
        {demand.title}
      </span>
      <BotStatusText status={demand.status} />
    </button>
  );
}
