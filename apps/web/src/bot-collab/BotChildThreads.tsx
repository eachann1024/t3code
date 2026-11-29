import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { BrainIcon, ChevronDownIcon, ChevronRightIcon, HammerIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { useRightPanelStore } from "../rightPanelStore";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { formatUpkeepChangesBreakdown } from "./BotTimelineRows";
import type {
  BotCollabSnapshot,
  BotMemoryBatchRecord,
  BotRecord,
  BotTaskRecord,
  BotTimelineRecord,
} from "./types";

type Gt = ReturnType<typeof useGT>;

/** Opens one of a Bot's own threads as a tab beside the Bot's chat, which stays on screen. */
export function openBotChildThread(homeRef: ScopedThreadRef, childThreadId: string): void {
  useRightPanelStore.getState().openThread(homeRef, ThreadId.make(childThreadId));
}

export type BotChildStatusTone = "running" | "waiting" | "done" | "failed";

export function botChildTaskStatus(
  gt: Gt,
  status: BotTaskRecord["status"],
): { readonly label: string; readonly tone: BotChildStatusTone } {
  switch (status) {
    case "queued":
      return { label: gt("Queued"), tone: "waiting" };
    case "running":
      return { label: gt("Running"), tone: "running" };
    case "waiting_reply":
      return { label: gt("Waiting for a reply"), tone: "waiting" };
    case "waiting_gate":
      return { label: gt("Waiting for approval"), tone: "waiting" };
    case "stuck":
      return { label: gt("Stuck"), tone: "failed" };
    case "completed":
      return { label: gt("Done"), tone: "done" };
    case "failed":
      return { label: gt("Failed"), tone: "failed" };
    case "cancelled":
      return { label: gt("Cancelled"), tone: "waiting" };
  }
}

function upkeepRunStatus(
  gt: Gt,
  status: string,
): { readonly label: string; readonly tone: BotChildStatusTone } {
  switch (status) {
    case "running":
      return { label: gt("Running"), tone: "running" };
    case "completed":
      return { label: gt("Done"), tone: "done" };
    case "cancelled":
      return { label: gt("Stopped"), tone: "waiting" };
    default:
      return { label: gt("Failed"), tone: "failed" };
  }
}

/** The server writes upkeep results in plain English; this says them in the reader's language. */
function upkeepDetailText(gt: Gt, detail: string | null): string | null {
  switch (detail) {
    case null:
      return null;
    case "No changes needed":
      return gt("Memory is already tidy, nothing changed");
    case "Draft broke a rule, nothing changed":
      return gt("The draft broke a memory rule, nothing changed");
    case "Run failed, nothing changed":
      return gt("The run failed, nothing changed");
    case "Stopped, nothing changed":
      return gt("Stopped before finishing, nothing changed");
    case "No readable result, nothing changed":
      return gt("No readable result came back, nothing changed");
    default:
      return detail;
  }
}

/** One readable line for an upkeep run: what changed, and the first change itself. */
function describeUpkeepRun(
  gt: Gt,
  record: BotTimelineRecord | null,
  batch: BotMemoryBatchRecord | null,
): string | null {
  if (batch && batch.changes.length > 0) {
    const breakdown = formatUpkeepChangesBreakdown(batch, gt, null);
    const first = batch.changes[0]!.text.trim();
    const extra = batch.changes.length - 1;
    return extra > 0
      ? gt("{breakdown}: “{first}” and {extra} more", { breakdown, first, extra })
      : gt("{breakdown}: “{first}”", { breakdown, first });
  }
  if (record?.status === "running") return gt("Reading recent conversation and memory…");
  return upkeepDetailText(gt, record?.detail ?? null);
}

const STATUS_DOT: Record<BotChildStatusTone, string> = {
  running: "bg-info animate-pulse",
  waiting: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
};

const STATUS_TEXT: Record<BotChildStatusTone, string> = {
  running: "text-info-foreground",
  waiting: "text-warning-foreground",
  done: "text-success-foreground",
  failed: "text-destructive-foreground",
};

export function BotChildStatus(props: {
  readonly label: string;
  readonly tone: BotChildStatusTone;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-2xs font-medium",
        STATUS_TEXT[props.tone],
        props.className,
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", STATUS_DOT[props.tone])} />
      {props.label}
    </span>
  );
}

/** Who is doing a piece of work: a dispatched worker, or the Bot itself in its own chat. */
export function BotMiniTag(props: { readonly kind: "worker" | "self" | "upkeep" }) {
  const gt = useGT();
  const label =
    props.kind === "worker"
      ? gt("Worker")
      : props.kind === "self"
        ? gt("Hands-on")
        : gt("Upkeep", { $context: "tag: a Bot's memory tidying run" });
  return (
    <span
      className={cn(
        "inline-flex h-4 shrink-0 items-center rounded-full border px-1.5 text-3xs leading-none font-medium",
        props.kind === "worker"
          ? "border-info/30 bg-info/10 text-info-foreground"
          : props.kind === "self"
            ? "border-warning/30 bg-warning/10 text-warning-foreground"
            : "border-border bg-muted text-muted-foreground",
      )}
    >
      {label}
    </span>
  );
}

/**
 * A worker or upkeep thread as a short card in the Bot's chat: a title, one line of status or
 * result, and a click that opens the thread beside the chat.
 */
export function BotChildThreadCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly task: BotTaskRecord | null;
  readonly record: BotTimelineRecord | null;
  readonly batch: BotMemoryBatchRecord | null;
  readonly active: boolean;
  readonly onOpen?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const { timestampFormat } = useEnvironmentSettings(props.environmentId);
  const { task, record } = props;
  const createdAt = task?.createdAt ?? record?.createdAt ?? nowIso;
  const time = formatDayAwareTimestamp(
    createdAt,
    timestampFormat,
    Date.parse(`${nowIso}Z`),
    undefined,
    messages,
  );

  const title = task ? task.title : gt("Memory upkeep");
  const status = task
    ? botChildTaskStatus(gt, task.status)
    : upkeepRunStatus(gt, record?.status ?? "running");
  const detail = task
    ? task.status === "failed"
      ? (task.errorMessage ?? task.summary)
      : task.summary
    : describeUpkeepRun(gt, record, props.batch);
  const Icon = task ? HammerIcon : BrainIcon;

  return (
    <button
      type="button"
      disabled={!props.onOpen}
      onClick={() => props.onOpen?.(props.threadId)}
      aria-pressed={props.active}
      className={cn(
        "group/child my-1 flex w-full cursor-pointer items-start gap-2.5 rounded-xl border bg-card px-3 py-2.5 text-left text-xs outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default",
        props.active ? "border-ring/50 bg-accent/40" : "border-border",
      )}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-foreground">{title}</span>
          <BotMiniTag kind={task ? "worker" : "upkeep"} />
        </span>
        {detail ? <span className="line-clamp-2 text-muted-foreground">{detail}</span> : null}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <BotChildStatus label={status.label} tone={status.tone} />
        <span className="text-2xs text-muted-foreground tabular-nums">{time}</span>
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/child:translate-x-0.5"
      />
    </button>
  );
}

/**
 * The readable side of a memory upkeep thread: each run's result in words, newest first. The raw
 * conversation, a JSON draft, stays behind a toggle.
 */
export function BotUpkeepRunsSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly threadId: string;
  readonly snapshot: BotCollabSnapshot;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const { timestampFormat } = useEnvironmentSettings(props.environmentId);
  const batchById = new Map((props.snapshot.memoryBatches ?? []).map((batch) => [batch.id, batch]));
  const runs = (props.snapshot.timelineRecords ?? [])
    .filter((record) => record.kind === "upkeep_run" && record.relatedThreadId === props.threadId)
    .toReversed();
  // Runs from before the run rows existed still left their memory batches.
  const legacyBatches =
    runs.length > 0
      ? []
      : (props.snapshot.memoryBatches ?? []).filter(
          (batch) => batch.botId === props.bot.id && batch.source === "upkeep",
        );
  const entries: Array<{
    readonly id: string;
    readonly createdAt: string;
    readonly record: BotTimelineRecord | null;
    readonly batch: BotMemoryBatchRecord | null;
  }> = [
    ...runs.map((record) => ({
      id: record.id,
      createdAt: record.createdAt,
      record,
      batch: (record.relatedBatchId ? batchById.get(record.relatedBatchId) : null) ?? null,
    })),
    ...legacyBatches.map((batch) => ({
      id: batch.id,
      createdAt: batch.createdAt,
      record: null,
      batch,
    })),
  ];

  if (entries.length === 0) {
    return (
      <p className="px-3 py-3 text-xs text-muted-foreground">
        {gt("No readable results yet. The raw conversation is below.")}
      </p>
    );
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-3">
      {entries.map((entry) => {
        const status = entry.record
          ? upkeepRunStatus(gt, entry.record.status)
          : { label: gt("Done"), tone: "done" as const };
        const time = formatDayAwareTimestamp(
          entry.createdAt,
          timestampFormat,
          Date.parse(`${nowIso}Z`),
          undefined,
          messages,
        );
        const changes = entry.batch?.changes ?? [];
        const undone = entry.batch?.undoneByBatchId != null;
        return (
          <li
            key={entry.id}
            className="rounded-xl border border-border bg-card px-3 py-2.5 text-xs"
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {changes.length > 0
                  ? gt(
                      "{count, plural, one {{count} memory change} other {{count} memory changes}}",
                      {
                        count: changes.length,
                      },
                    )
                  : (upkeepDetailText(gt, entry.record?.detail ?? null) ?? gt("Memory upkeep"))}
                {undone ? ` · ${gt("Undone")}` : ""}
              </span>
              <BotChildStatus label={status.label} tone={status.tone} />
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{time}</span>
            </div>
            {changes.length > 0 ? (
              <ul className="mt-2 flex list-none flex-col gap-1.5 p-0">
                {changes.map((change) => (
                  <li key={`${change.op}:${change.lineId}`} className="flex items-start gap-2">
                    <span className="mt-px shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                      {upkeepOpLabel(gt, change.op)}
                    </span>
                    <span className={cn("min-w-0 text-foreground/90", undone && "line-through")}>
                      {change.text}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function upkeepOpLabel(gt: Gt, op: BotMemoryBatchRecord["changes"][number]["op"]): string {
  switch (op) {
    case "add":
      return gt("Added", { $context: "memory change" });
    case "edit":
      return gt("Edited", { $context: "memory change" });
    case "merge":
      return gt("Merged", { $context: "memory change" });
    case "move_to_topic":
      return gt("Filed to topic", { $context: "memory change" });
    case "archive":
      return gt("Archived", { $context: "memory change" });
    case "forget":
      return gt("Forgotten", { $context: "memory change" });
    case "restore":
      return gt("Restored", { $context: "memory change" });
  }
}

/** A collapsible heading over the raw conversation of a machine-run thread. */
export function BotRawThreadToggle(props: {
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-expanded={props.open}
      onClick={props.onToggle}
      className="flex h-8 w-full shrink-0 cursor-pointer items-center gap-1.5 border-t border-border px-3 text-2xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <ChevronDownIcon
        aria-hidden="true"
        className={cn("size-3 transition-transform", !props.open && "-rotate-90")}
      />
      {props.open ? gt("Hide raw conversation") : gt("Show raw conversation")}
    </button>
  );
}

export function useRawThreadToggle(): readonly [boolean, () => void] {
  const [open, setOpen] = useState(false);
  return [open, () => setOpen((value) => !value)] as const;
}
