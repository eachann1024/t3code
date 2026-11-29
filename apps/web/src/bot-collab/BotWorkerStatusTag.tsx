import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { botStatusWordLabel, botTaskStatusWord, type BotStatusWord } from "./botStatusWords";
import type { BotTaskRecord } from "./types";

const TAG_CLASS: Record<BotStatusWord, string> = {
  working: "border-info/30 bg-info/10 text-info-foreground",
  needs_you: "border-warning/40 bg-warning/15 text-warning-foreground",
  problem: "border-destructive/30 bg-destructive/10 text-destructive-foreground",
  done: "border-success/30 bg-success/10 text-success-foreground",
};

/** The colored status pill on a sidebar task row, in the four words the owner sees. */
export function BotWorkerStatusTag(props: { readonly task: BotTaskRecord }) {
  const gt = useGT();
  const word = botTaskStatusWord(props.task);
  return (
    <span
      className={cn(
        "inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-3xs leading-none font-medium",
        TAG_CLASS[word],
      )}
    >
      {word === "done" ? <CheckIcon aria-hidden="true" className="size-2.5" /> : null}
      {botStatusWordLabel(gt, word)}
    </span>
  );
}
