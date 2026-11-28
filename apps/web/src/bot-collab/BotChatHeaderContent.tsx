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
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <BotAvatar
        color={bot.avatar.color}
        image={bot.avatar.image}
        size="header"
        status={bot.paused ? "paused" : isWorking ? "working" : "idle"}
      />
      <h1 className="truncate text-sm font-semibold text-foreground">{bot.name}</h1>
    </div>
  );
}
