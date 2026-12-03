import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  CheckCircle2Icon,
  ListTodoIcon,
  Loader2Icon,
  MessageSquareTextIcon,
  SendHorizontalIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { cn } from "../lib/utils";
import { type BotQuickAskMode, useRightPanelStore } from "../rightPanelStore";
import { useThreadShell } from "../state/entities";
import { runBotQuickAsk, triggerBotWrapUp, useBotCollabState } from "./botCollabClient";
import { openBotDemand } from "./BotDemandCard";
import { botLiveStateLabel, botPublicStatusLabel } from "./botStatusWords";
import { useBotDemands } from "./useBotDemands";

interface BotQuickAskEntry {
  readonly id: string;
  readonly prompt: string;
  readonly status: "loading" | "done" | "error";
  readonly answer: string | null;
  readonly error: string | null;
  readonly snapshotAt: string | null;
  readonly summarySynced: boolean;
  readonly modelLabel: string | null;
}

interface BotQuickAskSessionState {
  readonly entries: ReadonlyArray<BotQuickAskEntry>;
  readonly latestSnapshotAt: string | null;
  readonly focusNonce: number;
}

const EMPTY_SESSION: BotQuickAskSessionState = {
  entries: [],
  latestSnapshotAt: null,
  focusNonce: 0,
};

const sessions = new Map<string, BotQuickAskSessionState>();
const listeners = new Map<string, Set<() => void>>();
const MAX_CACHED_SESSIONS = 24;
const MAX_RECENT_ANSWERS = 40;

function quickAskSessionKey(environmentId: EnvironmentId, botId: string): string {
  return JSON.stringify([environmentId, botId]);
}

function trimSessions(recentKey?: string): void {
  for (const [key, session] of sessions) {
    if (sessions.size <= MAX_CACHED_SESSIONS) break;
    if (
      key === recentKey ||
      listeners.has(key) ||
      session.entries.some((entry) => entry.status === "loading")
    )
      continue;
    sessions.delete(key);
  }
}

function getSession(botId: string): BotQuickAskSessionState {
  return sessions.get(botId) ?? EMPTY_SESSION;
}

function emitSession(key: string, next: BotQuickAskSessionState): void {
  const recent = new Array<BotQuickAskEntry>();
  let settled = 0;
  for (const entry of next.entries.toReversed()) {
    if (entry.status === "loading") {
      recent.push(entry);
    } else if (settled < MAX_RECENT_ANSWERS) {
      recent.push(entry);
      settled += 1;
    }
  }
  sessions.delete(key);
  sessions.set(key, { ...next, entries: recent.reverse() });
  trimSessions(key);
  const set = listeners.get(key);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

function subscribeSession(botId: string, listener: () => void): () => void {
  let set = listeners.get(botId);
  if (!set) {
    set = new Set();
    listeners.set(botId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      listeners.delete(botId);
      trimSessions();
    }
  };
}

export function requestBotQuickAskFocus(environmentId: EnvironmentId, botId: string): void {
  const key = quickAskSessionKey(environmentId, botId);
  const current = getSession(key);
  emitSession(key, {
    ...current,
    focusNonce: current.focusNonce + 1,
  });
}

export async function submitBotQuickAsk(
  environmentId: EnvironmentId,
  botId: string,
  rawPrompt: string,
): Promise<void> {
  const prompt = rawPrompt.trim();
  if (!prompt) return;
  const entryId = `qa:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const key = quickAskSessionKey(environmentId, botId);
  const current = getSession(key);
  if (current.entries.some((entry) => entry.status === "loading" && entry.prompt === prompt))
    return;
  emitSession(key, {
    ...current,
    entries: [
      ...current.entries,
      {
        id: entryId,
        prompt,
        status: "loading",
        answer: null,
        error: null,
        snapshotAt: null,
        summarySynced: false,
        modelLabel: null,
      },
    ],
  });
  try {
    const result = await runBotQuickAsk(environmentId, { botId, prompt });
    const latest = getSession(key);
    const nextLatestSnapshotAt =
      !latest.latestSnapshotAt || result.snapshotAt > latest.latestSnapshotAt
        ? result.snapshotAt
        : latest.latestSnapshotAt;
    emitSession(key, {
      ...latest,
      latestSnapshotAt: nextLatestSnapshotAt,
      entries: latest.entries.map((entry) =>
        entry.id === entryId
          ? {
              ...entry,
              status: "done",
              answer: result.answer,
              snapshotAt: result.snapshotAt,
              summarySynced: result.summarySynced,
              modelLabel: result.modelLabel,
            }
          : entry,
      ),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const latest = getSession(key);
    emitSession(key, {
      ...latest,
      entries: latest.entries.map((entry) =>
        entry.id === entryId
          ? {
              ...entry,
              status: "error",
              error: message,
            }
          : entry,
      ),
    });
  }
}

function useBotQuickAskSession(key: string): BotQuickAskSessionState {
  return useSyncExternalStore(
    (listener) => subscribeSession(key, listener),
    () => getSession(key),
    () => EMPTY_SESSION,
  );
}

function formatShortTime(iso: string | null): string {
  if (iso === null) return "--:--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function BotQuickAskPane(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly botId: string;
  readonly mode: BotQuickAskMode;
  readonly onClose: () => void;
}) {
  const { environmentId, threadRef, botId, mode, onClose } = props;
  const gt = useGT();
  const { snapshot, connected, error } = useBotCollabState(environmentId);
  const bot =
    snapshot.bots?.find((entry) => entry.id === botId && entry.deletedAt === null) ?? null;
  const canAsk = bot !== null;
  const demands = useBotDemands(environmentId, bot);
  const sessionKey = quickAskSessionKey(environmentId, botId);
  const session = useBotQuickAskSession(sessionKey);
  const homeThread = useThreadShell(threadRef);
  const [draft, setDraft] = useState("");
  const [wrapUpBusy, setWrapUpBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const botRuns = bot
    ? snapshot.runs.filter((run) => run.coordinatorThreadId === bot.homeThreadId)
    : [];
  const botRunIds = new Set(botRuns.map((run) => run.id));
  const activeRun = botRuns.find((run) => run.status === "active");
  const botTasks = snapshot.tasks.filter((task) => botRunIds.has(task.runId));
  const activeTasks = botTasks.filter(
    (task) =>
      task.status === "running" ||
      task.status === "queued" ||
      task.status === "waiting_reply" ||
      task.status === "waiting_gate" ||
      task.status === "stuck",
  );
  const recentTasks = botTasks
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 20);
  const openQuestions = snapshot.questions.filter(
    (question) => botRunIds.has(question.runId) && question.status === "pending",
  );
  const openGates = snapshot.gates.filter(
    (gate) => botRunIds.has(gate.runId) && gate.status === "pending",
  );
  const openItems = demands.all.filter((demand) => demand.status !== "accepted");
  const liveState = bot?.paused
    ? "paused"
    : openItems.some((demand) => demand.status === "needs_you")
      ? "needs_you"
      : threadRuntimeIsActive(homeThread?.runtime) || activeRun || activeTasks.length > 0
        ? "working"
        : "idle";
  const homeThreadKey = bot
    ? scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(bot.homeThreadId)))
    : null;

  const snapshotTime = formatShortTime(session.latestSnapshotAt);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the quick-ask DOM input when /ask opens without a prompt
  useEffect(() => {
    if (canAsk && mode === "ask" && session.focusNonce > 0 && inputRef.current) {
      inputRef.current.focus();
      emitSession(sessionKey, { ...getSession(sessionKey), focusNonce: 0 });
    }
  }, [canAsk, mode, session.focusNonce, sessionKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the quick-ask DOM list to the newest answer
  useEffect(() => {
    if (mode === "ask" && session.entries.length > 0) {
      scrollEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [mode, session.entries.length]);

  const setMode = (nextMode: BotQuickAskMode) => {
    useRightPanelStore.getState().openBotQuickAsk(threadRef, botId, nextMode);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (bot === null || !trimmed) return;
    setDraft("");
    void submitBotQuickAsk(environmentId, botId, trimmed);
  };

  const handleWrapUp = async () => {
    if (wrapUpBusy) return;
    setWrapUpBusy(true);
    try {
      const result = await triggerBotWrapUp(environmentId, { botId });
      toastManager.add({
        type: result.status === "triggered" ? "success" : "info",
        title:
          result.status === "triggered"
            ? gt("Wrap-up started")
            : result.status === "busy"
              ? gt("Bot is busy")
              : result.status === "already_ready"
                ? gt("Wrap-up already ready")
                : gt("Nothing to wrap up"),
        description: result.detail,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Wrap-up failed"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setWrapUpBusy(false);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-foreground">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-xs font-medium">{gt("Ask aside")}</span>
          {session.latestSnapshotAt !== null ? (
            <span className="truncate rounded-full border border-border bg-muted/40 px-2 py-0.5 text-2xs text-muted-foreground">
              {gt("Snapshot {time} · Read-only · Summary syncs to main chat", {
                time: snapshotTime,
              })}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt("Close")}
          onClick={onClose}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>

      <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
        <Button
          type="button"
          size="xs"
          variant={mode === "ask" ? "secondary" : "ghost"}
          onClick={() => setMode("ask")}
        >
          <MessageSquareTextIcon className="size-3" />
          {gt("Ask")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={mode === "status" ? "secondary" : "ghost"}
          onClick={() => setMode("status")}
        >
          <ActivityIcon className="size-3" />
          {gt("Status")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={mode === "items" ? "secondary" : "ghost"}
          onClick={() => setMode("items")}
        >
          <ListTodoIcon className="size-3" />
          {gt("Items")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={mode === "workers" ? "secondary" : "ghost"}
          onClick={() => setMode("workers")}
        >
          <UsersIcon className="size-3" />
          {gt("Workers")}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {bot === null ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            {connected
              ? gt("This Bot is no longer here.")
              : error
                ? gt("Could not load this Bot.")
                : gt("Loading this Bot.")}
          </p>
        ) : mode === "status" ? (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-border bg-background/60 p-2.5">
                <div className="text-2xs text-muted-foreground">{gt("Bot state")}</div>
                <div className="mt-1 text-sm font-medium">{botLiveStateLabel(gt, liveState)}</div>
              </div>
              <div className="rounded-lg border border-border bg-background/60 p-2.5">
                <div className="text-2xs text-muted-foreground">{gt("Active items")}</div>
                <div className="mt-1 text-sm font-medium">{openItems.length}</div>
              </div>
              <div className="rounded-lg border border-border bg-background/60 p-2.5">
                <div className="text-2xs text-muted-foreground">{gt("Active workers")}</div>
                <div className="mt-1 text-sm font-medium">{activeTasks.length}</div>
              </div>
              <div className="rounded-lg border border-border bg-background/60 p-2.5">
                <div className="text-2xs text-muted-foreground">
                  {gt("Pending questions / gates")}
                </div>
                <div className="mt-1 text-sm font-medium">
                  {openQuestions.length} / {openGates.length}
                </div>
              </div>
            </div>
            <div className="flex items-center justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={wrapUpBusy}
                onClick={() => void handleWrapUp()}
              >
                {wrapUpBusy ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
                {gt("Wrap up now")}
              </Button>
            </div>
          </div>
        ) : mode === "items" ? (
          <div className="flex flex-col gap-1.5">
            {openItems.length === 0 ? (
              <div className="rounded-lg border border-border bg-background/40 px-3 py-6 text-center text-xs text-muted-foreground">
                {gt("No active items")}
              </div>
            ) : (
              openItems.map((demand) => (
                <button
                  key={demand.key}
                  type="button"
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left transition-colors hover:bg-accent/50"
                  onClick={() => {
                    if (homeThreadKey) openBotDemand(environmentId, homeThreadKey, demand);
                  }}
                >
                  <span className="truncate text-xs font-medium">{demand.title}</span>
                  <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-3xs text-muted-foreground">
                    {botPublicStatusLabel(gt, demand.status)}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : mode === "workers" ? (
          <div className="flex flex-col gap-1.5">
            {recentTasks.length === 0 ? (
              <div className="rounded-lg border border-border bg-background/40 px-3 py-6 text-center text-xs text-muted-foreground">
                {gt("No worker tasks")}
              </div>
            ) : (
              recentTasks.map((task) => {
                const canOpenThread = Boolean(task.workerThreadId);
                return (
                  <button
                    key={task.id}
                    type="button"
                    disabled={!canOpenThread}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left transition-colors",
                      canOpenThread ? "hover:bg-accent/50" : "opacity-60",
                    )}
                    onClick={() => {
                      if (!task.workerThreadId) return;
                      useRightPanelStore
                        .getState()
                        .openThread(threadRef, task.workerThreadId as ThreadId, true);
                    }}
                  >
                    <span className="truncate text-xs font-medium">{task.title}</span>
                    <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-3xs text-muted-foreground">
                      {task.status}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {session.entries.length === 0 ? (
              <div className="rounded-lg border border-border bg-background/40 px-3 py-6 text-center text-xs text-muted-foreground">
                {gt("Ask a read-only question without interrupting the main chat.")}
              </div>
            ) : (
              session.entries.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3"
                >
                  <div className="text-xs font-medium text-foreground">{entry.prompt}</div>
                  {entry.status === "loading" ? (
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Loader2Icon className="size-3.5 animate-spin" />
                      {gt("Thinking...")}
                    </div>
                  ) : entry.status === "error" ? (
                    <div className="text-xs text-destructive">{entry.error}</div>
                  ) : (
                    <>
                      <div className="whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">
                        {entry.answer}
                      </div>
                      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-2xs text-muted-foreground">
                        <span>{formatShortTime(entry.snapshotAt)}</span>
                        {entry.summarySynced ? (
                          <span className="inline-flex items-center gap-1">
                            <CheckCircle2Icon className="size-3" />
                            {gt("Synced to main chat")}
                          </span>
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              ))
            )}
            <div ref={scrollEndRef} />
          </div>
        )}
      </div>

      {mode === "ask" && bot !== null ? (
        <form
          onSubmit={handleSubmit}
          className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2"
        >
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={gt("Ask aside...")}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
          />
          <Button
            type="submit"
            size="icon-sm"
            variant="secondary"
            disabled={draft.trim().length === 0}
            aria-label={gt("Send")}
          >
            <SendHorizontalIcon className="size-3.5" />
          </Button>
        </form>
      ) : null}
    </div>
  );
}
