import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { useRightPanelStore } from "../rightPanelStore";
import { formatDayAwareTimestamp } from "../timestampFormat";
import type {
  BotCollabSnapshot,
  BotMemoryBatchRecord,
  BotRecord,
  BotTimelineRecord,
} from "./types";

type Gt = ReturnType<typeof useGT>;
type UpkeepTone = "running" | "waiting" | "done" | "failed";

/** Opens one of a Bot's own threads as a tab beside the Bot's chat, which stays on screen. */
export function openBotChildThread(homeRef: ScopedThreadRef, childThreadId: string): void {
  useRightPanelStore.getState().openThread(homeRef, ThreadId.make(childThreadId), true);
}

function upkeepRunStatus(
  gt: Gt,
  status: string,
): { readonly label: string; readonly tone: UpkeepTone } {
  switch (status) {
    case "running":
      return { label: gt("Working", { $context: "Bot status: busy right now" }), tone: "running" };
    case "completed":
      return { label: gt("Done", { $context: "Bot status: finished" }), tone: "done" };
    case "cancelled":
      return { label: gt("Stopped"), tone: "waiting" };
    default:
      return { label: gt("Problem", { $context: "Bot status: failed or stuck" }), tone: "failed" };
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

const STATUS_DOT: Record<UpkeepTone, string> = {
  running: "bg-info animate-pulse",
  waiting: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
};

const STATUS_TEXT: Record<UpkeepTone, string> = {
  running: "text-info-foreground",
  waiting: "text-warning-foreground",
  done: "text-success-foreground",
  failed: "text-destructive-foreground",
};

function BotChildStatus(props: {
  readonly label: string;
  readonly tone: UpkeepTone;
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

/** Marks a thread as one of the Bot's memory tidying runs. */
export function BotUpkeepTag() {
  const gt = useGT();
  return (
    <span className="inline-flex h-4 shrink-0 items-center rounded-full border border-border bg-muted px-1.5 text-3xs leading-none font-medium text-muted-foreground">
      {gt("Upkeep", { $context: "tag: a Bot's memory tidying run" })}
    </span>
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
        const status = upkeepRunStatus(gt, entry.record?.status ?? "completed");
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
