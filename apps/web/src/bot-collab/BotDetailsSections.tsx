import type { EnvironmentId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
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
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../components/ui/preview-card";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../timestampFormat";
import { continueBotItem, dropBotItem, patrolBotNow, useBotCollabState } from "./botCollabClient";
import { BotMiniTag } from "./BotChildThreads";
import type { BotItemRecord, BotRecord, BotTaskStats } from "./types";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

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
    upcoming: (iso: string) =>
      formatUpcomingTimestamp(iso, timestampFormat, nowMs, undefined, messages),
  };
}

const STATE_DOT_CLASS = {
  working: "bg-sky-500",
  idle: "bg-emerald-500",
  paused: "bg-muted-foreground/40",
} as const;

/** The Bot's state, access level and patrol rhythm, with its patrol and settings actions. */
export function BotStatusSection({
  environmentId,
  bot,
  patrolNextRunAt,
  isWorking,
  onOpenSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly patrolNextRunAt: string | null;
  readonly isWorking: boolean;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const time = useTimeFormatting(environmentId);
  const [patrolling, setPatrolling] = useState(false);
  const state = bot.paused ? "paused" : isWorking ? "working" : "idle";
  const stateLabel =
    state === "paused" ? gt("Paused") : state === "working" ? gt("Working") : gt("Idle");

  const lastPatrol = bot.patrol.lastPatrolAt ? time.past(bot.patrol.lastPatrolAt) : null;
  const nextPatrol =
    !bot.paused && bot.patrol.on && patrolNextRunAt ? time.upcoming(patrolNextRunAt) : null;
  const patrolLine = !bot.patrol.on
    ? gt("Patrol off")
    : nextPatrol
      ? gt("Next patrol {next}", { next: nextPatrol })
      : null;

  const handlePatrolNow = async () => {
    if (patrolling || bot.paused) return;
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
      actions={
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
      }
    >
      <div className="flex flex-col">
        <div
          className={cn(
            "flex min-h-8 items-center rounded-lg py-1",
            THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
          )}
        >
          <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
            <span className={cn("size-2 rounded-full", STATE_DOT_CLASS[state])} />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/80">
            {stateLabel}
          </span>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            {gt("Full access, always")}
          </span>
        </div>
        <div
          className={cn(
            "flex min-h-8 items-center rounded-lg py-1",
            THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
          )}
        >
          <span className="inline-flex size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            {patrolLine ? (
              <p className="truncate text-sm font-medium text-foreground/80 tabular-nums">
                {patrolLine}
              </p>
            ) : null}
            {lastPatrol ? (
              <p className="truncate text-2xs text-muted-foreground tabular-nums">
                {gt("Last patrol {last}", { last: lastPatrol })}
              </p>
            ) : null}
          </div>
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Patrol now")}
                disabled={patrolling || bot.paused}
                onClick={() => void handlePatrolNow()}
              >
                <PlayIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={<T>Patrol now</T>}
          />
        </div>
      </div>
    </ThreadDetailsSection>
  );
}

/** What an Item's hover card shows, summed across the worker runs behind it. */
interface ItemRunInfo {
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly models: ReadonlyArray<string>;
  readonly efforts: ReadonlyArray<string>;
  readonly totalTokens: number | null;
  readonly tokensPerSecond: number | null;
}

const sumKnown = (values: ReadonlyArray<number | null>) => {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
};

const distinct = (values: ReadonlyArray<string | null>) => [
  ...new Set(values.filter((value): value is string => value !== null && value.length > 0)),
];

function itemRunInfo(
  item: BotItemRecord,
  taskStats: Readonly<Record<string, BotTaskStats>> | undefined,
): ItemRunInfo {
  const runs = (item.workerTaskId ? [item.workerTaskId] : []).flatMap((taskId) => {
    const stats = taskStats?.[taskId];
    return stats ? [stats] : [];
  });
  if (runs.length === 0) {
    const closed = item.state === "done" || item.state === "dropped";
    return {
      startedAt: item.createdAt,
      endedAt: closed ? (item.closedAt ?? item.updatedAt) : null,
      models: [],
      efforts: [],
      totalTokens: null,
      tokensPerSecond: null,
    };
  }
  const outputTokens = sumKnown(runs.map((run) => run.outputTokens));
  const activeMs = sumKnown(runs.map((run) => run.activeMs));
  const ends = runs.map((run) => run.endedAt);
  return {
    startedAt: runs.map((run) => run.startedAt).toSorted()[0] ?? item.createdAt,
    endedAt: ends.includes(null) ? null : (ends.toSorted().at(-1) ?? null),
    models: distinct(runs.map((run) => run.model)),
    efforts: distinct(runs.map((run) => run.effort)),
    totalTokens: sumKnown(runs.map((run) => run.totalTokens)),
    tokensPerSecond:
      outputTokens !== null && activeMs !== null && activeMs > 0
        ? outputTokens / (activeMs / 1000)
        : null,
  };
}

const pad2 = (value: number) => String(value).padStart(2, "0");

/** Local time as 2026-11-29 03:01. */
function formatMinute(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function ItemRunCard({ info }: { readonly info: ItemRunInfo }) {
  const gt = useGT();
  const speed = info.tokensPerSecond;
  const rows: ReadonlyArray<readonly [string, string | null]> = [
    [gt("Started"), formatMinute(info.startedAt)],
    [
      gt("Ended"),
      info.endedAt === null
        ? gt("In progress", { $context: "an item that has not ended yet" })
        : formatMinute(info.endedAt),
    ],
    [gt("Model"), info.models.length > 0 ? info.models.join(", ") : null],
    [gt("Tokens used"), info.totalTokens === null ? null : formatTokens(info.totalTokens)],
    [
      gt("Average speed"),
      speed === null
        ? null
        : gt("{speed} tokens/s", { speed: speed >= 100 ? Math.round(speed) : speed.toFixed(1) }),
    ],
    [gt("Thinking effort"), info.efforts.length > 0 ? info.efforts.join(", ") : null],
  ];
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
      {rows.map(([label, value]) =>
        value === null ? null : (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="m-0 truncate text-foreground/90 tabular-nums">{value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

function ItemRow({
  item,
  detail,
  detailInline = false,
  runInfo,
  detailClassName,
  workerThreadId,
  onOpenWorkerThread,
  children,
}: {
  readonly item: BotItemRecord;
  readonly detail: string;
  /** Puts the detail at the end of the title line instead of on its own line. */
  readonly detailInline?: boolean;
  readonly runInfo: ItemRunInfo;
  readonly detailClassName?: string;
  /** The worker thread doing this Item, when a dispatched worker has it. */
  readonly workerThreadId?: string | null | undefined;
  readonly onOpenWorkerThread?: ((threadId: string) => void) | undefined;
  readonly children?: React.ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const opensWorker = workerThreadId != null && onOpenWorkerThread !== undefined;
  const extra = [
    item.originDetail && item.origin !== "handover" ? item.originDetail : null,
    item.state === "waiting" ? item.waitingReason : null,
    item.closeNote,
  ].filter((text): text is string => typeof text === "string" && text.trim().length > 0);
  const detailText =
    item.assigneeType === "worker" && item.assigneeLabel && !detailInline
      ? `${detail} · ${item.assigneeLabel}`
      : detail;
  const row = (
    <button
      type="button"
      aria-expanded={opensWorker ? undefined : expanded}
      onClick={() => {
        if (opensWorker) onOpenWorkerThread(workerThreadId);
        else setExpanded((value) => !value);
      }}
      className={cn(
        "flex cursor-pointer flex-col gap-0.5 rounded-lg py-1.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <span className="flex min-w-0 items-center gap-2 text-sm">
        <span className="shrink-0 text-muted-foreground tabular-nums">#{item.number}</span>
        <span
          className={cn(
            "min-w-0 flex-1 font-medium text-foreground/80",
            expanded ? "whitespace-normal" : "truncate",
          )}
        >
          {item.title}
        </span>
        {item.state === "done" || item.state === "dropped" ? null : (
          <BotMiniTag kind={item.assigneeType === "worker" ? "worker" : "self"} />
        )}
        {detailInline ? (
          <span
            className={cn("shrink-0 text-2xs text-muted-foreground tabular-nums", detailClassName)}
          >
            {detailText}
          </span>
        ) : null}
      </span>
      {detailInline ? null : (
        <span className={cn("truncate text-2xs text-muted-foreground", detailClassName)}>
          {detailText}
        </span>
      )}
      {expanded ? (
        <span className="flex flex-col gap-0.5 pt-0.5 text-2xs leading-relaxed text-foreground/80">
          {extra.length > 0 ? (
            extra.map((text) => <span key={text}>{text}</span>)
          ) : (
            <span className="text-muted-foreground">{gt("No more details on this item.")}</span>
          )}
        </span>
      ) : null}
    </button>
  );
  return (
    <li className="flex flex-col">
      <PreviewCard>
        <PreviewCardTrigger render={row} delay={500} />
        <PreviewCardPopup side="left" align="start" className="max-w-72">
          <div className="px-3 py-2">
            <ItemRunCard info={runInfo} />
          </div>
        </PreviewCardPopup>
      </PreviewCard>
      {children ? <div className={THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}>{children}</div> : null}
    </li>
  );
}

/** What the Bot is tracking: open work first, then a short tail of what it finished. */
export function BotItemsSection({
  environmentId,
  bot,
  items,
  workerThreadIdByTaskId,
  onOpenWorkerThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly workerThreadIdByTaskId?: ReadonlyMap<string, string> | undefined;
  readonly onOpenWorkerThread?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const time = useTimeFormatting(environmentId);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [allClosedOpen, setAllClosedOpen] = useState(false);

  const inProgress = items.filter((item) => item.state === "in_progress");
  const waiting = items.filter((item) => item.state === "waiting");
  const stale = items.filter((item) => item.state === "stale");
  const done = items.filter((item) => item.state === "done");
  const closed = items.filter((item) => item.state === "done" || item.state === "dropped");
  const openCount = inProgress.length + waiting.length + stale.length;
  const doneThisWeek = done.filter((item) => {
    const closedMs = Date.parse(item.closedAt ?? item.updatedAt);
    return Number.isFinite(closedMs) && time.nowMs - closedMs <= WEEK_MS;
  });

  const workerThreadOf = (item: BotItemRecord) =>
    item.workerTaskId ? (workerThreadIdByTaskId?.get(item.workerTaskId) ?? null) : null;
  const taskStats = useBotCollabState(environmentId).snapshot.taskStatsByTaskId;

  const runItemAction = async (
    itemId: string,
    action: typeof continueBotItem,
    failureTitle: string,
  ) => {
    if (busyItemId !== null) return;
    setBusyItemId(itemId);
    try {
      await action(environmentId, itemId);
      setBusyItemId(null);
    } catch (error) {
      setBusyItemId(null);
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const groupHeading = (label: string, className: string) => (
    <li
      className={cn(
        "pt-1.5 pb-0.5 text-2xs font-semibold",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
        className,
      )}
    >
      {label}
    </li>
  );

  return (
    <>
      <ThreadDetailsSection
        headingId="bot-details-items-heading"
        title={openCount > 0 ? gt("Items · {count}", { count: openCount }) : gt("Items")}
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
          {items.length === 0 ? (
            <p
              className={cn(
                "py-1.5 text-2xs leading-relaxed text-muted-foreground",
                THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
              )}
            >
              {gt(
                "No items yet. Ask this Bot to handle something or run a patrol to track work here.",
              )}
            </p>
          ) : (
            <ul className="m-0 max-h-[20rem] list-none overflow-y-auto p-0">
              {inProgress.length > 0
                ? groupHeading(
                    gt("In progress · {count}", { count: inProgress.length }),
                    "text-info-foreground",
                  )
                : null}
              {inProgress.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  workerThreadId={workerThreadOf(item)}
                  onOpenWorkerThread={onOpenWorkerThread}
                  runInfo={itemRunInfo(item, taskStats)}
                  detail={gt("{origin} · started {time}", {
                    origin: originLabel(gt, item),
                    time: time.past(item.createdAt),
                  })}
                />
              ))}

              {waiting.length > 0
                ? groupHeading(
                    gt("Waiting · {count}", { count: waiting.length }),
                    "text-foreground/70",
                  )
                : null}
              {waiting.map((item) => {
                const movedMs = Date.parse(item.lastMovedAt);
                const waitDays = Number.isFinite(movedMs)
                  ? Math.max(0, Math.floor((time.nowMs - movedMs) / DAY_MS))
                  : 0;
                const reason = item.waitingReason ?? gt("Waiting on external reply");
                return (
                  <ItemRow
                    key={item.id}
                    item={item}
                    workerThreadId={workerThreadOf(item)}
                    onOpenWorkerThread={onOpenWorkerThread}
                    runInfo={itemRunInfo(item, taskStats)}
                    detail={
                      waitDays >= 1
                        ? gt(
                            "{reason} · waited {days, plural, one {{days} day} other {{days} days}} · checked each patrol",
                            { reason, days: waitDays },
                          )
                        : gt("{reason} · checked each patrol", { reason })
                    }
                  />
                );
              })}

              {stale.length > 0
                ? groupHeading(
                    gt("Stale · {count}", { count: stale.length }),
                    "text-warning-foreground",
                  )
                : null}
              {stale.map((item) => {
                const movedMs = Date.parse(item.lastMovedAt);
                const idleDays = Number.isFinite(movedMs)
                  ? Math.max(1, Math.floor((time.nowMs - movedMs) / DAY_MS))
                  : 1;
                return (
                  <ItemRow
                    key={item.id}
                    item={item}
                    workerThreadId={workerThreadOf(item)}
                    onOpenWorkerThread={onOpenWorkerThread}
                    runInfo={itemRunInfo(item, taskStats)}
                    detail={gt(
                      "{count, plural, one {{count} day idle} other {{count} days idle}}",
                      {
                        count: idleDays,
                      },
                    )}
                  >
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="compact"
                        disabled={busyItemId === item.id || bot.paused}
                        onClick={() =>
                          void runItemAction(item.id, continueBotItem, gt("Could not resume item"))
                        }
                      >
                        {gt("Let it continue")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="compact"
                        disabled={busyItemId === item.id}
                        onClick={() =>
                          void runItemAction(item.id, dropBotItem, gt("Could not drop item"))
                        }
                      >
                        {gt("Drop it")}
                      </Button>
                    </div>
                  </ItemRow>
                );
              })}

              {doneThisWeek.length > 0
                ? groupHeading(
                    gt("Done · {count} this week", { count: doneThisWeek.length }),
                    "text-success-foreground",
                  )
                : null}
              {doneThisWeek.slice(0, 2).map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  workerThreadId={workerThreadOf(item)}
                  onOpenWorkerThread={onOpenWorkerThread}
                  runInfo={itemRunInfo(item, taskStats)}
                  detail={time.past(item.closedAt ?? item.updatedAt)}
                  detailInline
                />
              ))}
            </ul>
          )}
        </div>
      </ThreadDetailsSection>

      <ClosedItemsDialog
        open={allClosedOpen}
        onOpenChange={setAllClosedOpen}
        environmentId={environmentId}
        botName={bot.name}
        items={closed}
        workerThreadOf={workerThreadOf}
        onOpenWorkerThread={onOpenWorkerThread}
      />
    </>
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
  items,
  workerThreadOf,
  onOpenWorkerThread,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly workerThreadOf: (item: BotItemRecord) => string | null;
  readonly onOpenWorkerThread?: ((threadId: string) => void) | undefined;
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
      <DialogPopup className="max-w-xl">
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
                    <Toggle value="done">{gt("Done · {count}", { count: doneCount })}</Toggle>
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
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {visible.map((item) => {
                  const expanded = expandedIds.has(item.id);
                  const dropped = item.state === "dropped";
                  const workerThreadId = onOpenWorkerThread ? workerThreadOf(item) : null;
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
                      className="group relative rounded-lg transition-colors hover:bg-accent/40"
                    >
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => toggleExpanded(item.id)}
                        className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 pe-16 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {dropped ? (
                          <CircleSlashIcon
                            aria-label={gt("Dropped")}
                            className="mt-0.5 size-4 shrink-0 text-muted-foreground/70"
                          />
                        ) : (
                          <CircleCheckIcon
                            aria-label={gt("Done")}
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
                        {workerThreadId && onOpenWorkerThread ? (
                          <SharedTooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt("Open worker thread")}
                                onClick={() => {
                                  handleOpenChange(false);
                                  onOpenWorkerThread(workerThreadId);
                                }}
                              >
                                <ArrowUpRightIcon className="size-3.5" />
                              </Button>
                            }
                            label={<T>Open worker thread</T>}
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
