import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useState } from "react";
import { shallow } from "zustand/shallow";

import type { BotDemandAnchor } from "../components/chat/MessagesTimeline.logic";
import { useNowAfter } from "../hooks/useDeadline";
import { useBotCollabSelector } from "./botCollabClient";
import {
  botDemandSource,
  selectBotDemands,
  type BotDemand,
  type BotDemands,
  type BotDemandSource,
} from "./botDemands";
import type { BotRecord } from "./types";

const NO_DEMANDS: BotDemands = { all: [], listed: [], nextDueAtMs: null };

function sameDemandSource(previous: BotDemandSource | null, next: BotDemandSource | null): boolean {
  if (previous === next) return true;
  return (
    previous !== null &&
    next !== null &&
    shallow(previous.items, next.items) &&
    shallow(previous.tasks, next.tasks) &&
    shallow(previous.ownedTasks, next.ownedTasks) &&
    shallow(previous.questions, next.questions)
  );
}

/** The Bot's demands, looked at again when a grace period or an accepted list window runs out. */
export function useBotDemands(environmentId: EnvironmentId, bot: BotRecord | null): BotDemands {
  const source = useBotCollabSelector(
    bot === null ? null : environmentId,
    ({ snapshot }) => (bot === null ? null : botDemandSource(snapshot, bot)),
    sameDemandSource,
  );
  const messages = useMessages();
  const [dueAtMs, setDueAtMs] = useState<number | null>(null);
  const nowMs = useNowAfter(dueAtMs);
  const demands = source ? selectBotDemands(source, nowMs, messages) : NO_DEMANDS;
  if (dueAtMs !== demands.nextDueAtMs) setDueAtMs(demands.nextDueAtMs);
  return demands;
}

const NO_ANCHORS: ReadonlyArray<BotDemandAnchor> = [];

/** Where the demand cards sit, kept as one array until a card moves, so the rows stay put. */
export function useStableBotDemandAnchors(
  demands: ReadonlyArray<BotDemand> | undefined,
): ReadonlyArray<BotDemandAnchor> {
  // An open demand's sortAt moves on every update; only the accepted time affects the rows.
  const acceptedAt = (demand: BotDemand) =>
    demand.status === "accepted" ? demand.sortAt : undefined;
  const signature = (demands ?? [])
    .map((demand) => `${demand.key}@${demand.anchorAt}@${acceptedAt(demand) ?? ""}`)
    .toSorted()
    .join("\n");
  const [state, setState] = useState({ signature: "", anchors: NO_ANCHORS });
  if (state.signature === signature) return state.anchors;
  const anchors = (demands ?? []).map((demand) => ({
    key: demand.key,
    anchorAt: demand.anchorAt,
    acceptedAt: acceptedAt(demand),
  }));
  setState({ signature, anchors });
  return anchors;
}
