import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type ContextMenuSource,
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { contextMenuSourceOf } from "../contextMenuSource";
import { useClientSettings } from "../hooks/useSettings";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { readLocalApi } from "../localApi";
import { formatRelativeTimeLabel, formatUpcomingTimestamp } from "../timestampFormat";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { BotAvatar } from "./BotAvatar";
import { BotMiniTag, openBotChildThread } from "./BotChildThreads";
import { botQueuedReason, isQueuedBotTask } from "./BotQueuedTag";
import { BotRunHoverCard, botRunInfoForTasks } from "./BotRunCard";
import { BotSettingsDialog, NewBotDialog } from "./BotDialogs";
import { BotWorkerStatusTag } from "./BotWorkerStatusTag";
import {
  finishedWorkerSettledAtMs,
  getBotItems,
  getBotPendingOutgoingPeerAsk,
  getCompactedTaskIds,
  isFinishedWorkerListed,
  isWorkerAwaitingMerge,
  isWorkerMergeConflict,
} from "./botSelectors";
import { deleteBot, patrolBotNow, updateBot, useBotCollabState } from "./botCollabClient";
import type { BotRecord } from "./types";

function isBotThreadUnread(thread: EnvironmentThreadShell | undefined): boolean {
  if (!thread) return false;
  const latestMsg = thread.source.latestVisibleMessage;
  if (thread.lastVisitedAt == null) {
    return thread.latestRun?.completedAt != null || latestMsg?.role === "assistant";
  }
  const visitedMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(visitedMs)) return false;
  if (
    thread.latestRun?.completedAt != null &&
    Date.parse(thread.latestRun.completedAt) > visitedMs
  ) {
    return true;
  }
  if (latestMsg?.role === "assistant" && DateTime.toEpochMillis(latestMsg.updatedAt) > visitedMs) {
    return true;
  }
  return false;
}

function BotRevealRow({
  isActive,
  threadKey,
  revealActiveRow,
  ref,
  ...props
}: ComponentProps<"div"> & {
  readonly isActive: boolean;
  readonly threadKey: string;
  readonly revealActiveRow: (row: HTMLElement, threadKey: string) => (() => void) | undefined;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the active Bot row into view, a DOM side effect, as normal thread rows do
  useLayoutEffect(() => {
    if (!isActive || rowRef.current === null) return;
    return revealActiveRow(rowRef.current, threadKey);
  }, [isActive, revealActiveRow, threadKey]);
  return (
    <div
      ref={(node) => {
        rowRef.current = node;
        if (typeof ref === "function") return ref(node);
        if (ref) ref.current = node;
      }}
      {...props}
    />
  );
}

const FoldedBotIdsSchema = Schema.Array(Schema.String);

export const SidebarBotsSection = memo(function SidebarBotsSection({
  environmentId,
  threadsByKey,
  projects,
  defaultProjectId,
  routeRowThreadKey,
  revealActiveRow,
  onThreadClick,
  onThreadActivate,
  onContextMenu,
  onBotDeleted,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadsByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly defaultProjectId?: string | null;
  readonly routeRowThreadKey: string | null;
  readonly revealActiveRow: (row: HTMLElement, threadKey: string) => (() => void) | undefined;
  readonly onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onBotDeleted?: (homeThreadKey: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const botState = useBotCollabState(environmentId);
  const bots = botState.snapshot.bots ?? [];

  const [sectionExpanded, setSectionExpanded] = useLocalStorage(
    "t3code:sidebar:bots-expanded",
    true,
    Schema.Boolean,
  );
  const [foldedBotIdList, setFoldedBotIdList] = useLocalStorage(
    "t3code:sidebar:bots-folded",
    [] as ReadonlyArray<string>,
    FoldedBotIdsSchema,
  );
  const foldedBotIds = new Set(foldedBotIdList);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [doneExpandedBotIds, setDoneExpandedBotIds] = useState<ReadonlySet<string>>(new Set());
  const [editingBotId, setEditingBotId] = useState<string | null>(null);

  if (environmentId === null) return null;

  const editingBot = editingBotId ? (bots.find((bot) => bot.id === editingBotId) ?? null) : null;

  const visibleBots = [...bots].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));

  const handleBotRowContextMenu = (bot: BotRecord, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const api = readLocalApi();
    const homeThreadRef = scopeThreadRef(environmentId, ThreadId.make(bot.homeThreadId));
    if (!api) return;

    const pos = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            {
              id: "patrol-now",
              label: gt("Patrol now"),
              disabled: bot.paused,
            },
            {
              id: "edit-bot",
              label: gt("Bot settings…"),
              icon: "settings",
              separatorBefore: true,
            },
            {
              id: "toggle-pause",
              label: bot.paused ? gt("Resume bot") : gt("Pause bot"),
            },
            {
              id: "delete-bot",
              label: gt("Delete bot"),
              destructive: true,
              separatorBefore: true,
            },
          ],
          pos,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      switch (clicked.value) {
        case "edit-bot":
          setEditingBotId(bot.id);
          return;
        case "patrol-now":
          if (bot.paused) return;
          try {
            await patrolBotNow(environmentId, bot.id);
            toastManager.add({
              type: "success",
              title: gt("Patrol started"),
            });
          } catch (error) {
            toastManager.add({
              type: "error",
              title: gt("Patrol did not start"),
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        case "toggle-pause":
          try {
            await updateBot(environmentId, { botId: bot.id, paused: !bot.paused });
          } catch (error) {
            toastManager.add({
              type: "error",
              title: gt("Failed to update bot"),
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        case "delete-bot": {
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(
              [
                gt("Delete bot “{name}”?", { name: bot.name }),
                gt("This removes the Bot and its conversation from your workspace."),
              ].join("\n"),
              { variant: "destructive" },
            ),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
          try {
            await deleteBot(environmentId, bot.id);
            if (editingBotId === bot.id) setEditingBotId(null);
            onBotDeleted?.(scopedThreadKey(homeThreadRef));
          } catch (error) {
            toastManager.add({
              type: "error",
              title: gt("Failed to delete bot"),
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }
      }
    })();
  };

  const hasActiveHeaderControl = newBotOpen;
  const headerButtonPaddingClass = hasActiveHeaderControl
    ? "pr-9 sm:pr-8"
    : "pr-1 group-hover/bots-header:pr-9 sm:group-hover/bots-header:pr-8 group-has-[:focus-visible]/bots-header:pr-9 sm:group-has-[:focus-visible]/bots-header:pr-8 group-has-[[data-bots-header-actions]:focus-within]/bots-header:pr-9 sm:group-has-[[data-bots-header-actions]:focus-within]/bots-header:pr-8 pointer-coarse:pr-9 sm:pointer-coarse:pr-8";

  return (
    <>
      <section aria-label={gt("Bots")} className="mb-1.5 flex flex-col gap-0.5 px-0.5">
        <div className="group/bots-header relative flex h-7 items-center rounded-md">
          <button
            type="button"
            aria-expanded={sectionExpanded}
            onClick={() => setSectionExpanded((value) => !value)}
            className={cn(
              "flex h-full w-full min-w-0 cursor-pointer items-center gap-1 rounded-md pl-1 text-left text-xs font-semibold text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              headerButtonPaddingClass,
            )}
          >
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 transition-transform duration-150",
                !sectionExpanded && "-rotate-90",
              )}
            />
            <span className="truncate">{gt("Bots")}</span>
          </button>

          <div
            data-bots-header-actions
            className={cn(
              "absolute inset-y-0 right-1 flex items-center gap-0.5 transition-opacity duration-150 motion-reduce:transition-none",
              hasActiveHeaderControl
                ? "opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover/bots-header:opacity-100 group-has-[:focus-visible]/bots-header:opacity-100 pointer-coarse:opacity-100",
            )}
          >
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt("New bot")}
                  data-pressed={newBotOpen || undefined}
                  onClick={() => {
                    setSectionExpanded(true);
                    setNewBotOpen(true);
                  }}
                />
              }
              label={gt("New bot")}
            >
              <PlusIcon aria-hidden="true" />
            </SharedTooltipTrigger>
          </div>
        </div>

        {sectionExpanded ? (
          visibleBots.length === 0 ? (
            <button
              type="button"
              onClick={() => setNewBotOpen(true)}
              className="mx-1 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <PlusIcon className="size-3.5 shrink-0" />
              <span className="truncate">{gt("Create a bot")}</span>
            </button>
          ) : (
            <div className="flex flex-col gap-0.5">
              {visibleBots.map((bot) => {
                const homeThreadRef = scopeThreadRef(
                  environmentId,
                  ThreadId.make(bot.homeThreadId),
                );
                const homeThreadKey = scopedThreadKey(homeThreadRef);
                const homeThread = threadsByKey.get(homeThreadKey);
                const isHomeActive = routeRowThreadKey === homeThreadKey;
                const isFolded = foldedBotIds.has(bot.id);

                const botRuns = botState.snapshot.runs.filter(
                  (run) => run.coordinatorThreadId === bot.homeThreadId,
                );
                const botRunIds = new Set(botRuns.map((run) => run.id));
                const botTasks = botState.snapshot.tasks.filter((task) =>
                  botRunIds.has(task.runId),
                );
                const activeWorkerTasks = botTasks.filter(
                  (task) =>
                    task.status === "queued" ||
                    task.status === "running" ||
                    task.status === "waiting_reply" ||
                    task.status === "waiting_gate" ||
                    task.status === "stuck",
                );
                // The Bot's own chat running a turn is the Bot itself at work.
                const homeRunning = threadRuntimeIsActive(homeThread?.runtime);
                const isWorking =
                  homeRunning ||
                  activeWorkerTasks.some((t) => t.status === "running" || t.status === "queued");
                const unread = isBotThreadUnread(homeThread);

                const avatarStatus = bot.paused ? "paused" : isWorking ? "working" : "idle";

                const items = getBotItems(botState.snapshot, bot.id);
                const inProgressCount = items.filter((item) => item.state === "in_progress").length;
                const staleCount = items.filter((item) => item.state === "stale").length;
                const pendingPeer = getBotPendingOutgoingPeerAsk(botState.snapshot, bot.id);
                const nextPatrolAt = botState.snapshot.patrolNextRunByBotId?.[bot.id] ?? null;
                const subtitleParts: Array<string> = [];
                if (bot.paused && !homeRunning) subtitleParts.push(gt("Paused"));
                if (homeRunning) subtitleParts.push(gt("Working"));
                // Queued tasks are not workers yet: count them apart so "on it" means running.
                const queuedWorkerCount = activeWorkerTasks.filter(
                  (task) => task.status === "queued",
                ).length;
                const liveWorkerCount = activeWorkerTasks.length - queuedWorkerCount;
                if (liveWorkerCount > 0) {
                  subtitleParts.push(
                    gt(
                      "{count, plural, one {{count} worker on it} other {{count} workers on it}}",
                      { count: liveWorkerCount },
                    ),
                  );
                }
                if (queuedWorkerCount > 0) {
                  subtitleParts.push(gt("{count} queued", { count: queuedWorkerCount }));
                }
                if (subtitleParts.length === 0) {
                  subtitleParts.push(
                    inProgressCount > 0
                      ? gt("{count} active", { count: inProgressCount })
                      : gt("Idle"),
                  );
                }
                if (pendingPeer) {
                  subtitleParts.push(
                    gt("Waiting on {name}", {
                      name: pendingPeer.targetBot?.name ?? gt("peer"),
                    }),
                  );
                }
                if (staleCount > 0) {
                  subtitleParts.push(gt("{count} stale", { count: staleCount }));
                }
                if (!bot.paused && !isWorking && bot.patrol.on && nextPatrolAt) {
                  const formattedNextPatrol = formatUpcomingTimestamp(
                    nextPatrolAt,
                    timestampFormat,
                    nowMs,
                    undefined,
                    messages,
                  );
                  if (formattedNextPatrol) {
                    subtitleParts.push(gt("Next patrol {time}", { time: formattedNextPatrol }));
                  }
                }
                const subtitleText = subtitleParts.join(" · ");

                const latestVisible = homeThread?.source.latestVisibleMessage;
                const activityIso =
                  (latestVisible ? DateTime.formatIso(latestVisible.updatedAt) : null) ??
                  homeThread?.latestUserMessageAt ??
                  homeThread?.updatedAt ??
                  bot.updatedAt;
                const timeLabel = formatRelativeTimeLabel(activityIso, nowMs, messages);

                const compactedTaskIds = getCompactedTaskIds(botState.snapshot, bot.id);
                const listedTasks = botTasks.filter(
                  (task) =>
                    (task.workerThreadId !== null ||
                      (task.status === "queued" && task.queue != null)) &&
                    !(
                      compactedTaskIds.has(task.id) &&
                      (task.status === "completed" || task.status === "cancelled")
                    ),
                );
                const openWorkerTasks = listedTasks.filter(
                  (task) =>
                    task.status === "queued" ||
                    task.status === "running" ||
                    task.status === "waiting_reply" ||
                    task.status === "waiting_gate" ||
                    task.status === "stuck" ||
                    task.status === "failed" ||
                    isWorkerAwaitingMerge(task) ||
                    isWorkerMergeConflict(task),
                );
                const archivedWorkerTasks = listedTasks
                  .filter(
                    (task) =>
                      (task.status === "completed" || task.status === "cancelled") &&
                      isFinishedWorkerListed(task, nowMs),
                  )
                  .toSorted((left, right) => {
                    const leftMs = finishedWorkerSettledAtMs(left) ?? 0;
                    const rightMs = finishedWorkerSettledAtMs(right) ?? 0;
                    return rightMs - leftMs;
                  });
                const hasChildRows =
                  homeRunning || openWorkerTasks.length > 0 || archivedWorkerTasks.length > 0;
                const doneExpanded = doneExpandedBotIds.has(bot.id);
                const openChild = (workerThreadId: string) => {
                  onThreadActivate(homeThreadRef);
                  openBotChildThread(homeThreadRef, workerThreadId);
                };

                return (
                  <div key={bot.id} className="flex flex-col">
                    <BotRevealRow
                      isActive={isHomeActive}
                      threadKey={homeThreadKey}
                      revealActiveRow={revealActiveRow}
                      className={cn(
                        "group/bot-row flex items-start gap-2 rounded-md py-1.25 pr-1 pl-1.25 transition-colors",
                        isHomeActive
                          ? "bg-sidebar-row-active text-foreground"
                          : "hover:bg-sidebar-row-hover",
                      )}
                      onContextMenu={(event) => handleBotRowContextMenu(bot, event)}
                    >
                      <button
                        type="button"
                        aria-current={isHomeActive ? "page" : undefined}
                        onClick={() => onThreadActivate(homeThreadRef)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <BotAvatar
                          color={bot.avatar.color}
                          image={bot.avatar.image}
                          size="md"
                          status={avatarStatus}
                        />
                        <span
                          className={cn(
                            "flex min-w-0 flex-1 flex-col gap-0.5",
                            bot.paused && "opacity-70",
                          )}
                        >
                          <span className="flex items-center justify-between gap-1.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={cn(
                                  "truncate text-sm leading-5 text-foreground",
                                  unread ? "font-bold" : "font-medium",
                                )}
                              >
                                {bot.name}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1 text-3xs leading-4 text-sidebar-muted-foreground tabular-nums">
                              {timeLabel}
                            </span>
                          </span>
                          <span className="truncate text-xs leading-4 text-sidebar-muted-foreground">
                            {subtitleText}
                          </span>
                        </span>
                      </button>

                      {hasChildRows ? (
                        <button
                          type="button"
                          aria-label={
                            isFolded ? gt("Expand bot threads") : gt("Collapse bot threads")
                          }
                          aria-expanded={!isFolded}
                          onClick={(event) => {
                            event.stopPropagation();
                            setFoldedBotIdList((prev) =>
                              prev.includes(bot.id)
                                ? prev.filter((id) => id !== bot.id)
                                : [...prev, bot.id],
                            );
                          }}
                          className="inline-flex size-4 shrink-0 cursor-pointer self-center items-center justify-center rounded text-sidebar-muted-foreground hover:text-foreground"
                        >
                          <ChevronDownIcon
                            aria-hidden="true"
                            className={cn(
                              "size-3.5 transition-transform duration-150",
                              isFolded && "-rotate-90",
                            )}
                          />
                        </button>
                      ) : null}
                    </BotRevealRow>

                    {!isFolded && hasChildRows ? (
                      <div className="mt-0.5 flex flex-col gap-px pl-4">
                        {homeRunning ? (
                          <button
                            type="button"
                            onClick={() => onThreadActivate(homeThreadRef)}
                            className="flex h-6 cursor-pointer items-center justify-between gap-1.5 rounded-md pr-1.5 pl-6 text-left text-2xs text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 animate-pulse rounded-full bg-warning"
                              />
                              <span className="truncate">
                                {gt("{name} is on it in this chat", { name: bot.name })}
                              </span>
                            </span>
                            <BotMiniTag kind="self" />
                          </button>
                        ) : null}
                        {[...openWorkerTasks, ...(doneExpanded ? archivedWorkerTasks : [])].map(
                          (task) => {
                            const runInfo = botRunInfoForTasks([task.id], botState.snapshot, {
                              startedAt: task.createdAt,
                              endedAt: null,
                            });
                            const waitingReason = botQueuedReason(gt, task);
                            const statusTag = <BotWorkerStatusTag task={task} />;
                            if (!task.workerThreadId) {
                              if (!isQueuedBotTask(task)) return null;
                              return (
                                <BotRunHoverCard
                                  key={task.id}
                                  side="right"
                                  info={runInfo}
                                  waitingReason={waitingReason}
                                  render={
                                    <div className="flex h-6 items-center justify-between gap-1.5 rounded-md pr-1.5 pl-6 text-2xs text-sidebar-muted-foreground">
                                      <span className="truncate">{task.title}</span>
                                      {statusTag}
                                    </div>
                                  }
                                />
                              );
                            }
                            const workerThreadId = ThreadId.make(task.workerThreadId);
                            const workerRef = scopeThreadRef(environmentId, workerThreadId);
                            const workerKey = scopedThreadKey(workerRef);
                            const isWorkerActive = routeRowThreadKey === workerKey;

                            const workerRow = (
                              <BotRevealRow
                                isActive={isWorkerActive}
                                threadKey={workerKey}
                                revealActiveRow={revealActiveRow}
                                role="button"
                                tabIndex={0}
                                onClick={(event) => {
                                  // A modified click still opens the worker on its own.
                                  if (event.metaKey || event.ctrlKey || event.shiftKey) {
                                    onThreadClick(event, workerRef);
                                    return;
                                  }
                                  openChild(workerThreadId);
                                }}
                                onContextMenu={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  onContextMenu(
                                    workerRef,
                                    { x: event.clientX, y: event.clientY },
                                    contextMenuSourceOf(event),
                                  );
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    openChild(workerThreadId);
                                  }
                                }}
                                className={cn(
                                  "flex h-6 cursor-pointer items-center justify-between gap-1.5 rounded-md pr-1.5 pl-6 text-2xs transition-colors",
                                  isWorkerActive
                                    ? "bg-sidebar-row-active font-medium text-foreground"
                                    : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground",
                                )}
                              >
                                <span className="truncate">{task.title}</span>
                                {statusTag}
                              </BotRevealRow>
                            );
                            return (
                              <BotRunHoverCard
                                key={task.id}
                                side="right"
                                info={runInfo}
                                waitingReason={waitingReason}
                                render={workerRow}
                              />
                            );
                          },
                        )}
                        {archivedWorkerTasks.length > 0 ? (
                          <button
                            type="button"
                            aria-expanded={doneExpanded}
                            onClick={() =>
                              setDoneExpandedBotIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(bot.id)) next.delete(bot.id);
                                else next.add(bot.id);
                                return next;
                              })
                            }
                            className="flex h-6 cursor-pointer items-center gap-1 rounded-md pr-1.5 pl-6 text-left text-2xs font-medium text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <ChevronRightIcon
                              aria-hidden="true"
                              className={cn(
                                "size-3 shrink-0 transition-transform",
                                doneExpanded && "rotate-90",
                              )}
                            />
                            <CheckIcon
                              aria-hidden="true"
                              className="size-3 shrink-0 text-success"
                            />
                            <span className="truncate">
                              {gt("Done {count}", { count: archivedWorkerTasks.length })}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </section>

      <NewBotDialog
        open={newBotOpen}
        onOpenChange={setNewBotOpen}
        environmentId={environmentId}
        projects={projects}
        defaultProjectId={defaultProjectId}
        onCreated={(bot) => {
          onThreadActivate(scopeThreadRef(environmentId, ThreadId.make(bot.homeThreadId)));
        }}
      />

      <BotSettingsDialog
        bot={editingBot}
        botModelSelection={
          editingBot
            ? (threadsByKey.get(
                scopedThreadKey(
                  scopeThreadRef(environmentId, ThreadId.make(editingBot.homeThreadId)),
                ),
              )?.modelSelection ?? null)
            : null
        }
        onOpenChange={(open) => {
          if (!open) setEditingBotId(null);
        }}
        environmentId={environmentId}
      />
    </>
  );
});
