import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  BOT_STALE_AFTER_DAYS_MAX,
  BOT_STALE_AFTER_DAYS_MIN,
  decodeBotWrapUpSettings,
  type EnvironmentId,
  type ModelSelection,
  clampBotPatrolIntervalHours,
  decodeBotPatrolSettings,
  decodeBotStaleItemsSettings,
  decodeBotTidySettings,
  normalizeBotTimeOfDay,
  normalizeBotTimesList,
  toLegacyBotPatrolUpdate,
  toLegacyBotTidyUpdate,
} from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { useProjects, useServerConfigs } from "../state/entities";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { cn } from "~/lib/utils";
import { BOT_AVATAR_COLORS, BotAvatar, shrinkAvatarImage } from "./BotAvatar";
import { BotMemoryTab } from "./BotMemoryTab";
import { BotModelSelectionControl, BotRoutineTab } from "./BotRoutineTab";
import { BotMemoryDiffDialog } from "./BotTimelineRows";
import {
  createBot,
  patrolBotNow,
  readBotFiles,
  readBotSupportsCustomRoutine,
  tidyBotNow,
  undoBotMemoryBatch,
  undoBotTeamChange,
  updateBot,
  useBotCollabState,
  writeBotFiles,
} from "./botCollabClient";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotAvatarColor,
  type BotFiles,
  type BotMemoryBatchRecord,
  type BotPatrolMode,
  type BotRecord,
  type BotWeekday,
} from "./types";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function avatarColorLabel(gt: ReturnType<typeof useGT>, color: BotAvatarColor): string {
  switch (color) {
    case "indigo":
      return gt("Indigo", { $context: "avatar color" });
    case "amber":
      return gt("Amber", { $context: "avatar color" });
    case "rose":
      return gt("Rose", { $context: "avatar color" });
    case "slate":
      return gt("Slate", { $context: "avatar color" });
    case "emerald":
      return gt("Emerald", { $context: "avatar color" });
    case "violet":
      return gt("Violet", { $context: "avatar color" });
  }
}

function BotIdentityFields({
  idPrefix,
  autoFocusName = false,
  name,
  namePlaceholder,
  onNameChange,
  color,
  onColorChange,
  image,
  onImageChange,
}: {
  readonly idPrefix: string;
  readonly autoFocusName?: boolean;
  readonly name: string;
  readonly namePlaceholder?: string | undefined;
  readonly onNameChange: (name: string) => void;
  readonly color: BotAvatarColor;
  readonly onColorChange: (color: BotAvatarColor) => void;
  readonly image: string | undefined;
  readonly onImageChange: (image: string | undefined) => void;
}) {
  const gt = useGT();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      onImageChange(await shrinkAvatarImage(file));
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not use this picture"),
        description: gt("Pick a PNG, JPEG, WebP or GIF image."),
      });
    }
  };

  return (
    <>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label={gt("Upload avatar")}
          onClick={() => fileInputRef.current?.click()}
          className="cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <BotAvatar color={color} image={image} size="lg" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => {
            void handleFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={`${idPrefix}-name`} className="text-xs font-medium text-foreground">
            {gt("Bot name")}
          </label>
          <Input
            id={`${idPrefix}-name`}
            autoFocus={autoFocusName}
            maxLength={BOT_NAME_MAX_LENGTH}
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder={namePlaceholder ?? gt("Bot name")}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-foreground">{gt("Avatar")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="compact"
            onClick={() => fileInputRef.current?.click()}
          >
            {image ? gt("Change picture") : gt("Upload picture")}
          </Button>
          {image ? (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={() => onImageChange(undefined)}
            >
              {gt("Remove picture")}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-foreground">{gt("Avatar color")}</span>
        <div className="flex flex-wrap items-center gap-2">
          {BOT_AVATAR_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              aria-label={avatarColorLabel(gt, swatch)}
              aria-pressed={color === swatch}
              onClick={() => onColorChange(swatch)}
              className={cn(
                "cursor-pointer rounded-md p-0.5 outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                color === swatch
                  ? "ring-2 ring-inset ring-foreground"
                  : "opacity-80 hover:opacity-100",
              )}
            >
              <BotAvatar color={swatch} size="sm" />
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

function BotProjectSelect({
  id,
  label,
  projects,
  value,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly value: string;
  readonly onChange: (projectId: string) => void;
}) {
  const gt = useGT();
  const projectLabel = (project: EnvironmentProject) =>
    project.isScratch ? gt("No project") : project.title;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-foreground">
        {label}
      </label>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue>
            {(selectedId: string | null) => {
              const selected = projects.find((project) => project.id === selectedId);
              return selected ? projectLabel(selected) : label;
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {projectLabel(project)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

const CREATE_FORM_ID = "bot-create-form";

export function NewBotDialog({
  open,
  onOpenChange,
  environmentId,
  projects,
  defaultProjectId,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly defaultProjectId?: string | null | undefined;
  readonly onCreated: (bot: BotRecord) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const existingBots = (useBotCollabState(environmentId).snapshot.bots ?? []).filter(
    (bot) => bot.deletedAt === null,
  );
  const envProjects = projects
    .filter(
      (project) =>
        (environmentId === null || project.environmentId === environmentId) &&
        project.archivedAt == null,
    )
    .toSorted((a, b) => Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)));

  const resolveInitialProjectId = () =>
    defaultProjectId && envProjects.some((project) => project.id === defaultProjectId)
      ? defaultProjectId
      : (envProjects[0]?.id ?? "");

  const nextNumber = existingBots.length + 1;
  const defaultName = gt("Bot {number}", { number: nextNumber });
  const defaultColor =
    BOT_AVATAR_COLORS[existingBots.length % BOT_AVATAR_COLORS.length] ?? "indigo";

  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Reset the form each time the dialog opens fresh.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDescription("");
      setCreateError(null);
      setSubmitting(false);
    }
  }

  const examples = [
    gt("Watch release progress and tell me what shipped"),
    gt("Organize the Downloads folder every morning"),
    gt("Check production errors and summarize them"),
  ];

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedDescription = description.trim();
    if (!trimmedDescription || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCreateError(null);
    const initialProjectId = resolveInitialProjectId();
    try {
      const bot = await createBot(environmentId, {
        name: defaultName,
        avatar: { color: defaultColor },
        description: trimmedDescription,
        ...(initialProjectId ? { projectId: initialProjectId } : {}),
        locale,
      });
      submittingRef.current = false;
      setSubmitting(false);
      onOpenChange(false);
      onCreated(bot);
    } catch (error) {
      submittingRef.current = false;
      setSubmitting(false);
      setCreateError(errorText(error));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submittingRef.current) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt("New bot")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={CREATE_FORM_ID}
            onSubmit={(event) => void handleSubmit(event)}
            className="flex flex-col gap-3"
          >
            <div className="flex flex-col gap-2">
              <label htmlFor="bot-create-desc" className="text-sm font-medium text-foreground">
                {gt("What it is in charge of")}
              </label>
              <Textarea
                ref={textareaRef}
                id="bot-create-desc"
                autoFocus
                rows={3}
                disabled={submitting}
                maxLength={BOT_DESCRIPTION_MAX_LENGTH}
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                placeholder={gt("e.g. Watch release progress and tell me what shipped")}
                className="min-h-23 resize-none"
              />
              <div className="flex flex-wrap gap-2 pt-0.5">
                {examples.map((example) => (
                  <button
                    key={example}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setDescription(example);
                      if (createError) setCreateError(null);
                      textareaRef.current?.focus();
                    }}
                    className="min-h-8 cursor-pointer rounded-full border border-border bg-background/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>
            {createError ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {createError}
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {gt("Cancel")}
          </Button>
          <Button
            type="submit"
            form={CREATE_FORM_ID}
            size="sm"
            disabled={!description.trim() || submitting}
          >
            {submitting
              ? gt("Creating…", { $context: "button, creates a new Bot" })
              : gt("Create", { $context: "button, creates a new Bot" })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SettingLine({
  label,
  description,
  children,
}: {
  readonly label: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="flex min-w-40 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
      </div>
      <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5">{children}</div>
    </div>
  );
}

interface LastTidy {
  readonly at: string;
  readonly learned: number;
  readonly merged: number;
  readonly filed: number;
  readonly archived: number;
}

function parseLastTidy(line: string): LastTidy | null {
  const match = /^(\S+)\s+learned=(\d+)\s+merged=(\d+)\s+filed=(\d+)\s+archived=(\d+)/.exec(line);
  if (!match || Number.isNaN(Date.parse(match[1]!))) return null;
  return {
    at: match[1]!,
    learned: Number(match[2]),
    merged: Number(match[3]),
    filed: Number(match[4]),
    archived: Number(match[5]),
  };
}

const FORM_ID = "bot-settings-form";

function BotSettingsForm({
  bot,
  botModelSelection,
  environmentId,
  onClose,
}: {
  readonly bot: BotRecord;
  readonly botModelSelection: ModelSelection | null;
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const botState = useBotCollabState(environmentId);
  const serverConfig = useServerConfigs().get(environmentId);
  const supportsCustomRoutine =
    serverConfig !== undefined
      ? serverConfig.environment.capabilities.botCustomRoutine === true
      : (readBotSupportsCustomRoutine(environmentId, bot) ?? true);
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const [color, setColor] = useState<BotAvatarColor>(bot.avatar.color);
  const [image, setImage] = useState<string | undefined>(bot.avatar.image);
  const initialPatrol = decodeBotPatrolSettings(bot.patrol);
  const initialTidy = decodeBotTidySettings(bot.tidy);
  const initialStaleItems = decodeBotStaleItemsSettings(bot.staleItems, bot.staleAfterDays);

  const [enabled, setEnabled] = useState(!bot.paused);
  const [lead, setLead] = useState(bot.role === "lead");
  const [undoingChangeId, setUndoingChangeId] = useState<string | null>(null);
  const [patrolOn, setPatrolOn] = useState(initialPatrol.on);
  const [patrolMode, setPatrolMode] = useState<BotPatrolMode>(initialPatrol.mode);
  const [patrolIntervalHoursInput, setPatrolIntervalHoursInput] = useState(
    String(initialPatrol.intervalHours),
  );
  const [patrolFrom, setPatrolFrom] = useState(initialPatrol.from);
  const [patrolTo, setPatrolTo] = useState(initialPatrol.to);
  const [patrolTimes, setPatrolTimes] = useState<ReadonlyArray<string>>(initialPatrol.times);
  const [patrolDays, setPatrolDays] = useState<ReadonlyArray<BotWeekday>>(initialPatrol.days);
  const [patrolFocus, setPatrolFocus] = useState(initialPatrol.focus);
  const [tidyOn, setTidyOn] = useState(initialTidy.on);
  const [tidyTimeOfDay, setTidyTimeOfDay] = useState(initialTidy.timeOfDay);
  const [tidyDays, setTidyDays] = useState<ReadonlyArray<BotWeekday>>(initialTidy.days);
  const [tidyModel, setTidyModel] = useState<ModelSelection | null>(initialTidy.modelSelection);
  const [workerModel, setWorkerModel] = useState<ModelSelection | null>(
    bot.workerModelSelection ?? null,
  );
  const [projectId, setProjectId] = useState(bot.projectId);
  const allProjects = useProjects();
  const envProjects = allProjects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null || project.id === bot.projectId),
    )
    .toSorted((a, b) => Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)));
  const [staleOn, setStaleOn] = useState(initialStaleItems.on);
  const [staleDaysInput, setStaleDaysInput] = useState(String(initialStaleItems.days));
  const initialWrapUp = decodeBotWrapUpSettings(bot.wrapUp);
  const [wrapUpOn, setWrapUpOn] = useState(initialWrapUp.on);
  const [files, setFiles] = useState<BotFiles | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [soul, setSoul] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [patrolling, setPatrolling] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [diffBatch, setDiffBatch] = useState<BotMemoryBatchRecord | null>(null);
  const [undoingBatchId, setUndoingBatchId] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the Bot's SOUL.md from the server when its settings open
  useEffect(() => {
    let cancelled = false;
    readBotFiles(environmentId, bot.id).then(
      (loaded) => {
        if (cancelled) return;
        setFiles(loaded);
        setSoul(loaded.soul);
      },
      (error: unknown) => {
        if (!cancelled) setFilesError(errorText(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, bot.id]);

  const leadChanges = (botState.snapshot.teamChanges ?? []).filter(
    (change) =>
      change.targetBotId === bot.id && change.kind === "update" && change.undoneAt === null,
  );
  const takeBackChange = async (changeId: string) => {
    setUndoingChangeId(changeId);
    try {
      await undoBotTeamChange(environmentId, changeId);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not take the change back"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setUndoingChangeId(null);
  };
  const memoryLines = (botState.snapshot.memoryLines ?? []).filter((line) => line.botId === bot.id);
  const memoryBatches = (botState.snapshot.memoryBatches ?? [])
    .filter((batch) => batch.botId === bot.id)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const liveDiffBatch = diffBatch
    ? (memoryBatches.find((batch) => batch.id === diffBatch.id) ?? diffBatch)
    : null;

  const lastTidy = files ? parseLastTidy(files.lastTidy) : null;
  const lastTidyText =
    files === null
      ? ""
      : lastTidy
        ? gt(
            "Last tidied {when}: {learned} learned, {merged} merged, {filed} filed, {archived} archived",
            {
              when: formatRelativeTimeLabel(lastTidy.at, undefined, messages),
              learned: lastTidy.learned,
              merged: lastTidy.merged,
              filed: lastTidy.filed,
              archived: lastTidy.archived,
            },
          )
        : files.lastTidy || gt("Not tidied yet");

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setSaveError(null);
    try {
      // Only soul is written here when edited, keeping line-based memory edits untouched.
      if (files && soul !== files.soul) {
        const saved = await writeBotFiles(environmentId, {
          botId: bot.id,
          soul,
          soulChangedAt: files.soulChangedAt,
        });
        setFiles(saved);
        setSoul(saved.soul);
      }
      const parsedIntervalHours = clampBotPatrolIntervalHours(
        Number(patrolIntervalHoursInput),
        initialPatrol.intervalHours,
      );
      const parsedStaleRaw = Number(staleDaysInput);
      const parsedStaleDays =
        Number.isFinite(parsedStaleRaw) && staleDaysInput.trim() !== ""
          ? Math.min(
              BOT_STALE_AFTER_DAYS_MAX,
              Math.max(BOT_STALE_AFTER_DAYS_MIN, Math.round(parsedStaleRaw)),
            )
          : initialStaleItems.days;
      const normalizedPatrolTimes = normalizeBotTimesList(patrolTimes);
      await updateBot(environmentId, {
        botId: bot.id,
        name: trimmed,
        description: description.trim(),
        avatar: { color, ...(image ? { image } : {}) },
        paused: !enabled,
        ...(lead !== (bot.role === "lead") ? { role: lead ? "lead" : "member" } : {}),
        ...(projectId !== bot.projectId ? { projectId } : {}),
        patrol: supportsCustomRoutine
          ? {
              on: patrolOn,
              mode: patrolMode,
              intervalHours: parsedIntervalHours,
              from: normalizeBotTimeOfDay(patrolFrom) ?? initialPatrol.from,
              to: normalizeBotTimeOfDay(patrolTo) ?? initialPatrol.to,
              times: normalizedPatrolTimes,
              days: [...patrolDays],
              focus: patrolFocus,
            }
          : toLegacyBotPatrolUpdate({
              on: patrolOn,
              mode: patrolMode,
              intervalHours: parsedIntervalHours,
              times: normalizedPatrolTimes,
              days: patrolDays,
              focus: patrolFocus,
            }),
        tidy: supportsCustomRoutine
          ? {
              on: tidyOn,
              timeOfDay: normalizeBotTimeOfDay(tidyTimeOfDay) ?? initialTidy.timeOfDay,
              days: [...tidyDays],
              modelSelection: tidyModel,
            }
          : toLegacyBotTidyUpdate({
              on: tidyOn,
              days: tidyDays,
              modelSelection: tidyModel,
            }),
        workerModelSelection: workerModel,
        ...(supportsCustomRoutine ? { staleItems: { on: staleOn, days: parsedStaleDays } } : {}),
        ...(supportsCustomRoutine ? { wrapUp: { on: wrapUpOn } } : {}),
      });
      setSubmitting(false);
      onClose();
    } catch (error) {
      const message = errorText(error);
      setSubmitting(false);
      setSaveError(message);
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot"),
        description: message,
      });
    }
  };

  const handlePatrolNow = async () => {
    if (patrolling || bot.paused || !enabled) return;
    setPatrolling(true);
    try {
      await patrolBotNow(environmentId, bot.id);
      setPatrolling(false);
      toastManager.add({
        type: "success",
        title: gt("Patrol started"),
      });
    } catch (error) {
      setPatrolling(false);
      toastManager.add({
        type: "error",
        title: gt("Patrol did not start"),
        description: errorText(error),
      });
    }
  };

  const handleTidyNow = async () => {
    if (tidying || bot.paused || !enabled) return;
    setTidying(true);
    try {
      await tidyBotNow(environmentId, bot.id);
      setTidying(false);
      toastManager.add({
        type: "success",
        title: gt("Memory upkeep started"),
      });
    } catch (error) {
      setTidying(false);
      toastManager.add({
        type: "error",
        title: gt("Memory upkeep did not start"),
        description: errorText(error),
      });
    }
  };

  const handleUndoBatch = async (batchId: string) => {
    if (undoingBatchId !== null) return;
    setUndoingBatchId(batchId);
    try {
      await undoBotMemoryBatch(environmentId, { botId: bot.id, batchId });
      setUndoingBatchId(null);
      setDiffBatch(null);
    } catch (error) {
      setUndoingBatchId(null);
      toastManager.add({
        type: "error",
        title: gt("Could not undo memory change"),
        description: errorText(error),
      });
    }
  };

  const filesNotice = filesError ? (
    <p className="text-xs text-destructive" role="alert">
      {filesError}
    </p>
  ) : null;

  const routineProps = {
    environmentId,
    bot,
    botModelSelection,
    botDisabled: bot.paused || !enabled,
    patrolOn,
    onPatrolOnChange: setPatrolOn,
    patrolMode,
    onPatrolModeChange: setPatrolMode,
    patrolIntervalHoursInput,
    onPatrolIntervalHoursInputChange: setPatrolIntervalHoursInput,
    patrolFrom,
    onPatrolFromChange: setPatrolFrom,
    patrolTo,
    onPatrolToChange: setPatrolTo,
    patrolTimes,
    onPatrolTimesChange: setPatrolTimes,
    patrolDays,
    onPatrolDaysChange: setPatrolDays,
    patrolFocus,
    onPatrolFocusChange: setPatrolFocus,
    patrolling,
    onPatrolNow: () => void handlePatrolNow(),
    tidyOn,
    onTidyOnChange: setTidyOn,
    tidyTimeOfDay,
    onTidyTimeOfDayChange: setTidyTimeOfDay,
    tidyDays,
    onTidyDaysChange: setTidyDays,
    tidyModel,
    onTidyModelChange: setTidyModel,
    lastTidyTextFallback: lastTidyText,
    tidying,
    onTidyNow: () => void handleTidyNow(),
    staleOn,
    onStaleOnChange: setStaleOn,
    staleDaysInput,
    onStaleDaysInputChange: setStaleDaysInput,
    wrapUpOn,
    onWrapUpOnChange: setWrapUpOn,
  } as const;

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-3">
          <BotAvatar color={color} image={image} size="header" lead={lead} />
          <div className="min-w-0">
            <DialogTitle>{gt("Bot settings")}</DialogTitle>
            <DialogDescription>
              <span className="block truncate">{name.trim() || bot.name}</span>
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <DialogPanel>
        <form
          id={FORM_ID}
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-8"
        >
          <section aria-labelledby="bot-edit-who" className="flex flex-col gap-4">
            <h3 id="bot-edit-who" className="text-base font-semibold text-foreground">
              {gt("Who it is")}
            </h3>
            <BotIdentityFields
              idPrefix="bot-edit"
              name={name}
              onNameChange={setName}
              color={color}
              onColorChange={setColor}
              image={image}
              onImageChange={setImage}
            />
            <div className="flex flex-col gap-1">
              <label htmlFor="bot-edit-desc" className="text-xs font-medium text-foreground">
                {gt("Description", { $context: "short summary of what a Bot is for" })}
              </label>
              <Input
                id="bot-edit-desc"
                maxLength={BOT_DESCRIPTION_MAX_LENGTH}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={gt("Looks after releases and reports what shipped")}
              />
            </div>
            {envProjects.length > 0 ? (
              <BotProjectSelect
                id="bot-edit-project"
                label={gt("Work folder")}
                projects={envProjects}
                value={projectId}
                onChange={setProjectId}
              />
            ) : null}
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">{gt("Home folder")}</span>
              <code className="break-all text-xs text-muted-foreground">{bot.homeDir}</code>
            </div>
            <SettingLine label={gt("Enabled", { $context: "Bot is switched on" })}>
              <Switch
                aria-label={gt("Enabled", { $context: "Bot is switched on" })}
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </SettingLine>
            <SettingLine
              label={gt("Lead Bot")}
              description={gt(
                "Can give your other Bots work, change them, and create new ones. Only one Bot is the lead.",
              )}
            >
              <Switch aria-label={gt("Lead Bot")} checked={lead} onCheckedChange={setLead} />
            </SettingLine>
            {leadChanges.length > 0 ? (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-foreground">
                  {gt("Changed by the lead Bot")}
                </span>
                <ul className="flex flex-col gap-1.5">
                  {leadChanges.map((change) => (
                    <li key={change.id} className="flex items-center justify-between gap-3">
                      <span className="min-w-0 flex-1 text-sm text-foreground">
                        {change.summary}
                        <span className="ml-2 text-xs text-muted-foreground">
                          {formatRelativeTimeLabel(change.createdAt, undefined, messages)}
                        </span>
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={undoingChangeId !== null}
                        onClick={() => void takeBackChange(change.id)}
                      >
                        {gt("Take back")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <SettingLine
              label={gt("Access", { $context: "what a Bot is allowed to do" })}
              description={gt("Never asks for approval and reuses passwords you gave once.")}
            >
              <span className="text-sm text-muted-foreground">{gt("Full access, always")}</span>
            </SettingLine>
          </section>

          <section aria-labelledby="bot-edit-how" className="flex flex-col gap-4">
            <h3 id="bot-edit-how" className="text-base font-semibold text-foreground">
              {gt("How it works")}
            </h3>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="bot-edit-soul" className="text-xs font-medium text-foreground">
                {gt("Its character and rules")}
              </label>
              <Textarea
                id="bot-edit-soul"
                rows={10}
                disabled={files === null}
                value={soul}
                onChange={(event) => setSoul(event.target.value)}
              />
              {filesNotice}
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {gt("Model for the tasks it hands out")}
              </span>
              <span className="text-xs text-muted-foreground">
                {gt(
                  "Tried first, including fixes after a merge, patrols and wrap-up notes. Bot model routing is the fallback when it runs out of quota or fails.",
                )}
              </span>
              <BotModelSelectionControl
                environmentId={environmentId}
                projectId={bot.projectId}
                botModelSelection={botModelSelection}
                value={workerModel}
                onChange={setWorkerModel}
                unavailableHint={gt("Unavailable, using the Bot's own model.")}
              />
            </div>
            <BotRoutineTab part="behavior" {...routineProps} />
          </section>

          <section aria-labelledby="bot-edit-memory" className="flex flex-col gap-4">
            <h3 id="bot-edit-memory" className="text-base font-semibold text-foreground">
              {gt("What it remembers")}
            </h3>
            <BotMemoryTab
              environmentId={environmentId}
              botId={bot.id}
              lines={memoryLines}
              batches={memoryBatches}
              onOpenDiffBatch={setDiffBatch}
            />
            <BotRoutineTab part="tidy" {...routineProps} />
          </section>

          <section aria-labelledby="bot-edit-patrol" className="flex flex-col gap-4">
            <h3 id="bot-edit-patrol" className="text-base font-semibold text-foreground">
              {gt("How often it checks in")}
            </h3>
            <BotRoutineTab part="patrol" {...routineProps} />
          </section>
        </form>
      </DialogPanel>
      {saveError ? (
        <div
          role="alert"
          className="mx-6 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">{saveError}</span>
          <Button
            type="submit"
            form={FORM_ID}
            size="compact"
            variant="outline"
            disabled={!name.trim() || submitting}
          >
            {gt("Retry")}
          </Button>
        </div>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {gt("Cancel")}
        </Button>
        <Button type="submit" form={FORM_ID} size="sm" disabled={!name.trim() || submitting}>
          {gt("Save changes")}
        </Button>
      </DialogFooter>

      <BotMemoryDiffDialog
        environmentId={environmentId}
        batch={liveDiffBatch}
        onOpenChange={(open) => {
          if (!open) setDiffBatch(null);
        }}
        onUndo={(batchId) => void handleUndoBatch(batchId)}
        undoing={undoingBatchId !== null}
      />
    </>
  );
}

export function BotSettingsDialog({
  bot,
  botModelSelection,
  onOpenChange,
  environmentId,
}: {
  readonly bot: BotRecord | null;
  readonly botModelSelection: ModelSelection | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
}) {
  if (!bot) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="h-[52rem] max-w-xl">
        <BotSettingsForm
          key={bot.id}
          bot={bot}
          botModelSelection={botModelSelection}
          environmentId={environmentId}
          onClose={() => onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}
