import { AlignLeftIcon, ChevronDownIcon, HistoryIcon, LockIcon } from "lucide-react";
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
import { openBotDemand } from "./BotDemandCard";
import type { BotDemand } from "./botDemands";
import type {
  BotAvatarColor,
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

function formatLocalMinute(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function BotRenamedRow({ record }: { readonly record: BotTimelineRecord }) {
  const gt = useGT();
  return (
    <div className="my-2 flex items-center gap-2.5 text-xs text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="shrink-0">
        {gt("Renamed: {from} → {to} · {when}", {
          from: record.detail ?? "",
          to: record.secondaryDetail ?? "",
          when: formatLocalMinute(record.createdAt),
        })}
      </span>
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
  const nowMs = Date.parse(`${nowIso}Z`);
  const { timestampFormat } = useEnvironmentSettings(environmentId);

  return (
    <div className="my-1.5 flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/50 bg-muted/30 text-xs">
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
            <div key={record.id} className="flex items-center gap-3 px-3.5 py-3 text-foreground/85">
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
            <div key={record.id} className="flex items-start gap-3 px-3.5 py-3">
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
          <div key={record.id} className="flex items-start gap-3 px-3.5 py-3">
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
  const nowMs = Date.parse(`${nowIso}Z`);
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
    <BotAvatar
      color={peerBot?.avatar.color ?? "slate"}
      image={peerBot?.avatar.image}
      size="xs"
      lead={peerBot?.role === "lead"}
    />
  );

  return (
    <div className="my-1.5 flex items-start gap-3 rounded-xl border border-border/50 bg-muted/30 px-3.5 py-3 text-xs">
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
  const nowMs = Date.parse(`${nowIso}Z`);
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
    <div className="my-1.5 flex flex-wrap items-center gap-3 rounded-xl border border-border/50 bg-muted/30 px-3.5 py-3 text-xs">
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
  batches,
  linesById,
  undoing,
  onUndo,
  onOpenMemory,
}: {
  readonly environmentId: EnvironmentId;
  readonly batch: BotMemoryBatchRecord;
  readonly batches?: ReadonlyArray<BotMemoryBatchRecord> | undefined;
  readonly linesById?: ReadonlyMap<string, BotMemoryLineRecord> | undefined;
  readonly undoing: boolean;
  readonly onUndo: (batchId: string) => void;
  readonly onOpenMemory?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [keeping, setKeeping] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const activeBatches = (batches && batches.length > 0 ? batches : [batch]).filter(
    (item) => item.undoneByBatchId === null && item.changes.length > 0,
  );
  if (activeBatches.length === 0) return null;

  const entries = activeBatches.flatMap((itemBatch) =>
    itemBatch.changes.map((change) => ({ batch: itemBatch, change })),
  );
  const totalCount = entries.length;

  // Lines the Bot offered without being asked; they stay archived until the owner keeps them.
  const pendingSuggestions = entries.filter(
    ({ change }) =>
      change.suggested === true && linesById?.get(change.lineId)?.archiveReason === "Suggested",
  );
  const keepSuggestions = async () => {
    if (keeping) return;
    setKeeping(true);
    try {
      for (const { batch: itemBatch, change } of pendingSuggestions) {
        await restoreBotMemoryLine(environmentId, {
          botId: itemBatch.botId,
          lineId: change.lineId,
        });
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

  const dismissSuggestions = () => {
    const batchIds = new Set(pendingSuggestions.map((entry) => entry.batch.id));
    for (const batchId of batchIds) {
      onUndo(batchId);
    }
  };

  // A line edited since shows its current words; one archived or forgotten since is read-only.
  const liveLine = (change: BotMemoryChangeItem) => {
    const line = linesById?.get(change.lineId);
    return line && line.archivedAt === null ? line : null;
  };
  const editingEntry =
    editingLineId === null
      ? null
      : (entries.find((entry) => entry.change.lineId === editingLineId) ?? null);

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
    if (editingEntry === null || saving) return;
    const line = liveLine(editingEntry.change);
    const text = draft.trim();
    if (!line || text.length === 0) return;
    if (text === line.text) {
      cancelEdit();
      return;
    }
    setSaving(true);
    try {
      await editBotMemoryLine(environmentId, {
        botId: editingEntry.batch.botId,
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

  if (pendingSuggestions.length > 0) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-border/50 bg-muted/30 px-3.5 py-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            {gt("Remember this?")}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={undoing || keeping}
              onClick={dismissSuggestions}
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
        </div>
        {entries.map(({ batch: itemBatch, change }) => {
          const line = liveLine(change);
          const text = line?.text ?? change.text;
          return (
            <p
              key={`${itemBatch.id}:${change.lineId}`}
              className="leading-relaxed whitespace-pre-wrap text-muted-foreground"
            >
              {text}
            </p>
          );
        })}
      </div>
    );
  }

  if (totalCount === 1) {
    const entry = entries[0];
    if (!entry) return null;
    const line = liveLine(entry.change);
    const text = line?.text ?? entry.change.text;

    if (editingEntry !== null) {
      return (
        <div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center rounded-full bg-success/14 px-2 py-0.5 text-2xs font-medium text-success-foreground">
              {gt("Remembered")}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={saving}
                onClick={cancelEdit}
              >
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
          </div>
          <Textarea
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
        </div>
      );
    }

    return (
      <div className="flex items-center gap-2 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5 text-xs">
        <span className="inline-flex shrink-0 items-center rounded-full bg-success/14 px-2 py-0.5 text-2xs font-medium text-success-foreground">
          {gt("Remembered")}
        </span>
        {line ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                onClick={() => startEdit(entry.change)}
                className="min-w-0 flex-1 cursor-text truncate rounded-md px-1 py-0.5 text-left text-foreground/85 outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {text}
              </button>
            }
            label={gt("Click to edit")}
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{text}</span>
        )}
        <button
          type="button"
          disabled={undoing}
          onClick={() => onUndo(entry.batch.id)}
          className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Undo")}
        </button>
      </div>
    );
  }

  const firstEntry = entries[0];
  const firstPreview = firstEntry
    ? (liveLine(firstEntry.change)?.text ?? firstEntry.change.text)
    : "";
  const isOpen = expanded || editingEntry !== null;

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-border/50 bg-muted/25 text-xs">
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <span className="inline-flex shrink-0 items-center rounded-full bg-success/14 px-2 py-0.5 text-2xs font-medium text-success-foreground">
          {gt("Memory +{count}", { count: totalCount })}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{firstPreview}</span>
        {onOpenMemory ? (
          <button
            type="button"
            onClick={onOpenMemory}
            className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt("Manage")}
          </button>
        ) : null}
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setExpanded((value) => !value)}
          className="flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span>{isOpen ? gt("Hide") : gt("Show")}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 transition-transform", isOpen && "rotate-180")}
          />
        </button>
      </div>
      {isOpen ? (
        <div className="flex flex-col gap-1.5 border-t border-border/50 px-2.5 py-2">
          {entries.map(({ batch: itemBatch, change }) => {
            const line = liveLine(change);
            const text = line?.text ?? change.text;
            const isEditing = editingEntry !== null && change.lineId === editingEntry.change.lineId;
            if (isEditing) {
              return (
                <div key={`${itemBatch.id}:${change.lineId}`} className="flex flex-col gap-1.5">
                  <Textarea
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
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={saving}
                      onClick={cancelEdit}
                    >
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
                  </div>
                </div>
              );
            }
            return (
              <div
                key={`${itemBatch.id}:${change.lineId}`}
                className="flex items-start justify-between gap-2"
              >
                {line ? (
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => startEdit(change)}
                        className="-mx-1 min-w-0 flex-1 cursor-text rounded-md px-1 py-0.5 text-left leading-relaxed whitespace-pre-wrap text-foreground/85 outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {text}
                      </button>
                    }
                    label={gt("Click to edit")}
                  />
                ) : (
                  <p className="min-w-0 flex-1 leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {text}
                  </p>
                )}
                <button
                  type="button"
                  disabled={undoing}
                  onClick={() => onUndo(itemBatch.id)}
                  className="mt-0.5 shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {gt("Undo")}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function BotHistoryFoldRow({
  environmentId,
  homeThreadKey,
  demandKeys,
  demandsByKey,
  memoryBatches,
  linesById,
  onOpenClosedItems,
  onOpenMemory,
}: {
  readonly environmentId: EnvironmentId;
  readonly homeThreadKey?: string | undefined;
  readonly demandKeys: ReadonlyArray<string>;
  readonly demandsByKey?: ReadonlyMap<string, BotDemand> | undefined;
  readonly memoryBatches: ReadonlyArray<BotMemoryBatchRecord>;
  readonly linesById?: ReadonlyMap<string, BotMemoryLineRecord> | undefined;
  readonly onOpenClosedItems?: (() => void) | undefined;
  readonly onOpenMemory?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  const demands = demandKeys
    .map((key) => demandsByKey?.get(key))
    .filter((demand): demand is BotDemand => demand !== undefined);
  const taskCount = demandKeys.length;
  const activeBatches = memoryBatches.filter(
    (batch) => batch.undoneByBatchId === null && batch.changes.length > 0,
  );
  const memoryItems = activeBatches.flatMap((batch) =>
    batch.changes.map((change) => ({ batchId: batch.id, change })),
  );
  const memoryCount = memoryItems.length;

  if (taskCount === 0 && memoryCount === 0) return null;

  const summary =
    taskCount > 0 && memoryCount > 0
      ? gt(
          "Earlier · {tasks, plural, one {{tasks} completed task} other {{tasks} completed tasks}} · {memories, plural, one {{memories} memory} other {{memories} memories}}",
          { tasks: taskCount, memories: memoryCount },
        )
      : taskCount > 0
        ? gt(
            "Earlier · {tasks, plural, one {{tasks} completed task} other {{tasks} completed tasks}}",
            { tasks: taskCount },
          )
        : gt("Earlier · {memories, plural, one {{memories} memory} other {{memories} memories}}", {
            memories: memoryCount,
          });

  const previewDemands = demands.slice(-5);
  const previewMemories = memoryItems.slice(-3);
  const hasMoreTasks = demands.length > previewDemands.length;
  const hasMoreMemories = memoryItems.length > previewMemories.length;

  return (
    <div className="my-1 flex flex-col overflow-hidden rounded-xl border border-border/50 bg-muted/30 text-xs">
      <div className="flex items-center gap-2 px-3 py-2">
        <HistoryIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span>{expanded ? gt("Hide") : gt("Preview")}</span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn("size-3 transition-transform", expanded && "rotate-180")}
            />
          </button>
          {taskCount > 0 && onOpenClosedItems ? (
            <button
              type="button"
              onClick={onOpenClosedItems}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {gt("Tasks")}
            </button>
          ) : null}
          {memoryCount > 0 && onOpenMemory ? (
            <button
              type="button"
              onClick={onOpenMemory}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {gt("Memory", { $context: "Bot long-term memory" })}
            </button>
          ) : null}
        </div>
      </div>
      {expanded ? (
        <div className="flex flex-col gap-2 border-t border-border/50 px-3 py-2">
          {previewDemands.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              {previewDemands.map((demand) => (
                <button
                  key={demand.key}
                  type="button"
                  disabled={!homeThreadKey}
                  onClick={() => {
                    if (homeThreadKey) openBotDemand(environmentId, homeThreadKey, demand);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-foreground/85 outline-none transition-colors hover:bg-accent/50 disabled:cursor-default disabled:hover:bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span className="min-w-0 flex-1 truncate">{demand.title}</span>
                </button>
              ))}
              {hasMoreTasks ? (
                <p className="px-1.5 text-2xs text-muted-foreground">
                  {gt("Open Tasks to view all completed tasks.")}
                </p>
              ) : null}
            </div>
          ) : null}
          {previewMemories.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              {previewMemories.map(({ batchId, change }) => {
                const text = linesById?.get(change.lineId)?.text ?? change.text;
                return (
                  <p
                    key={`${batchId}:${change.lineId}`}
                    className="truncate px-1.5 py-0.5 text-muted-foreground"
                  >
                    {text}
                  </p>
                );
              })}
              {hasMoreMemories ? (
                <p className="px-1.5 text-2xs text-muted-foreground">
                  {gt("Open Memory to view all memories.")}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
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

function changeOpClass(op: BotMemoryChangeItem["op"]): string {
  switch (op) {
    case "add":
    case "restore":
      return "bg-success/14 text-success-foreground";
    case "edit":
    case "merge":
      return "bg-primary/12 text-primary";
    case "move_to_topic":
      return "bg-warning/16 text-warning-foreground";
    case "archive":
    case "forget":
      return "bg-muted text-muted-foreground";
  }
}

export function BotMemoryDiffDialog({
  environmentId,
  batch,
  accentColor,
  onOpenChange,
  onUndo,
  undoing = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly batch: BotMemoryBatchRecord | null;
  readonly accentColor?: BotAvatarColor | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUndo?: ((batchId: string) => void) | undefined;
  readonly undoing?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowIso = useNowMinute();
  const nowMs = Date.parse(`${nowIso}Z`);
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
      <DialogPopup className="max-w-xl" data-bot-accent={accentColor}>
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
          <ul className="m-0 flex list-none flex-col divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/35 p-0 text-xs">
            {batch.changes.map((change) => (
              <li
                key={`${change.op}:${change.lineId}:${change.text}`}
                className="flex flex-col gap-1.5 px-3.5 py-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-2xs font-medium",
                      changeOpClass(change.op),
                    )}
                  >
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
