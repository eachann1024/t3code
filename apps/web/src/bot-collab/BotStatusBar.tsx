import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import type { BotDemand } from "./botDemands";
import { BotStatusText } from "./BotStatusBadge";
import { botPublicStatusLabel } from "./botStatusWords";
import type { BotAvatarColor } from "./types";

/**
 * One line over the chat: how many demands are in progress and how many need the owner. It is
 * empty when nothing is open; opened, it lists each demand and opens the one clicked.
 */
export function BotStatusBar(props: {
  readonly demands: ReadonlyArray<BotDemand>;
  readonly onOpenDemand: (demand: BotDemand) => void;
  readonly accentColor?: BotAvatarColor | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const openDemands = props.demands.filter((demand) => demand.status !== "accepted");
  if (openDemands.length === 0) return null;
  const needsYou = openDemands.filter((demand) => demand.status === "needs_you").length;
  const inProgress = openDemands.length - needsYou;
  const parts = [
    inProgress > 0 ? `${botPublicStatusLabel(gt, "in_progress")} ${inProgress}` : null,
    needsYou > 0 ? `${botPublicStatusLabel(gt, "needs_you")} ${needsYou}` : null,
  ].filter((part) => part !== null);

  return (
    <div className="flex shrink-0 justify-center px-3 pt-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="group/status flex h-7.5 max-w-full cursor-pointer items-center gap-2 rounded-full border border-border/60 bg-card/90 px-3.5 text-xs font-medium text-foreground shadow-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              needsYou > 0 ? "bg-warning" : "bg-info",
            )}
          />
          <span className="truncate">{parts.join(" · ")}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-200",
              open && "rotate-180",
            )}
          />
        </PopoverTrigger>
        <PopoverPopup align="center" padding="none" width="md" data-bot-accent={props.accentColor}>
          <ul className="m-0 flex list-none flex-col p-1">
            {openDemands.map((demand) => (
              <li key={demand.key}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    props.onOpenDemand(demand);
                  }}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-start text-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {demand.title}
                  </span>
                  <BotStatusText status={demand.status} />
                </button>
              </li>
            ))}
          </ul>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
