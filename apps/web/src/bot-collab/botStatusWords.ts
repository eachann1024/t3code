import type { BotPublicStatus } from "@t3tools/shared/botItemStatus";
import type { useGT } from "gt-react";

type Gt = ReturnType<typeof useGT>;

/** The three words the owner sees for any demand, whatever the Bot is doing inside. */
export function botPublicStatusLabel(gt: Gt, status: BotPublicStatus): string {
  switch (status) {
    case "in_progress":
      return gt("In progress", { $context: "Bot demand status: being worked on" });
    case "accepted":
      return gt("Accepted", { $context: "Bot demand status: finished and approved" });
    case "needs_you":
      return gt("Needs your decision", { $context: "Bot demand status: waits for the owner" });
  }
}

/** What a Bot as a whole is doing: a demand status, or a resting state. */
export type BotLiveState = "needs_you" | "patrolling" | "working" | "idle" | "paused";

export function botLiveStateLabel(gt: Gt, state: BotLiveState): string {
  switch (state) {
    case "idle":
      return gt("Idle");
    case "paused":
      return gt("Paused");
    case "patrolling":
      return gt("Patrolling", { $context: "Bot live status: currently running a patrol" });
    case "needs_you":
      return botPublicStatusLabel(gt, "needs_you");
    case "working":
      return botPublicStatusLabel(gt, "in_progress");
  }
}
