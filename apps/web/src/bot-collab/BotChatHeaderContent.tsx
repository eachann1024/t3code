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
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <BotAvatar
        color={bot.avatar.color}
        image={bot.avatar.image}
        size="header"
        lead={lead}
        status={bot.paused ? "paused" : isWorking ? "working" : "idle"}
      />
      {lead ? <span className="sr-only">{gt("Lead Bot")}</span> : null}
      <h1 className="truncate text-sm font-semibold text-foreground">{bot.name}</h1>
    </div>
  );
}
