import { useGT } from "gt-react";

import { BotAvatar } from "./BotAvatar";
import type { BotRecord } from "./types";

// Status, patrol, items and settings live in the thread details card.
export function BotChatHeaderContent({
  bot,
  isWorking,
}: {
  readonly bot: BotRecord;
  readonly isWorking: boolean;
}) {
  const gt = useGT();
  const lead = bot.role === "lead";
  const description = bot.description.trim();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <BotAvatar
        color={bot.avatar.color}
        image={bot.avatar.image}
        size="header"
        lead={lead}
        status={bot.paused ? "paused" : isWorking ? "working" : "idle"}
      />
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="truncate text-sm font-semibold text-foreground">{bot.name}</h1>
        {lead ? (
          <span className="shrink-0 rounded-full bg-primary/14 px-1.5 py-0.5 text-3xs font-semibold text-primary">
            {gt("Lead", { $context: "short badge for Lead Bot" })}
          </span>
        ) : null}
        {description ? (
          <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline">
            {description}
          </span>
        ) : null}
      </div>
    </div>
  );
}
