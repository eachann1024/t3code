import { AlignLeftIcon, LockIcon } from "lucide-react";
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
    <div className="flex flex-col gap-2 rounded-xl border border-border/50 bg-muted/30 px-3.5 py-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        {pendingSuggestions.length > 0 ? (
          <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            {gt("Remember this?")}
          </span>
        ) : (
          <span className="inline-flex items-center rounded-full bg-success/14 px-2 py-0.5 text-2xs font-medium text-success-foreground">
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
