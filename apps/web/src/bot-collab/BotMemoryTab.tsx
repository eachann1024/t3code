import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { dateLocale, formatDayAwareTimestamp, parseTimestampDate } from "../timestampFormat";
import {
  addBotMemoryLine,
  editBotMemoryLine,
  forgetBotMemoryLine,
  restoreBotMemoryLine,
  undoBotMemoryBatch,
} from "./botCollabClient";
import { formatUpkeepChangesBreakdown } from "./BotTimelineRows";
import type { BotMemoryBatchRecord, BotMemoryLineRecord } from "./types";

type MemoryFilter = "always" | "topic" | "archived";

const ROW_ACTION_CLASSNAME =
  "cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const FILTER_TAB_CLASSNAME =
  "cursor-pointer rounded-lg px-3 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function formatShortMemoryDate(
  dateStr: string | null,
  createdAt: string,
  gt: ReturnType<typeof useGT>,
  nowMs: number,
): string {
  const sourceIso = dateStr ? `${dateStr}T12:00:00` : createdAt;
  const parsed = parseTimestampDate(sourceIso) ?? parseTimestampDate(createdAt);
  if (!parsed) return "";
  const nowDate = new Date(nowMs);
  if (
    parsed.getFullYear() === nowDate.getFullYear() &&
    parsed.getMonth() === nowDate.getMonth() &&
    parsed.getDate() === nowDate.getDate()
  ) {
    return gt("Today");
  }
  const sameYear = parsed.getFullYear() === nowDate.getFullYear();
  return new Intl.DateTimeFormat(dateLocale(), {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(parsed);
}

function lineSubtitle(
  gt: ReturnType<typeof useGT>,
  line: BotMemoryLineRecord,
  topicCounts: ReadonlyMap<string, number>,
  nowMs: number,
): string {
  const dateLabel = formatShortMemoryDate(line.date, line.createdAt, gt, nowMs);
  let origin: string;
  if (line.source === "topic_pointer" && line.topic) {
    const count = topicCounts.get(line.topic) ?? 0;
    origin = gt("Filed to topic, {count, plural, one {{count} line} other {{count} lines}}", {
      count,
    });
  } else if (line.source === "chat") {
    origin = gt("Said in chat");
  } else if (line.source === "manual") {
    origin = gt("You added here");
  } else if (line.source === "default") {
    origin = gt("Default rule");
  } else if (line.source === "learned") {
    origin = gt("Lesson it noted");
  } else {
    origin = gt("Saved during upkeep");
  }
  return dateLabel ? gt("{date} · {origin}", { date: dateLabel, origin }) : origin;
}

export function BotMemoryTab({
  environmentId,
  botId,
  lines,
  batches,
  onOpenDiffBatch,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  readonly batches: ReadonlyArray<BotMemoryBatchRecord>;
  readonly onOpenDiffBatch: (batch: BotMemoryBatchRecord) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(`${nowIso}Z`);
  const { timestampFormat } = useEnvironmentSettings(environmentId);

  const [filter, setFilter] = useState<MemoryFilter>("always");
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [newText, setNewText] = useState("");
  const [busy, setBusy] = useState(false);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editBaseUpdatedAt, setEditBaseUpdatedAt] = useState<string | undefined>(undefined);
  const [showAllHistory, setShowAllHistory] = useState(false);

  const alwaysLines = lines.filter((line) => line.kind === "always");
  const topicLines = lines.filter((line) => line.kind === "topic");
  const archivedLines = lines.filter((line) => line.kind === "archived");

  const topicCounts = new Map<string, number>();
  const topicTitles = new Map<string, string>();
  for (const line of topicLines) {
    if (!line.topic) continue;
    topicCounts.set(line.topic, (topicCounts.get(line.topic) ?? 0) + 1);
    if (line.topicTitle && !topicTitles.has(line.topic)) {
      topicTitles.set(line.topic, line.topicTitle);
    }
  }
  for (const line of alwaysLines) {
    if (line.source === "topic_pointer" && line.topic && !topicCounts.has(line.topic)) {
      topicCounts.set(line.topic, 0);
      if (line.topicTitle) topicTitles.set(line.topic, line.topicTitle);
    }
  }
  const topicNames = [...topicCounts.keys()];
  const activeTopic =
    selectedTopic && topicCounts.has(selectedTopic) ? selectedTopic : (topicNames[0] ?? null);
  const visibleTopicLines =
    activeTopic === null ? [] : topicLines.filter((line) => line.topic === activeTopic);

  const nonUndoBatches = batches.filter((batch) => batch.source !== "undo");
  const visibleBatches = showAllHistory ? nonUndoBatches : nonUndoBatches.slice(0, 2);

  const handleAdd = async () => {
    const trimmed = newText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await addBotMemoryLine(environmentId, {
        botId,
        text: trimmed,
        ...(filter === "topic" && activeTopic
          ? { topic: activeTopic, topicTitle: topicTitles.get(activeTopic) ?? activeTopic }
          : {}),
      });
      setNewText("");
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toastManager.add({
        type: "error",
        title: gt("Could not save memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleSaveEdit = async (line: BotMemoryLineRecord) => {
    const trimmed = editDraft.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await editBotMemoryLine(environmentId, {
        botId,
        lineId: line.id,
        text: trimmed,
        ...(editBaseUpdatedAt === undefined ? {} : { expectedUpdatedAt: editBaseUpdatedAt }),
        topic: line.topic,
        topicTitle: line.topicTitle,
      });
      setEditingLineId(null);
      setEditDraft("");
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toastManager.add({
        type: "error",
        title: gt("Could not update memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleForget = async (lineId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await forgetBotMemoryLine(environmentId, { botId, lineId });
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toastManager.add({
        type: "error",
        title: gt("Could not forget memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleRestore = async (lineId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await restoreBotMemoryLine(environmentId, { botId, lineId });
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toastManager.add({
        type: "error",
        title: gt("Could not restore memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleUndoBatch = async (batchId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await undoBotMemoryBatch(environmentId, { botId, batchId });
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toastManager.add({
        type: "error",
        title: gt("Could not undo memory change"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const renderLineList = (list: ReadonlyArray<BotMemoryLineRecord>, isArchived = false) => {
    if (list.length === 0) {
      return (
        <div className="rounded-xl bg-muted/35 px-3 py-5 text-center text-xs text-muted-foreground">
          {isArchived
            ? gt("No archived lines.")
            : filter === "topic"
              ? gt("No lines in this topic yet.")
              : gt("Nothing carried yet.")}
        </div>
      );
    }

    return (
      <ul className="m-0 flex list-none flex-col divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/35 p-0 text-xs">
        {list.map((line) => {
          const isEditing = editingLineId === line.id;
          const isPointer = line.source === "topic_pointer" && line.topic !== null;
          return (
            <li
              key={line.id}
              className="group/mem-row flex items-center gap-2.5 px-3.5 py-2.5 [contain-intrinsic-block-size:auto_52px] [content-visibility:auto]"
            >
              {isEditing ? (
                <div className="flex flex-1 items-center gap-2">
                  <Input
                    autoFocus
                    size="compact"
                    value={editDraft}
                    onChange={(event) => setEditDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleSaveEdit(line);
                      } else if (event.key === "Escape") {
                        setEditingLineId(null);
                        setEditDraft("");
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="compact"
                    disabled={!editDraft.trim() || busy}
                    onClick={() => void handleSaveEdit(line)}
                  >
                    {gt("Save")}
                  </Button>
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    onClick={() => {
                      setEditingLineId(null);
                      setEditDraft("");
                    }}
                  >
                    {gt("Cancel")}
                  </Button>
                </div>
              ) : (
                <>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-foreground">
                      {line.protectedRule || line.date === null ? (
                        <span className="mr-1.5 rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                          {gt("Rule")}
                        </span>
                      ) : null}
                      {line.text}
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      {isArchived
                        ? line.archiveReason
                          ? gt("{date} · {reason}", {
                              date: formatShortMemoryDate(
                                line.archivedAt ?? line.date,
                                line.createdAt,
                                gt,
                                nowMs,
                              ),
                              reason: line.archiveReason,
                            })
                          : formatShortMemoryDate(
                              line.archivedAt ?? line.date,
                              line.createdAt,
                              gt,
                              nowMs,
                            )
                        : lineSubtitle(gt, line, topicCounts, nowMs)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover/mem-row:opacity-100 sm:group-focus-within/mem-row:opacity-100 pointer-coarse:opacity-100">
                    {isArchived ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRestore(line.id)}
                        className={ROW_ACTION_CLASSNAME}
                      >
                        {gt("Restore")}
                      </button>
                    ) : isPointer ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTopic(line.topic);
                          setFilter("topic");
                        }}
                        className={ROW_ACTION_CLASSNAME}
                      >
                        {gt("Open")}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setEditingLineId(line.id);
                            setEditDraft(line.text);
                            setEditBaseUpdatedAt(line.updatedAt);
                          }}
                          className={ROW_ACTION_CLASSNAME}
                        >
                          {gt("Edit")}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleForget(line.id)}
                          className={cn(
                            ROW_ACTION_CLASSNAME,
                            "text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
                          )}
                        >
                          {gt("Forget", { $context: "memory" })}
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-1.5 rounded-xl border border-input bg-muted/30 px-1.5 py-1">
        <label htmlFor="bot-memory-add" className="sr-only">
          {gt("Add a memory")}
        </label>
        <Input
          id="bot-memory-add"
          unstyled
          className="flex-1"
          value={newText}
          onChange={(event) => setNewText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void handleAdd();
            }
          }}
          placeholder={gt("Tell it something to carry long term…")}
        />
        <Button
          type="button"
          size="sm"
          disabled={!newText.trim() || busy}
          onClick={() => void handleAdd()}
        >
          {gt("Remember")}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center gap-0.5 rounded-xl bg-muted/45 p-1">
          {(
            [
              ["always", gt("Always carried · {count}", { count: alwaysLines.length })],
              ["topic", gt("Topics · {count}", { count: topicNames.length })],
              ["archived", gt("Archived · {count}", { count: archivedLines.length })],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={cn(
                FILTER_TAB_CLASSNAME,
                filter === value
                  ? "rounded-lg bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {nonUndoBatches.length > 0 ? (
          <Button
            type="button"
            variant={showAllHistory ? "secondary" : "ghost-muted"}
            size="compact"
            aria-pressed={showAllHistory}
            onClick={() => setShowAllHistory((value) => !value)}
            className="ml-auto"
          >
            {gt("Change history")}
          </Button>
        ) : null}
      </div>

      {filter === "topic" && topicNames.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {topicNames.map((slug) => {
            const label = topicTitles.get(slug) ?? slug;
            const count = topicCounts.get(slug) ?? 0;
            const active = slug === activeTopic;
            return (
              <button
                key={slug}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedTopic(slug)}
                className={cn(
                  "cursor-pointer rounded-lg px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "bg-primary/14 font-medium text-foreground"
                    : "bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {gt("{topic} ({count})", { topic: label, count })}
              </button>
            );
          })}
        </div>
      ) : null}

      {filter === "always"
        ? renderLineList(alwaysLines)
        : filter === "topic"
          ? renderLineList(visibleTopicLines)
          : renderLineList(archivedLines, true)}

      {visibleBatches.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-semibold text-muted-foreground">{gt("Recent changes")}</h2>
          {visibleBatches.map((batch) => {
            const when = formatDayAwareTimestamp(
              batch.createdAt,
              timestampFormat,
              nowMs,
              undefined,
              messages,
            );
            const isUndone = batch.undoneByBatchId !== null;
            const titleText =
              batch.source === "upkeep"
                ? gt("{when} tidy: {summary}", {
                    when,
                    summary: formatUpkeepChangesBreakdown(batch, gt, batch.summary),
                  })
                : gt("{when}: {summary}", { when, summary: batch.summary });
            const subNote = isUndone
              ? gt("Undone")
              : batch.changes.some((c) => c.op === "forget" || c.op === "archive")
                ? gt("Moved to archive")
                : null;
            return (
              <div
                key={batch.id}
                className="flex items-center gap-2.5 rounded-xl bg-muted/35 px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      "text-foreground",
                      isUndone && "text-muted-foreground line-through",
                    )}
                  >
                    {titleText}
                  </div>
                  {subNote ? <div className="text-2xs text-muted-foreground">{subNote}</div> : null}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  onClick={() => onOpenDiffBatch(batch)}
                >
                  {gt("View")}
                </Button>
                {!isUndone ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    disabled={busy}
                    onClick={() => void handleUndoBatch(batch.id)}
                  >
                    {gt("Undo")}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
