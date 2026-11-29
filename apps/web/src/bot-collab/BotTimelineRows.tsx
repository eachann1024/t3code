import {
  AlignLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FoldVerticalIcon,
  LockIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";
import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { editBotMemoryLine, restoreBotMemoryLine } from "./botCollabClient";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { BotAvatar } from "./BotAvatar";
import type {
  BotMemoryBatchRecord,
  BotMemoryChangeItem,
  BotMemoryLineRecord,
  BotPeerRequestRecord,
  BotRecord,
  BotTaskRecord,
  BotTimelineRecord,
} from "./types";

function parseVaultSecretName(detail: string | null): string | null {
  if (!detail) return null;
  const match = /^Used saved vault secret "(.+)"$/i.exec(detail.trim());
  return match?.[1] ?? null;
}

export function BotPatrolDividerRow({
  environmentId,
  record,
}: {
  readonly environmentId: EnvironmentId;
  readonly record: BotTimelineRecord;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const time = formatDayAwareTimestamp(
    record.createdAt,
    timestampFormat,
    nowMs,
    undefined,
    messages,
  );

  let label: string;
  if (record.status === "running") {
    label = gt("Patrol · {time} · Looking around…", { time });
  } else if (record.status === "failed") {
    label = gt("Patrol · {time} · Could not complete", { time });
  } else if (record.lookedAt !== null && record.found !== null) {
    const checked = gt("{count, plural, one {{count} place} other {{count} places}}", {
      count: record.lookedAt,
    });
    const found = gt("{count, plural, one {{count} item} other {{count} items}}", {
      count: record.found,
    });
    label = gt("Patrol · {time} · Checked {checked}, found {found}", { time, checked, found });
  } else {
    label = gt("Patrol · {time}", { time });
  }

  return (
    <div className="my-2 flex items-center gap-2.5 text-xs text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="shrink-0">{label}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}

export function BotQuietGroupRow({
  environmentId,
  botName,
  records,
  tasksById,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly records: ReadonlyArray<BotTimelineRecord>;
  readonly tasksById: ReadonlyMap<string, BotTaskRecord>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const { timestampFormat } = useEnvironmentSettings(environmentId);

  return (
    <div className="my-1.5 flex flex-col overflow-hidden rounded-xl border border-border bg-card text-xs">
      {records.map((record) => {
        const time = formatDayAwareTimestamp(
          record.createdAt,
          timestampFormat,
          nowMs,
          undefined,
          messages,
        );

        if (record.kind === "vault_secret") {
          const secretName = parseVaultSecretName(record.detail);
          const copy = secretName
            ? gt('Used saved vault secret "{name}"', { name: secretName })
            : (record.detail ?? record.title);
          return (
            <div
              key={record.id}
              className="flex items-center gap-2.5 border-b border-border px-3 py-2.5 text-foreground/85 last:border-b-0"
            >
              <LockIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">{copy}</span>
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{time}</span>
            </div>
          );
        }

        const taskTitle =
          (record.relatedTaskId ? tasksById.get(record.relatedTaskId)?.title : undefined) ??
          record.title;
        const metaNote = record.noActionNeeded ? gt("{time} · no action needed", { time }) : time;

        if (record.kind === "worker_qa") {
          return (
            <div
              key={record.id}
              className="flex items-start gap-2.5 border-b border-border px-3 py-2.5 last:border-b-0"
            >
              <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" />
              <div className="min-w-0 flex-1 leading-relaxed">
                <div className="text-foreground">
                  <span className="font-semibold">
                    {gt('Worker "{title}" asked:', { title: taskTitle })}
                  </span>{" "}
                  <span>{record.detail ?? ""}</span>
                </div>
                <div className="text-muted-foreground">
                  {record.status === "pending" ? (
                    <span>{gt("{botName} is answering…", { botName })}</span>
                  ) : (
                    <>
                      <span className="font-semibold text-foreground/85">
                        {gt("{botName} answered:", { botName })}
                      </span>{" "}
                      <span>{record.secondaryDetail ?? ""}</span>
                    </>
                  )}
                </div>
              </div>
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                {metaNote}
              </span>
            </div>
          );
        }

        // worker_gate
        const gatePrompt =
          record.detail && record.detail !== record.title ? record.detail : record.title;
        const extraDecisionNote =
          record.secondaryDetail &&
          record.secondaryDetail.trim().toLowerCase() !== "approved" &&
          record.secondaryDetail.trim().toLowerCase() !== "rejected"
            ? record.secondaryDetail.trim()
            : null;
        return (
          <div
            key={record.id}
            className="flex items-start gap-2.5 border-b border-border px-3 py-2.5 last:border-b-0"
          >
            <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" />
            <div className="min-w-0 flex-1 leading-relaxed">
              <div className="text-foreground">
                <span className="font-semibold">
                  {gt('Worker "{title}" requested:', { title: taskTitle })}
                </span>{" "}
                <span>{gatePrompt}</span>
              </div>
              <div className="text-muted-foreground">
                {record.status === "pending" ? (
                  <span>{gt("{botName} is reviewing…", { botName })}</span>
                ) : record.status === "rejected" ? (
                  <>
                    <span className="font-semibold text-foreground/85">
                      {gt("{botName} declined.", { botName })}
                    </span>
                    {extraDecisionNote ? <span> {extraDecisionNote}</span> : null}
                  </>
                ) : (
                  <>
                    <span className="font-semibold text-foreground/85">
                      {gt("{botName} approved.", { botName })}
                    </span>
                    {extraDecisionNote ? <span> {extraDecisionNote}</span> : null}
                  </>
                )}
              </div>
            </div>
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{metaNote}</span>
          </div>
        );
      })}
    </div>
  );
}

export function BotPeerRequestRow({
  environmentId,
  botName,
  record,
  peerRequest,
  peerBot,
  onOpenPeerThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly record: BotTimelineRecord;
  readonly peerRequest: BotPeerRequestRecord | null;
  readonly peerBot: BotRecord | null;
  readonly onOpenPeerThread?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const time = formatDayAwareTimestamp(
    record.createdAt,
    timestampFormat,
    nowMs,
    undefined,
    messages,
  );

  const isIncoming = peerRequest
    ? peerRequest.toBotId === record.botId
    : record.title.startsWith("Request from") || record.title.startsWith("Handover from");
  const isHandover =
    peerRequest?.kind === "handover" ||
    record.status === "accepted" ||
    record.title.startsWith("Handover") ||
    record.title.startsWith("Handed over");
  const peerName = peerBot?.name ?? record.title;
  const subject = record.detail ?? peerRequest?.title ?? record.title;

  const avatar = (
    <BotAvatar color={peerBot?.avatar.color ?? "slate"} image={peerBot?.avatar.image} size="xs" />
  );

  return (
    <div className="my-1.5 flex items-start gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-xs">
      {peerBot && onOpenPeerThread ? (
        <button
          type="button"
          onClick={() => onOpenPeerThread(peerBot.homeThreadId)}
          aria-label={gt("Open {name}", { name: peerBot.name })}
          className="mt-0.5 shrink-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {avatar}
        </button>
      ) : (
        <span className="mt-0.5 shrink-0">{avatar}</span>
      )}
      <div className="min-w-0 flex-1 leading-relaxed">
        {isHandover ? (
          <>
            <div className="text-foreground">
              <span className="font-semibold">
                {isIncoming
                  ? gt("Handover from {peer}:", { peer: peerName })
                  : record.status === "refused"
                    ? gt("{peer} declined handover:", { peer: peerName })
                    : gt("Handed over to {peer}:", { peer: peerName })}
              </span>{" "}
              <span>{subject}</span>
            </div>
            {record.status === "refused" && record.secondaryDetail ? (
              <div className="text-muted-foreground">{record.secondaryDetail}</div>
            ) : null}
          </>
        ) : (
          <>
            <div className="text-foreground">
              <span className="font-semibold">
                {isIncoming
                  ? gt("{peer} asked:", { peer: peerName })
                  : record.status === "refused"
                    ? gt("{peer} declined request:", { peer: peerName })
                    : gt("Asked {peer}:", { peer: peerName })}
              </span>{" "}
              <span>{subject}</span>
            </div>
            <div className="text-muted-foreground">
              {record.status === "pending" ? (
                <span>
                  {isIncoming
                    ? gt("{botName} is replying…", { botName })
                    : gt("Waiting for {peer} to reply", { peer: peerName })}
                </span>
              ) : record.status === "refused" ? (
                <span>{record.secondaryDetail ?? ""}</span>
              ) : record.secondaryDetail ? (
                <>
                  <span className="font-semibold text-foreground/85">
                    {isIncoming
                      ? gt("{botName} replied:", { botName })
                      : gt("{peer} replied:", { peer: peerName })}
                  </span>{" "}
                  <span>{record.secondaryDetail}</span>
                </>
              ) : null}
            </div>
          </>
        )}
      </div>
      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{time}</span>
    </div>
  );
}

export function formatUpkeepChangesBreakdown(
  batch: BotMemoryBatchRecord | null,
  gt: ReturnType<typeof useGT>,
  fallback: string | null,
): string {
  if (!batch) return fallback ?? "";
  let learned = 0;
  let merged = 0;
  let filed = 0;
  let archived = 0;
  let edited = 0;
  for (const change of batch.changes) {
    if (change.op === "add") learned += 1;
    else if (change.op === "merge") merged += 1;
    else if (change.op === "move_to_topic") filed += 1;
    else if (change.op === "archive" || change.op === "forget") archived += 1;
    else if (change.op === "edit" || change.op === "restore") edited += 1;
  }
  const parts: string[] = [];
  if (learned > 0) parts.push(gt("learned {count}", { count: learned }));
  if (merged > 0) parts.push(gt("merged {count}", { count: merged }));
  if (filed > 0) parts.push(gt("filed {count}", { count: filed }));
  if (archived > 0) parts.push(gt("archived {count}", { count: archived }));
  if (edited > 0) parts.push(gt("edited {count}", { count: edited }));
  return parts.length > 0 ? parts.join(" · ") : (fallback ?? batch.summary);
}

export function BotUpkeepSummaryRow({
  environmentId,
  record,
  batch,
  undoing,
  onOpenDiff,
  onUndo,
}: {
  readonly environmentId: EnvironmentId;
  readonly record: BotTimelineRecord;
  readonly batch: BotMemoryBatchRecord | null;
  readonly undoing: boolean;
  readonly onOpenDiff?: ((batch: BotMemoryBatchRecord) => void) | undefined;
  readonly onUndo?: ((batchId: string) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const time = formatDayAwareTimestamp(
    record.createdAt,
    timestampFormat,
    nowMs,
    undefined,
    messages,
  );

  const count = batch?.changes.length ?? record.found ?? 0;
  const isUndone = record.status === "undone" || (batch !== null && batch.undoneByBatchId !== null);
  const breakdown = formatUpkeepChangesBreakdown(batch, gt, record.detail);

  return (
    <div className="my-1.5 flex flex-wrap items-center gap-2.5 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs">
      <AlignLeftIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 leading-relaxed">
        <span
          className={cn(
            "font-semibold text-foreground",
            isUndone && "text-muted-foreground line-through",
          )}
        >
          {gt("Tidied memory · {count, plural, one {{count} change} other {{count} changes}}", {
            count,
          })}
        </span>
        <span className="ml-2 text-muted-foreground">
          {breakdown ? `${breakdown} · ${time}` : time}
          {isUndone ? ` · ${gt("Undone")}` : ""}
        </span>
      </div>
      {batch && onOpenDiff ? (
        <Button type="button" variant="outline" size="compact" onClick={() => onOpenDiff(batch)}>
          {gt("View")}
        </Button>
      ) : null}
      {batch && !isUndone && onUndo ? (
        <Button
          type="button"
          variant="outline"
          size="compact"
          disabled={undoing}
          onClick={() => onUndo(batch.id)}
        >
          {gt("Undo")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What the Bot just learned, under its reply. Each remembered line edits in place: click it, change
 * it, save with Cmd/Ctrl+Enter or drop the change with Esc. Undo takes the whole note back.
 */
export function BotMemoryNoteRow({
  environmentId,
  batch,
  linesById,
  undoing,
  onUndo,
}: {
  readonly environmentId: EnvironmentId;
  readonly batch: BotMemoryBatchRecord;
  readonly linesById?: ReadonlyMap<string, BotMemoryLineRecord> | undefined;
  readonly undoing: boolean;
  readonly onUndo: (batchId: string) => void;
}) {
  const gt = useGT();
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [keeping, setKeeping] = useState(false);
  if (batch.undoneByBatchId !== null || batch.changes.length === 0) return null;

  // Lines the Bot offered without being asked; they stay archived until the owner keeps them.
  const pendingSuggestions = batch.changes.filter(
    (change) =>
      change.suggested === true && linesById?.get(change.lineId)?.archiveReason === "Suggested",
  );
  const keepSuggestions = async () => {
    if (keeping) return;
    setKeeping(true);
    try {
      for (const change of pendingSuggestions) {
        await restoreBotMemoryLine(environmentId, { botId: batch.botId, lineId: change.lineId });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not save the memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setKeeping(false);
  };

  // A line edited since shows its current words; one archived or forgotten since is read-only.
  const liveLine = (change: BotMemoryChangeItem) => {
    const line = linesById?.get(change.lineId);
    return line && line.archivedAt === null ? line : null;
  };
  const editingChange =
    editingLineId === null
      ? null
      : (batch.changes.find((change) => change.lineId === editingLineId) ?? null);

  const startEdit = (change: BotMemoryChangeItem) => {
    const line = liveLine(change);
    if (!line || saving) return;
    setEditingLineId(line.id);
    setDraft(line.text);
    setBaseUpdatedAt(line.updatedAt);
  };
  const cancelEdit = () => {
    if (saving) return;
    setEditingLineId(null);
    setDraft("");
  };
  const saveEdit = async () => {
    if (editingChange === null || saving) return;
    const line = liveLine(editingChange);
    const text = draft.trim();
    if (!line || text.length === 0) return;
    if (text === line.text) {
      cancelEdit();
      return;
    }
    setSaving(true);
    try {
      await editBotMemoryLine(environmentId, {
        botId: batch.botId,
        lineId: line.id,
        text,
        ...(baseUpdatedAt === undefined ? {} : { expectedUpdatedAt: baseUpdatedAt }),
      });
      setSaving(false);
      setEditingLineId(null);
      setDraft("");
    } catch (error) {
      // The draft stays so nothing typed is lost.
      setSaving(false);
      toastManager.add({
        type: "error",
        title: gt("Could not save the memory"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        {pendingSuggestions.length > 0 ? (
          <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            {gt("Remember this?")}
          </span>
        ) : (
          <span className="inline-flex items-center rounded-full bg-success/12 px-2 py-0.5 text-2xs font-medium text-success-foreground">
            {gt("Memory +{count}", { count: batch.changes.length })}
          </span>
        )}
        {pendingSuggestions.length > 0 ? (
          <span className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={undoing || keeping}
              onClick={() => onUndo(batch.id)}
            >
              {gt("Dismiss")}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={undoing || keeping}
              onClick={() => void keepSuggestions()}
            >
              {gt("Remember")}
            </Button>
          </span>
        ) : editingChange !== null ? (
          <span className="flex shrink-0 items-center gap-1">
            <Button type="button" variant="ghost" size="xs" disabled={saving} onClick={cancelEdit}>
              {gt("Cancel")}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || draft.trim().length === 0}
              onClick={() => void saveEdit()}
            >
              {gt("Save")}
            </Button>
          </span>
        ) : (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            disabled={undoing}
            onClick={() => onUndo(batch.id)}
            className="shrink-0"
          >
            {gt("Undo")}
          </Button>
        )}
      </div>
      {batch.changes.map((change) => {
        const line = liveLine(change);
        const text = line?.text ?? change.text;
        if (editingChange !== null && change.lineId === editingChange.lineId) {
          return (
            <Textarea
              key={change.lineId}
              size="sm"
              rows={1}
              autoFocus
              value={draft}
              disabled={saving}
              aria-label={gt("Edit memory")}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEdit();
                } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void saveEdit();
                }
              }}
            />
          );
        }
        return line ? (
          <SharedTooltipTrigger
            key={change.lineId}
            render={
              <button
                type="button"
                onClick={() => startEdit(change)}
                className="-mx-1 cursor-text rounded-md px-1 py-0.5 text-left leading-relaxed whitespace-pre-wrap text-foreground/85 outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {text}
              </button>
            }
            label={gt("Click to edit")}
          />
        ) : (
          <p
            key={change.lineId}
            className="leading-relaxed whitespace-pre-wrap text-muted-foreground"
          >
            {text}
          </p>
        );
      })}
    </div>
  );
}

function changeOpLabel(gt: ReturnType<typeof useGT>, op: BotMemoryChangeItem["op"]): string {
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

export function BotMemoryDiffDialog({
  environmentId,
  batch,
  onOpenChange,
  onUndo,
  undoing = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly batch: BotMemoryBatchRecord | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUndo?: ((batchId: string) => void) | undefined;
  readonly undoing?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const { timestampFormat } = useEnvironmentSettings(environmentId);

  if (!batch) return null;
  const time = formatDayAwareTimestamp(
    batch.createdAt,
    timestampFormat,
    nowMs,
    undefined,
    messages,
  );
  const canUndo = onUndo !== undefined && batch.undoneByBatchId === null && batch.source !== "undo";

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Memory changes")}</DialogTitle>
          <DialogDescription>
            {gt("{time} · {count, plural, one {{count} change} other {{count} changes}}", {
              time,
              count: batch.changes.length,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="m-0 flex list-none flex-col overflow-hidden rounded-xl border border-border p-0 text-xs">
            {batch.changes.map((change) => (
              <li
                key={`${change.op}:${change.lineId}:${change.text}`}
                className="flex flex-col gap-1 border-b border-border px-3 py-2.5 last:border-b-0"
              >
                <div className="flex items-center gap-2">
                  <span className="rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    {changeOpLabel(gt, change.op)}
                  </span>
                  {change.topic ? (
                    <span className="text-2xs text-muted-foreground">{change.topic}</span>
                  ) : null}
                </div>
                {change.previousText && change.previousText !== change.text ? (
                  <p className="text-muted-foreground line-through">{change.previousText}</p>
                ) : null}
                <p className="text-foreground">{change.text}</p>
                {change.sourceQuote ? (
                  <p className="text-2xs text-muted-foreground">
                    {gt('From what you said: "{quote}"', { quote: change.sourceQuote })}
                  </p>
                ) : null}
                {change.reason ? (
                  <p className="text-2xs text-muted-foreground">{change.reason}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          {canUndo ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={undoing}
              onClick={() => onUndo(batch.id)}
            >
              {gt("Undo all")}
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            {gt("Close")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

import { parseBotWrapUpDetail, type BotWrapUpCardSummary } from "./botWrapUp";

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

/**
 * Single-line disclosure bar for turns folded by a Bot wrap-up. Collapsed by default so the thread
 * stays compact, expandable on demand so every original turn remains readable and searchable.
 */
export function BotWrapUpFoldRow({
  turnCount,
  cards,
  expanded,
  onToggle,
}: {
  readonly turnCount: number;
  readonly cards: ReadonlyArray<BotWrapUpCardSummary>;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const cardPreview = cards
    .slice(0, 3)
    .map((card) => `#${card.number} ${card.title}`)
    .join(" · ");
  const extraCardCount = Math.max(0, cards.length - 3);

  return (
    <div className="my-1">
      <button
        type="button"
        aria-expanded={expanded}
        data-scroll-anchor-ignore
        onClick={onToggle}
        className="flex w-full cursor-pointer select-none items-center gap-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <FoldVerticalIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="shrink-0 font-medium text-foreground/85 tabular-nums">
          {gt("Folded {count, plural, one {{count} turn} other {{count} turns}}", {
            count: turnCount,
          })}
        </span>
        {cardPreview ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {extraCardCount > 0
              ? gt("{preview} +{count} more", { preview: cardPreview, count: extraCardCount })
              : cardPreview}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <span className="shrink-0 text-muted-foreground">
          {expanded ? gt("Collapse") : gt("Expand")}
        </span>
        {expanded ? (
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
        )}
      </button>
    </div>
  );
}

/**
 * Where the Bot folded finished Items into result cards. Each card opens to its conclusion, commits,
 * files and leftovers; the folded turns stay in this thread above, so the card points at them.
 */
export function BotWrapUpRow({ record }: { readonly record: BotTimelineRecord }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const { cards, commits, beforeTokens, afterTokens } = parseBotWrapUpDetail(record.detail);
  if (cards.length === 0) return null;
  const folded = cards.reduce((sum, card) => sum + (card.foldedTokens ?? 0), 0);
  const contextText =
    beforeTokens !== null && afterTokens !== null
      ? gt("context {before} → {after}", {
          before: formatTokens(beforeTokens),
          after: formatTokens(afterTokens),
        })
      : gt("~{tokens} tokens of finished work", { tokens: formatTokens(folded) });

  return (
    <div className="my-1.5 rounded-xl border border-border bg-muted/40 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <FoldVerticalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 leading-relaxed">
          <span className="font-semibold text-foreground">
            {gt(
              "Wrapped up · {commits, plural, one {{commits} commit} other {{commits} commits}} · folded {count, plural, one {{count} item} other {{count} items}}",
              { commits, count: cards.length },
            )}
          </span>
          <span className="ml-2 text-muted-foreground">
            {contextText} · {open ? gt("Hide summary") : gt("View summary")}
          </span>
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <ul className="flex flex-col gap-1 border-t border-border px-3 py-2">
          {cards.map((card) => {
            const cardOpen = openCardId === card.itemId;
            return (
              <li key={card.itemId} className="rounded-lg bg-background/60">
                <button
                  type="button"
                  className="flex w-full items-start gap-2 px-2 py-1.5 text-left"
                  aria-expanded={cardOpen}
                  onClick={() => setOpenCardId(cardOpen ? null : card.itemId)}
                >
                  <span className="shrink-0 font-mono text-muted-foreground">#{card.number}</span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "font-medium text-foreground",
                        card.state === "dropped" && "text-muted-foreground line-through",
                      )}
                    >
                      {card.title}
                    </span>
                    {card.conclusion ? (
                      <span className="block text-muted-foreground">{card.conclusion}</span>
                    ) : null}
                  </span>
                </button>
                {cardOpen ? (
                  <div className="flex flex-col gap-1 px-2 pb-2 pl-8 text-muted-foreground">
                    {card.commits.length > 0 ? (
                      <div>
                        <span className="text-foreground">{gt("Commits")}</span>{" "}
                        <span className="font-mono">{card.commits.join(" · ")}</span>
                      </div>
                    ) : null}
                    {card.changedFiles.length > 0 ? (
                      <div>
                        <span className="text-foreground">{gt("Files")}</span>{" "}
                        <span className="font-mono break-all">{card.changedFiles.join(", ")}</span>
                      </div>
                    ) : null}
                    {card.keyResults.length > 0 ? (
                      <ul className="list-disc pl-4">
                        {card.keyResults.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    ) : null}
                    {card.leftovers ? (
                      <div>
                        <span className="text-foreground">{gt("Leftovers")}</span> {card.leftovers}
                      </div>
                    ) : null}
                    {card.fromOrdinal !== null ? (
                      <div>
                        {gt("Original turns {from}–{to} stay above in this thread", {
                          from: card.fromOrdinal,
                          to: card.toOrdinal ?? card.fromOrdinal,
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
