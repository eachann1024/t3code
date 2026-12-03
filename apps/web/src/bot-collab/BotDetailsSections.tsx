import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  CopyIcon,
  HistoryIcon,
  PlayIcon,
  SearchIcon,
  Settings2Icon,
} from "lucide-react";
import { useState } from "react";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS } from "../components/chat/threadDetailsPanelStyles";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { patrolBotNow, useBotCollabState } from "./botCollabClient";
import { BotDemandRow } from "./BotDemandRow";
import { openBotDemand } from "./BotDemandCard";
import type { BotDemand } from "./botDemands";
import { getBotItems } from "./botSelectors";
import { botLiveStateLabel, botPublicStatusLabel } from "./botStatusWords";
import { BotTakeoverBeacon } from "./BotTakeoverBeacon";
import type { BotAvatarColor, BotItemRecord, BotRecord } from "./types";

const OPEN_PREVIEW_LIMIT = 8;

function originLabel(gt: ReturnType<typeof useGT>, item: BotItemRecord): string {
  switch (item.origin) {
    case "owner":
      return gt("You asked");
    case "patrol":
      return gt("Found on patrol");
    case "handover":
      return item.originDetail
        ? gt("Handed over by {name}", { name: item.originDetail })
        : gt("Handed over");
  }
}

function useTimeFormatting(environmentId: EnvironmentId) {
  const messages = useMessages();
  const nowMs = Date.parse(useNowMinute());
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  return {
    nowMs,
    past: (iso: string) =>
      formatDayAwareTimestamp(iso, timestampFormat, nowMs, undefined, messages),
  };
}

const STATE_WORD_CLASS = {
  needs_you: "text-warning-foreground",
  patrolling: "text-info-foreground",
  working: "text-info-foreground",
  idle: "text-muted-foreground",
  paused: "text-muted-foreground",
} as const;

/** The Bot's live state, with its patrol and settings actions. */
export function BotStatusSection({
  environmentId,
  bot,
  demands,
  isWorking,
  onOpenSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly demands: ReadonlyArray<BotDemand>;
  readonly isWorking: boolean;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const time = useTimeFormatting(environmentId);
  const { snapshot } = useBotCollabState(environmentId);
  const [patrolling, setPatrolling] = useState(false);
  const isPatrolling =
    !bot.paused &&
    (patrolling ||
      (snapshot.timelineRecords?.some(
        (record) =>
          record.botId === bot.id &&
          record.kind === "patrol_divider" &&
          record.status === "running",
      ) ??
        false));
  const state = bot.paused
    ? "paused"
    : demands.some((demand) => demand.status === "needs_you")
      ? "needs_you"
      : isPatrolling
        ? "patrolling"
        : isWorking || demands.some((demand) => demand.status === "in_progress")
          ? "working"
          : "idle";
  const stateLabel = botLiveStateLabel(gt, state);

  const lastPatrol = bot.patrol.lastPatrolAt ? time.past(bot.patrol.lastPatrolAt) : null;
  const lastPatrolLine = lastPatrol ? gt("Last patrol {last}", { last: lastPatrol }) : null;

  const handlePatrolNow = async () => {
    if (isPatrolling || bot.paused) return;
    setPatrolling(true);
    try {
      await patrolBotNow(environmentId, bot.id);
      setPatrolling(false);
      toastManager.add({ type: "success", title: gt("Patrol started") });
    } catch (error) {
      setPatrolling(false);
      toastManager.add({
        type: "error",
        title: gt("Patrol did not start"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <ThreadDetailsSection
      headingId="bot-details-status-heading"
      title={gt("Status")}
      separated={false}
      actions={
        <>
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Patrol now")}
                disabled={isPatrolling || bot.paused}
                onClick={() => void handlePatrolNow()}
              >
                <PlayIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={
              <>
                <T>Patrol now</T>
                {lastPatrolLine ? <div>{lastPatrolLine}</div> : null}
              </>
            }
          />
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Bot settings")}
                onClick={onOpenSettings}
              >
                <Settings2Icon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={<T>Bot settings</T>}
          />
        </>
      }
    >
      <div
        className={cn(
          "flex min-w-0 items-center py-1.5 tabular-nums",
          THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
        )}
      >
        <BotTakeoverBeacon
          tone={
            state === "needs_you"
              ? "needs_you"
              : state === "working" || state === "patrolling"
                ? "working"
                : "idle"
          }
          size="sm"
        />
        <span
          className={cn("min-w-0 flex-1 truncate text-sm font-medium", STATE_WORD_CLASS[state])}
        >
          {stateLabel}
        </span>
      </div>
    </ThreadDetailsSection>
  );
}

/** What the Bot is tracking: one row per demand, in the three words the owner sees. */
export function BotItemsSection({
  environmentId,
  bot,
  demands,
  homeThreadKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly demands: ReadonlyArray<BotDemand>;
  readonly homeThreadKey: string;
}) {
  const gt = useGT();
  const [allClosedOpen, setAllClosedOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const { snapshot } = useBotCollabState(environmentId);
  const closed = getBotItems(snapshot, bot.id).filter(
    (item) => item.state === "done" || item.state === "dropped",
  );
  const openCount = demands.filter((demand) => demand.status !== "accepted").length;
  const shown = showAll ? demands : demands.slice(0, OPEN_PREVIEW_LIMIT);
  const hidden = demands.length - shown.length;

  return (
    <>
      <ThreadDetailsSection
        headingId="bot-details-items-heading"
        title={openCount > 0 ? gt("Items · {count}", { count: openCount }) : gt("Items")}
        separated={false}
        actions={
          closed.length > 0 ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Completed and dropped items")}
                  onClick={() => setAllClosedOpen(true)}
                >
                  <HistoryIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
              label={<T>Completed and dropped items</T>}
            />
          ) : null
        }
      >
        <div>
          {demands.length === 0 ? (
            <p
              className={cn(
                "py-1.5 text-2xs leading-relaxed text-muted-foreground",
                THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
              )}
            >
              {gt("No items yet.")}
            </p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {shown.map((demand) => (
                <li key={demand.key}>
                  <BotDemandRow
                    demand={demand}
                    onOpen={() => openBotDemand(environmentId, homeThreadKey, demand)}
                    className={THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}
                  />
                </li>
              ))}
              {hidden > 0 ? (
                <li>
                  <button
                    type="button"
                    onClick={() => setShowAll(true)}
                    className={cn(
                      "flex min-h-8 w-full cursor-pointer items-center rounded-xl py-1 text-left text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
                    )}
                  >
                    {gt("More {count}", { count: hidden })}
                  </button>
                </li>
              ) : null}
            </ul>
          )}
        </div>
      </ThreadDetailsSection>

      <ClosedItemsDialog
        open={allClosedOpen}
        onOpenChange={setAllClosedOpen}
        environmentId={environmentId}
        botName={bot.name}
        accentColor={bot.avatar.color}
        items={closed}
      />
    </>
  );
}

/** The Bot's finished and dropped items, opened from the chat's history fold. */
export function BotClosedItemsDialog({
  open,
  onOpenChange,
  environmentId,
  bot,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}) {
  const { snapshot } = useBotCollabState(environmentId);
  const closed = getBotItems(snapshot, bot.id).filter(
    (item) => item.state === "done" || item.state === "dropped",
  );
  return (
    <ClosedItemsDialog
      open={open}
      onOpenChange={onOpenChange}
      environmentId={environmentId}
      botName={bot.name}
      accentColor={bot.avatar.color}
      items={closed}
    />
  );
}

type ClosedFilter = "all" | "done" | "dropped";

const closedAtMs = (item: BotItemRecord) => {
  const ms = Date.parse(item.closedAt ?? item.updatedAt);
  return Number.isFinite(ms) ? ms : 0;
};

function ClosedItemsDialog({
  open,
  onOpenChange,
  environmentId,
  botName,
  accentColor,
  items,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly accentColor: BotAvatarColor;
  readonly items: ReadonlyArray<BotItemRecord>;
}) {
  const gt = useGT();
  const time = useTimeFormatting(environmentId);
  const [filter, setFilter] = useState<ClosedFilter>("all");
  const [query, setQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    onCopy: (id) => setCopiedId(id),
  });

  const doneCount = items.filter((item) => item.state === "done").length;
  const droppedCount = items.length - doneCount;
  const needle = query.trim().toLowerCase();
  const visible = items
    .filter((item) => filter === "all" || item.state === filter)
    .filter(
      (item) =>
        needle.length === 0 ||
        `#${item.number} ${item.title} ${item.closeNote ?? ""}`.toLowerCase().includes(needle),
    )
    .toSorted((a, b) => closedAtMs(b) - closedAtMs(a));

  const summary =
    droppedCount > 0
      ? gt("{name} · {done} done, {dropped} dropped", {
          name: botName,
          done: doneCount,
          dropped: droppedCount,
        })
      : gt("{name} · {done} done", { name: botName, done: doneCount });

  const toggleExpanded = (id: string) =>
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setQuery("");
      setFilter("all");
      setExpandedIds(new Set());
    }
  };

  const showFilter = doneCount > 0 && droppedCount > 0;
  const showSearch = items.length > 4;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-2xl" data-bot-accent={accentColor}>
        <DialogHeader>
          <DialogTitle>{gt("Completed and dropped items")}</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {showFilter || showSearch ? (
              <div className="flex flex-wrap items-center gap-2">
                {showFilter ? (
                  <ToggleGroup
                    aria-label={gt("Filter items")}
                    variant="segmented"
                    value={[filter]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "all" || value === "done" || value === "dropped")
                        setFilter(value);
                    }}
                  >
                    <Toggle value="all">{gt("All · {count}", { count: items.length })}</Toggle>
                    <Toggle value="done">{`${botPublicStatusLabel(gt, "accepted")} · ${doneCount}`}</Toggle>
                    <Toggle value="dropped">
                      {gt("Dropped · {count}", { count: droppedCount })}
                    </Toggle>
                  </ToggleGroup>
                ) : null}
                {showSearch ? (
                  <InputGroup className="min-w-40 flex-1">
                    <InputGroupAddon>
                      <SearchIcon aria-hidden className="size-3" />
                    </InputGroupAddon>
                    <InputGroupInput
                      aria-label={gt("Search items")}
                      placeholder={gt("Search titles and notes")}
                      size="sm"
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Escape" || query.length === 0) return;
                        event.preventDefault();
                        event.stopPropagation();
                        setQuery("");
                      }}
                    />
                  </InputGroup>
                ) : null}
              </div>
            ) : null}

            {visible.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                {gt("No items match.")}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {visible.map((item) => {
                  const expanded = expandedIds.has(item.id);
                  const dropped = item.state === "dropped";
                  const note = item.closeNote?.trim() ?? "";
                  const copied = isCopied && copiedId === item.id;
                  const meta = [
                    `#${item.number}`,
                    originLabel(gt, item),
                    time.past(item.closedAt ?? item.updatedAt),
                    item.assigneeType === "worker" ? item.assigneeLabel : null,
                  ].filter((part): part is string => typeof part === "string" && part.length > 0);
                  return (
                    <li
                      key={item.id}
                      className="group relative rounded-xl transition-colors hover:bg-muted/45 [contain-intrinsic-block-size:auto_46px] [content-visibility:auto]"
                    >
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => toggleExpanded(item.id)}
                        className="flex w-full cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 pe-16 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {dropped ? (
                          <CircleSlashIcon
                            aria-label={gt("Dropped")}
                            className="mt-0.5 size-4 shrink-0 text-muted-foreground/70"
                          />
                        ) : (
                          <CircleCheckIcon
                            aria-label={botPublicStatusLabel(gt, "accepted")}
                            className="mt-0.5 size-4 shrink-0 text-success-foreground"
                          />
                        )}
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span
                            className={cn(
                              "text-sm font-medium leading-snug",
                              dropped ? "text-muted-foreground" : "text-foreground",
                              !expanded && "line-clamp-2",
                            )}
                          >
                            {item.title}
                          </span>
                          <span className="truncate text-2xs text-muted-foreground tabular-nums">
                            {meta.join(" · ")}
                          </span>
                          {note ? (
                            <span
                              className={cn(
                                "pt-1 text-xs leading-relaxed whitespace-pre-wrap text-foreground/75 [overflow-wrap:anywhere]",
                                !expanded && "line-clamp-3",
                              )}
                            >
                              {note}
                            </span>
                          ) : null}
                        </span>
                      </button>
                      <div className="absolute top-1.5 right-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                        {note ? (
                          <SharedTooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt("Copy note")}
                                onClick={() => copyToClipboard(note, item.id)}
                              >
                                {copied ? (
                                  <CheckIcon className="size-3.5 text-success-foreground" />
                                ) : (
                                  <CopyIcon className="size-3.5" />
                                )}
                              </Button>
                            }
                            label={<T>Copy note</T>}
                          />
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
