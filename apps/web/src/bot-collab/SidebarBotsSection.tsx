import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { isTrailingDoubleClick } from "../components/Sidebar.logic";
import { contextMenuSourceOf } from "../contextMenuSource";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { readLocalApi } from "../localApi";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { BotAvatar } from "./BotAvatar";
import { openBotDemand } from "./BotDemandCard";
import { BotDemandRow } from "./BotDemandRow";
import { BotSettingsDialog, NewBotDialog } from "./BotDialogs";
import { botLiveStateLabel } from "./botStatusWords";
import { deleteBot, patrolBotNow, updateBot, useBotCollabState } from "./botCollabClient";
import type { BotRecord } from "./types";
import { useBotDemands } from "./useBotDemands";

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

// A double-click's second hit on the same control must not undo the first.
// macOS keeps counting quick clicks across controls, so only this control's own repeat is ignored.
const BOT_ROW_REPEAT_CLICK_MS = 1000;

function isBotRowModifierClick(event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

function isRepeatOnSameControl(detail: number, lastClickAt: number, now: number): boolean {
  return isTrailingDoubleClick(detail) && now - lastClickAt < BOT_ROW_REPEAT_CLICK_MS;
}

function isActivationKey(event: ReactKeyboardEvent) {
  return event.key === "Enter" || event.key === " ";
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

/** One dot that says what a Bot needs from the owner; the most urgent state is the loudest. */
function BotStatusDot({
  status,
  count,
}: {
  readonly status: "needs_you" | "working" | "idle" | "paused";
  readonly count: number;
}) {
  const gt = useGT();
  const label = botLiveStateLabel(gt, status);
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "flex shrink-0 items-center gap-1 text-3xs leading-4 font-semibold tabular-nums",
            status === "needs_you" &&
              "rounded-full bg-warning/20 py-px pr-1.5 pl-1 text-warning-foreground",
            status === "working" && "text-info-foreground",
          )}
        />
      }
      label={label}
    >
      <span
        aria-hidden="true"
        className={cn(
          "shrink-0 rounded-full",
          status === "needs_you" && "size-2 bg-warning",
          status === "working" && "size-1.5 bg-info",
          status === "idle" && "size-1.5 bg-muted-foreground/40",
          status === "paused" && "size-1.5 ring-1 ring-muted-foreground/50 ring-inset",
        )}
      />
      {count > 0 ? <span>{count}</span> : null}
    </SharedTooltipTrigger>
  );
}

/** A Bot, and under it one row per demand it is working on or just finished. */
function SidebarBotEntry({
  environmentId,
  bot,
  homeThreadKey,
  homeThread,
  isHomeActive,
  conversationCovered,
  isFolded,
  onToggleFold,
  revealActiveRow,
  onActivate,
  onContextMenu,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly homeThreadKey: string;
  readonly homeThread: EnvironmentThreadShell | undefined;
  readonly isHomeActive: boolean;
  readonly conversationCovered: boolean;
  readonly isFolded: boolean;
  readonly onToggleFold: () => void;
  readonly revealActiveRow: (row: HTMLElement, threadKey: string) => (() => void) | undefined;
  readonly onActivate: () => void;
  readonly onContextMenu: (event: ReactMouseEvent) => void;
}) {
  const gt = useGT();
  const { listed } = useBotDemands(environmentId, bot);
  // The Bot's own chat running a turn is the Bot itself at work.
  const homeRunning = threadRuntimeIsActive(homeThread?.runtime);
  const unread = isBotThreadUnread(homeThread);
  const needsYouCount = listed.filter((demand) => demand.status === "needs_you").length;
  const workingCount = listed.filter((demand) => demand.status === "in_progress").length;
  const statusWord = bot.paused
    ? "paused"
    : needsYouCount > 0
      ? "needs_you"
      : workingCount > 0 || homeRunning
        ? "working"
        : "idle";
  const statusCount =
    statusWord === "needs_you" ? needsYouCount : statusWord === "working" ? workingCount : 0;
  const hasChildRows = listed.length > 0;
  const lastRowClickAt = useRef(0);
  const lastChevronClickAt = useRef(0);
  const runRowAction = (input: {
    readonly detail: number;
    readonly primary: boolean;
    readonly modified: boolean;
  }) => {
    // Non-primary clicks, including middle-click, stay out of select and fold.
    if (!input.primary) return;
    // Cmd/Ctrl/Shift/Alt keep today's navigation and never fold the list.
    if (input.modified) {
      onActivate();
      return;
    }
    const now = performance.now();
    const repeated = isRepeatOnSameControl(input.detail, lastRowClickAt.current, now);
    lastRowClickAt.current = now;
    if (repeated) return;
    // Settings and Usage stay over the thread, so the row is still highlighted.
    // That click returns to the conversation and leaves the list as it is.
    if (!isHomeActive || conversationCovered) {
      onActivate();
      return;
    }
    if (hasChildRows) onToggleFold();
  };
  const activateFromRow = (event: ReactMouseEvent<HTMLButtonElement>) => {
    runRowAction({
      detail: event.detail,
      primary: event.button === 0,
      modified: isBotRowModifierClick(event),
    });
  };
  const activateFromKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget || !isActivationKey(event)) return;
    // The browser would also click the button; one key press is one action.
    event.preventDefault();
    if (event.repeat) return;
    runRowAction({
      detail: 0,
      primary: true,
      modified: isBotRowModifierClick(event),
    });
  };
  const toggleFromChevron = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    const now = performance.now();
    const repeated = isRepeatOnSameControl(event.detail, lastChevronClickAt.current, now);
    lastChevronClickAt.current = now;
    if (repeated) return;
    onToggleFold();
  };
  const toggleChevronFromKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget || !isActivationKey(event)) return;
    event.preventDefault();
    if (event.repeat) return;
    onToggleFold();
  };

  return (
    <div className="flex flex-col">
      <BotRevealRow
        isActive={isHomeActive}
        threadKey={homeThreadKey}
        revealActiveRow={revealActiveRow}
        className={cn(
          "group/bot-row flex items-start gap-2 rounded-md py-1.25 pr-1 pl-1.25 transition-colors select-none",
          isHomeActive ? "bg-sidebar-row-active text-foreground" : "hover:bg-sidebar-row-hover",
        )}
        onContextMenu={onContextMenu}
      >
        <button
          type="button"
          aria-current={isHomeActive ? "page" : undefined}
          aria-expanded={hasChildRows ? !isFolded : undefined}
          onClick={activateFromRow}
          onKeyDown={activateFromKey}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <BotAvatar
            color={bot.avatar.color}
            image={bot.avatar.image}
            size="md"
            status={bot.paused ? "paused" : "idle"}
          />
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm leading-5 text-foreground",
              unread ? "font-bold" : "font-medium",
              bot.paused && "opacity-70",
            )}
          >
            {bot.name}
          </span>
          <BotStatusDot status={statusWord} count={statusCount} />
        </button>

        {hasChildRows ? (
          <button
            type="button"
            aria-label={isFolded ? gt("Expand bot items") : gt("Collapse bot items")}
            aria-expanded={!isFolded}
            onClick={toggleFromChevron}
            onKeyDown={toggleChevronFromKey}
            className="inline-flex size-4 shrink-0 cursor-pointer self-center items-center justify-center rounded text-sidebar-muted-foreground hover:text-foreground"
          >
            <ChevronDownIcon
              aria-hidden="true"
              className={cn("size-3.5 transition-transform duration-150", isFolded && "-rotate-90")}
            />
          </button>
        ) : null}
      </BotRevealRow>

      {!isFolded && hasChildRows ? (
        <div className="mt-0.5 flex flex-col gap-px pl-4">
          {listed.map((demand) => (
            <BotDemandRow
              key={demand.key}
              demand={demand}
              className="rounded-md py-1 pr-1.5 pl-6 hover:bg-sidebar-row-hover [&>span:first-child]:text-xs"
              onOpen={() => {
                onActivate();
                openBotDemand(environmentId, homeThreadKey, demand);
              }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const FoldedBotIdsSchema = Schema.Array(Schema.String);

export const SidebarBotsSection = memo(function SidebarBotsSection({
  environmentId,
  threadsByKey,
  projects,
  defaultProjectId,
  routeRowThreadKey,
  conversationCovered = false,
  revealActiveRow,
  onThreadActivate,
  onBotDeleted,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadsByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly defaultProjectId?: string | null;
  readonly routeRowThreadKey: string | null;
  readonly conversationCovered?: boolean;
  readonly revealActiveRow: (row: HTMLElement, threadKey: string) => (() => void) | undefined;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onBotDeleted?: (homeThreadKey: string) => void;
}) {
  const gt = useGT();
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
                return (
                  <SidebarBotEntry
                    key={bot.id}
                    environmentId={environmentId}
                    bot={bot}
                    homeThreadKey={homeThreadKey}
                    homeThread={threadsByKey.get(homeThreadKey)}
                    isHomeActive={routeRowThreadKey === homeThreadKey}
                    conversationCovered={conversationCovered}
                    isFolded={foldedBotIds.has(bot.id)}
                    onToggleFold={() =>
                      setFoldedBotIdList((prev) =>
                        prev.includes(bot.id)
                          ? prev.filter((id) => id !== bot.id)
                          : [...prev, bot.id],
                      )
                    }
                    revealActiveRow={revealActiveRow}
                    onActivate={() => onThreadActivate(homeThreadRef)}
                    onContextMenu={(event) => handleBotRowContextMenu(bot, event)}
                  />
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
