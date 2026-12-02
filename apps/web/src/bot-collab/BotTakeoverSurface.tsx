import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { useChatCanvas } from "../components/chat/ChatCanvasContext";
import { Button } from "../components/ui/button";
import { ScrollArea } from "../components/ui/scroll-area";
import { BotDecisionOptions, botDemandConclusion, openBotDemand } from "./BotDemandCard";
import type { BotDemand } from "./botDemands";
import type { BotRecord } from "./types";

const BOT_TAKEOVER_CARD_MIN_HEIGHT = 240;
const BOT_TAKEOVER_CARD_GAP = 10;

type ChatCanvasValue = ReturnType<typeof useChatCanvas>;

export type BotTakeoverDock =
  | {
      readonly mode: "rail";
      readonly railRect: {
        readonly right: number;
        readonly top: number;
        readonly width: number;
        readonly maxHeight: number;
      };
    }
  | {
      readonly mode: "composer";
      readonly railRect: null;
    };

function resolveBotTakeoverDock(canvas: ChatCanvasValue): BotTakeoverDock {
  if (
    canvas !== null &&
    canvas.detailsCardPlacement !== null &&
    canvas.detailsCardInlineOpen === true &&
    typeof canvas.detailsCardContentHeight === "number"
  ) {
    const availableBelow =
      canvas.detailsCardPlacement.height - canvas.detailsCardContentHeight - BOT_TAKEOVER_CARD_GAP;
    if (availableBelow >= BOT_TAKEOVER_CARD_MIN_HEIGHT) {
      return {
        mode: "rail",
        railRect: {
          right: canvas.detailsCardPlacement.right,
          top:
            canvas.detailsCardPlacement.y + canvas.detailsCardContentHeight + BOT_TAKEOVER_CARD_GAP,
          width: canvas.detailsCardPlacement.width,
          maxHeight: availableBelow,
        },
      };
    }
  }
  return { mode: "composer", railRect: null };
}

function TakeoverPulseDot() {
  return (
    <span
      aria-hidden="true"
      className="relative flex size-2.5 shrink-0 items-center justify-center"
    >
      <span className="animate-bot-takeover-ping absolute inline-flex size-full rounded-full bg-warning motion-reduce:animate-none" />
      <span className="relative inline-flex size-2 rounded-full bg-warning" />
    </span>
  );
}

export function BotTakeoverRailCard(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly demands: ReadonlyArray<BotDemand>;
  readonly homeThreadKey: string;
}): JSX.Element | null {
  const gt = useGT();
  const canvas = useChatCanvas();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const needsYouDemands = props.demands.filter((demand) => demand.status === "needs_you");
  if (needsYouDemands.length === 0) return null;

  const dock = resolveBotTakeoverDock(canvas);
  if (dock.mode !== "rail") return null;

  const selectedIndex =
    selectedKey !== null ? needsYouDemands.findIndex((demand) => demand.key === selectedKey) : -1;
  const activeIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const activeDemand = needsYouDemands[activeIndex];
  if (!activeDemand) return null;

  const total = needsYouDemands.length;
  const doneSteps = activeDemand.steps.filter((step) => step.state === "done").length;
  const openDetails = () => openBotDemand(props.environmentId, props.homeThreadKey, activeDemand);

  return (
    <aside
      aria-label={gt("Needs your decision")}
      data-bot-takeover-card="rail"
      className="dropdown-glass animate-bot-takeover-glow absolute z-20 flex flex-col overflow-hidden rounded-2xl border border-warning/45 motion-reduce:animate-none"
      style={{
        right: dock.railRect.right,
        top: dock.railRect.top,
        width: dock.railRect.width,
        maxHeight: dock.railRect.maxHeight,
      }}
    >
      <div className="shrink-0 border-b border-warning/20 bg-warning/10 px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <TakeoverPulseDot />
          <span className="min-w-0 flex-1 truncate text-xs font-semibold text-warning-foreground">
            {gt("Needs your decision")}
          </span>
          {activeDemand.item ? (
            <span className="shrink-0 rounded bg-warning/15 px-1 py-0.5 font-mono text-2xs text-warning-foreground tabular-nums">
              #{activeDemand.item.number}
            </span>
          ) : null}
          {total > 1 ? (
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                aria-label={gt("Previous item")}
                onClick={() => {
                  const prev = needsYouDemands[(activeIndex - 1 + total) % total];
                  if (prev) setSelectedKey(prev.key);
                }}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-warning-foreground/80 outline-none transition-colors hover:bg-warning/20 hover:text-warning-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronLeftIcon aria-hidden="true" className="size-3.5" />
              </button>
              <span className="px-0.5 font-mono text-2xs text-warning-foreground/90 tabular-nums">
                {activeIndex + 1} / {total}
              </span>
              <button
                type="button"
                aria-label={gt("Next item")}
                onClick={() => {
                  const next = needsYouDemands[(activeIndex + 1) % total];
                  if (next) setSelectedKey(next.key);
                }}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-warning-foreground/80 outline-none transition-colors hover:bg-warning/20 hover:text-warning-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronRightIcon aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          ) : null}
          <button
            type="button"
            aria-label={gt("Open item details")}
            onClick={openDetails}
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-warning-foreground/80 outline-none transition-colors hover:bg-warning/20 hover:text-warning-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </button>
        </div>
        <h3 className="mt-1.5 line-clamp-2 text-sm leading-snug font-semibold text-foreground">
          {activeDemand.title}
        </h3>
      </div>

      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-3.5">
          <div>
            <p className="mb-1 text-2xs font-medium text-warning-foreground">
              {gt("Why this needs you")}
            </p>
            <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/85">
              {activeDemand.conclusion ?? botDemandConclusion(gt, activeDemand)}
            </p>
          </div>

          {activeDemand.steps.length > 0 ? (
            <p className="text-2xs text-muted-foreground tabular-nums">
              {gt("{done} / {total} steps done", {
                done: doneSteps,
                total: activeDemand.steps.length,
              })}
            </p>
          ) : null}

          <div>
            <p className="text-2xs font-medium text-muted-foreground">{gt("Choose an option")}</p>
            {activeDemand.decision ? (
              <BotDecisionOptions
                environmentId={props.environmentId}
                decision={activeDemand.decision}
                coordinatorThreadId={props.bot.homeThreadId}
                layout="compact"
              />
            ) : (
              <div className="mt-2">
                <Button size="sm" variant="outline" onClick={openDetails}>
                  {gt("Open item details")}
                </Button>
              </div>
            )}
          </div>
        </div>
      </ScrollArea>
    </aside>
  );
}

export function BotComposerTakeoverNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly demands: ReadonlyArray<BotDemand>;
  readonly homeThreadKey: string;
}): JSX.Element | null {
  const gt = useGT();
  const canvas = useChatCanvas();

  const needsYouDemands = props.demands.filter((demand) => demand.status === "needs_you");
  if (needsYouDemands.length === 0) return null;

  const dock = resolveBotTakeoverDock(canvas);
  if (dock.mode !== "composer") return null;

  const primary = needsYouDemands[0];
  if (!primary) return null;
  const extraCount = needsYouDemands.length - 1;

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => openBotDemand(props.environmentId, props.homeThreadKey, primary)}
        className="group/takeover-notice relative flex w-full cursor-pointer items-center justify-between gap-3 overflow-hidden rounded-xl border border-warning/45 bg-warning/12 px-3.5 py-2.5 text-left outline-none transition-colors hover:border-warning/65 hover:bg-warning/16 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          aria-hidden="true"
          className="animate-bot-takeover-sheen pointer-events-none absolute inset-y-0 -left-1/3 w-1/3 bg-gradient-to-r from-transparent via-warning/20 to-transparent motion-reduce:animate-none"
        />
        <span className="relative flex min-w-0 flex-1 items-center gap-2.5">
          <TakeoverPulseDot />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="shrink-0 rounded-full bg-warning/20 px-2 py-0.5 text-2xs font-semibold text-warning-foreground">
                {gt("Needs your decision")}
              </span>
              <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                {primary.title}
              </span>
            </span>
            <span className="mt-0.5 block truncate text-xs text-foreground/80">
              {primary.conclusion ?? botDemandConclusion(gt, primary)}
            </span>
          </span>
        </span>
        <span className="relative flex shrink-0 items-center gap-1.5">
          {extraCount > 0 ? (
            <span className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-2xs font-medium text-warning-foreground tabular-nums">
              +{extraCount}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-0.5 rounded-lg bg-warning px-2.5 py-1 text-xs font-semibold text-warning-foreground transition-opacity group-hover/takeover-notice:opacity-90">
            {gt("Review")}
            <ChevronRightIcon aria-hidden="true" className="size-3.5" />
          </span>
        </span>
      </button>
    </div>
  );
}
