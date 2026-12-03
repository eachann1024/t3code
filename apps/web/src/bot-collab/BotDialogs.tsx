import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  BOT_OVERRIDE_KEYS,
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
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  FolderIcon,
  SlidersHorizontalIcon,
  UserIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Badge } from "../components/ui/badge";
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
import { ScrollArea } from "../components/ui/scroll-area";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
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
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useProjects, useServerConfigs } from "../state/entities";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { cn } from "~/lib/utils";
import {
  BOT_AVATAR_COLORS,
  BotAvatar,
  botAvatarSwatchDotClass,
  shrinkAvatarImage,
} from "./BotAvatar";
import { BotMemoryTab } from "./BotMemoryTab";
import { BotModelSelectionControl, BotRoutineTab } from "./BotRoutineTab";
import { BotMemoryDiffDialog } from "./BotTimelineRows";
import {
  createBot,
  patrolBotNow,
  readBotModelOptions,
  readBotFiles,
  readBotSupportsCustomRoutine,
  resetBotOverrides,
  tidyBotNow,
  undoBotMemoryBatch,
  undoBotTeamChange,
  updateBot,
  useBotCollabSelector,
  writeBotFiles,
} from "./botCollabClient";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotAvatarColor,
  type BotFiles,
  type BotMemoryBatchRecord,
  type BotOverrideKey,
  type BotPatrolMode,
  type BotRecord,
  type BotWeekday,
} from "./types";

const SOUL_FILE_NAME = "SOUL.md";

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

function AvatarColorDots({
  value,
  onChange,
}: {
  readonly value: BotAvatarColor;
  readonly onChange: (color: BotAvatarColor) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-2">
      {BOT_AVATAR_COLORS.map((swatch) => {
        const active = value === swatch;
        return (
          <button
            key={swatch}
            type="button"
            aria-label={avatarColorLabel(gt, swatch)}
            aria-pressed={active}
            onClick={() => onChange(swatch)}
            className={cn(
              "inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full p-1 transition-all outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active ? "ring-2 ring-inset ring-foreground" : "opacity-80 hover:opacity-100",
            )}
          >
            <span
              aria-hidden="true"
              className={cn("size-full rounded-full", botAvatarSwatchDotClass(swatch))}
            />
          </button>
        );
      })}
    </div>
  );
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
    <div className="flex items-start gap-4">
      <button
        type="button"
        aria-label={gt("Upload avatar")}
        onClick={() => fileInputRef.current?.click()}
        className="shrink-0 cursor-pointer rounded-full outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <BotAvatar color={color} image={image} size="xl" />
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
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-col gap-1.5">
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

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="compact"
              onClick={() => fileInputRef.current?.click()}
            >
              {image ? gt("Change picture") : gt("Upload picture")}
            </Button>
            {image ? (
              <Button
                type="button"
                variant="ghost-muted"
                size="compact"
                onClick={() => onImageChange(undefined)}
              >
                {gt("Remove picture")}
              </Button>
            ) : null}
          </div>

          <div className="flex items-center gap-2.5">
            <span className="text-xs text-muted-foreground">{gt("Accent color")}</span>
            <AvatarColorDots value={color} onChange={onColorChange} />
          </div>
        </div>
      </div>
    </div>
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
    <div className="flex flex-col gap-1.5">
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
  const existingBots = (
    useBotCollabSelector(open ? environmentId : null, ({ snapshot }) => snapshot.bots) ?? []
  ).filter((bot) => bot.deletedAt === null);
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
  const [selectedColor, setSelectedColor] = useState<BotAvatarColor>(defaultColor);
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [botModel, setBotModel] = useState<ModelSelection | null>(null);
  const [workerModel, setWorkerModel] = useState<ModelSelection | null>(null);
  const [modelOptions, setModelOptions] = useState<{
    readonly key: string;
    readonly instanceIds: ReadonlyArray<string> | null;
    readonly defaultSelection: ModelSelection | null;
  } | null>(null);
  const submittingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Reset the form each time the dialog opens fresh.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setBotModel(null);
      setWorkerModel(null);
      setDescription("");
      setSelectedColor(defaultColor);
      setCreateError(null);
      setSubmitting(false);
    }
  }

  const initialProjectId = resolveInitialProjectId();
  const initialProject = envProjects.find((project) => project.id === initialProjectId);
  const initialProjectName = initialProject
    ? initialProject.isScratch
      ? gt("No project")
      : initialProject.title
    : null;

  const modelOptionsKey = `${environmentId ?? ""}:${initialProjectId}`;
  const loadedOptions = modelOptions?.key === modelOptionsKey ? modelOptions : null;
  const pickedBotModel =
    botModel &&
    (!loadedOptions?.instanceIds || loadedOptions.instanceIds.includes(botModel.instanceId))
      ? botModel
      : null;
  const shownBotModel = pickedBotModel ?? loadedOptions?.defaultSelection ?? null;
  const noModelAvailable = loadedOptions !== null && loadedOptions.instanceIds?.length === 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server which models can host a Bot and which one it picks by default
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    readBotModelOptions(environmentId, initialProjectId || undefined).then(
      (loaded) => {
        if (!cancelled) setModelOptions({ key: modelOptionsKey, ...loaded });
      },
      () => {
        if (!cancelled) {
          setModelOptions({ key: modelOptionsKey, instanceIds: null, defaultSelection: null });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, environmentId, initialProjectId, modelOptionsKey]);

  const examples = [
    gt("Watch release progress and tell me what shipped"),
    gt("Organize the Downloads folder every morning"),
    gt("Check production errors and summarize them"),
  ];

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedDescription = description.trim();
    if (!trimmedDescription || noModelAvailable || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCreateError(null);
    try {
      const bot = await createBot(environmentId, {
        name: defaultName,
        avatar: { color: selectedColor },
        description: trimmedDescription,
        ...(initialProjectId ? { projectId: initialProjectId } : {}),
        ...(pickedBotModel ? { modelSelection: pickedBotModel } : {}),
        ...(workerModel ? { workerModelSelection: workerModel } : {}),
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
      <DialogPopup className="max-w-lg" data-bot-accent={selectedColor}>
        <DialogHeader>
          <div className="flex items-center gap-3">
            <BotAvatar color={selectedColor} size="header" />
            <DialogTitle>{gt("New bot")}</DialogTitle>
          </div>
        </DialogHeader>
        <DialogPanel>
          <form
            id={CREATE_FORM_ID}
            onSubmit={(event) => void handleSubmit(event)}
            className="flex flex-col gap-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="text-xs text-muted-foreground">{gt("Accent color")}</span>
                <AvatarColorDots value={selectedColor} onChange={setSelectedColor} />
              </div>
              {initialProjectName ? (
                <span className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-muted/45 px-2.5 text-xs text-muted-foreground">
                  <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="max-w-36 truncate">{initialProjectName}</span>
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="bot-create-desc" className="text-sm font-medium text-foreground">
                  {gt("What it is in charge of")}
                </label>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {description.length} / {BOT_DESCRIPTION_MAX_LENGTH}
                </span>
              </div>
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
                className="min-h-24 resize-none"
              />
              <div className="flex flex-col gap-1.5 pt-1">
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
                    className="group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl bg-muted/40 px-3.5 py-2.5 text-left text-xs text-foreground/85 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  >
                    <span className="min-w-0 flex-1 truncate">{example}</span>
                    <ArrowUpRightIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100"
                    />
                  </button>
                ))}
              </div>
            </div>
            {environmentId !== null && initialProjectId ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">{gt("Model")}</span>
                  <BotModelSelectionControl
                    environmentId={environmentId}
                    projectId={initialProjectId}
                    botModelSelection={shownBotModel}
                    value={shownBotModel}
                    onChange={(model) => setBotModel(model)}
                    disabled={submitting}
                    onlyInstanceIds={loadedOptions?.instanceIds ?? null}
                    resettable={false}
                    followLabel={gt("Model")}
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">{gt("Worker model")}</span>
                  <BotModelSelectionControl
                    environmentId={environmentId}
                    projectId={initialProjectId}
                    botModelSelection={shownBotModel}
                    value={workerModel}
                    onChange={setWorkerModel}
                    disabled={submitting}
                    followLabel={gt("Follows global")}
                    resetLabel={gt("Follow global again")}
                  />
                </div>
                {noModelAvailable ? (
                  <span className="text-xs text-warning">{gt("No model is available.")}</span>
                ) : null}
              </div>
            ) : null}
            {createError ? (
              <div
                role="alert"
                className="rounded-xl bg-destructive/12 px-3 py-2 text-xs text-destructive"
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
            disabled={!description.trim() || submitting || noModelAvailable}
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

function SettingRow({
  label,
  description,
  children,
}: {
  readonly label: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3.5">
      <div className="flex min-w-44 flex-1 flex-col gap-0.5">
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

type BotSettingsPane = "identity" | "overrides";

/** "basic" and "memory" are the chat view's entry points into the identity pane. */
export type BotSettingsTab = BotSettingsPane | "basic" | "memory";

const revealSection = (node: HTMLElement | null) => node?.scrollIntoView({ block: "start" });

const FORM_ID = "bot-settings-form";

/** The values a lead's change replaced; the snapshot sends them with each team change. */
interface ReplacedBotValues {
  readonly name?: string;
  readonly description?: string;
  readonly avatarColor?: BotAvatarColor;
  readonly paused?: boolean;
  readonly patrol?: object;
  readonly soul?: string;
}

function BotSettingsForm({
  bot,
  botModelSelection,
  environmentId,
  onColorPreviewChange,
  onClose,
  initialTab = "identity",
}: {
  readonly bot: BotRecord;
  readonly botModelSelection: ModelSelection | null;
  readonly environmentId: EnvironmentId;
  readonly onColorPreviewChange?: (color: BotAvatarColor) => void;
  readonly onClose: () => void;
  readonly initialTab?: BotSettingsTab | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const teamChanges = useBotCollabSelector(environmentId, ({ snapshot }) => snapshot.teamChanges);
  const botMemoryLines = useBotCollabSelector(
    environmentId,
    ({ snapshot }) => snapshot.memoryLines,
  );
  const botMemoryBatches = useBotCollabSelector(
    environmentId,
    ({ snapshot }) => snapshot.memoryBatches,
  );
  const serverConfig = useServerConfigs().get(environmentId);
  const supportsCustomRoutine =
    serverConfig !== undefined
      ? serverConfig.environment.capabilities.botCustomRoutine === true
      : (readBotSupportsCustomRoutine(environmentId, bot) ?? true);

  const [activeTab, setActiveTab] = useState<BotSettingsPane>(
    initialTab === "overrides" ? "overrides" : "identity",
  );
  // Settings edited here since opening. Only these are saved; the rest show the live value.
  const [dirty, setDirty] = useState<ReadonlySet<BotOverrideKey>>(new Set());
  const [resettingKey, setResettingKey] = useState<BotOverrideKey | null>(null);
  // Identity edits. Null follows the live Bot, so only what the owner changed is saved.
  const [nameDraft, setName] = useState<string | null>(null);
  const [descriptionDraft, setDescription] = useState<string | null>(null);
  const [colorDraft, setColor] = useState<BotAvatarColor | null>(null);
  const [imageDraft, setImageDraft] = useState<{ readonly value: string | undefined } | null>(null);
  const [enabledDraft, setEnabled] = useState<boolean | null>(null);
  const [leadDraft, setLead] = useState<boolean | null>(null);
  const [projectDraft, setProjectId] = useState<string | null>(null);
  const [focusDraft, setPatrolFocus] = useState<string | null>(null);
  const name = nameDraft ?? bot.name;
  const description = descriptionDraft ?? bot.description;
  const color = colorDraft ?? bot.avatar.color;
  const image = imageDraft ? imageDraft.value : bot.avatar.image;
  const enabled = enabledDraft ?? !bot.paused;
  const lead = leadDraft ?? bot.role === "lead";
  const projectId = projectDraft ?? bot.projectId;
  const initialPatrol = decodeBotPatrolSettings(bot.patrol);
  const initialTidy = decodeBotTidySettings(bot.tidy);
  const initialStaleItems = decodeBotStaleItemsSettings(bot.staleItems, bot.staleAfterDays);
  const patrolFocus = focusDraft ?? initialPatrol.focus;
  const focusDirty = patrolFocus !== initialPatrol.focus;
  // A deep link to memory scrolls once; switching sections afterwards must not scroll again.
  const [revealMemory, setRevealMemory] = useState(initialTab === "memory");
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
  const [tidyOn, setTidyOn] = useState(initialTidy.on);
  const [tidyTimeOfDay, setTidyTimeOfDay] = useState(initialTidy.timeOfDay);
  const [tidyDays, setTidyDays] = useState<ReadonlyArray<BotWeekday>>(initialTidy.days);
  const [tidyModel, setTidyModel] = useState<ModelSelection | null>(initialTidy.modelSelection);
  const [workerModel, setWorkerModel] = useState<ModelSelection | null>(
    bot.workerModelSelection ?? null,
  );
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
  const [workLimitInput, setWorkLimitInput] = useState(String(bot.workLimitMinutes ?? 0));
  const [files, setFiles] = useState<BotFiles | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [soulDraft, setSoul] = useState<string | null>(null);
  const soul = soulDraft ?? files?.soul ?? "";
  const [submitting, setSubmitting] = useState(false);
  const [patrolling, setPatrolling] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [diffBatch, setDiffBatch] = useState<BotMemoryBatchRecord | null>(null);
  const [undoingBatchId, setUndoingBatchId] = useState<string | null>(null);
  const { copyToClipboard: copyHomeDir, isCopied: homeDirCopied } = useCopyToClipboard<void>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the Bot's SOUL.md from the server when its settings open
  useEffect(() => {
    let cancelled = false;
    readBotFiles(environmentId, bot.id).then(
      (loaded) => {
        if (!cancelled) setFiles(loaded);
      },
      (error: unknown) => {
        if (!cancelled) setFilesError(errorText(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, bot.id]);

  const leadChanges = (teamChanges ?? []).filter(
    (change) =>
      change.targetBotId === bot.id && change.kind === "update" && change.undoneAt === null,
  );
  const dropDirty = (key: BotOverrideKey) =>
    setDirty((current) => new Set([...current].filter((entry) => entry !== key)));

  // Edits to what a taken-back change touched give way to the Bot's current values.
  const discardReplacedEdits = async (replaced: ReplacedBotValues) => {
    if (replaced.name !== undefined) setName(null);
    if (replaced.description !== undefined) setDescription(null);
    if (replaced.avatarColor !== undefined) setColor(null);
    if (replaced.paused !== undefined) setEnabled(null);
    const patrolKeys = Object.keys(replaced.patrol ?? {});
    if (patrolKeys.includes("focus")) setPatrolFocus(null);
    if (patrolKeys.some((key) => key !== "focus")) dropDirty("patrol");
    if (replaced.soul === undefined) return;
    await readBotFiles(environmentId, bot.id).then(
      (loaded) => {
        setFiles(loaded);
        setSoul(null);
        setFilesError(null);
      },
      (error: unknown) => {
        // The old text and version are stale now, so the editor stays closed.
        setFiles(null);
        setSoul(null);
        setFilesError(errorText(error));
      },
    );
  };

  const takeBackChange = async (change: (typeof leadChanges)[number]) => {
    setUndoingChangeId(change.id);
    try {
      await undoBotTeamChange(environmentId, change.id);
    } catch (error) {
      setUndoingChangeId(null);
      toastManager.add({
        type: "error",
        title: gt("Could not take the change back"),
        description: errorText(error),
      });
      return;
    }
    await discardReplacedEdits((change as { readonly before?: ReplacedBotValues }).before ?? {});
    setUndoingChangeId(null);
  };
  const memoryLines = (botMemoryLines ?? []).filter((line) => line.botId === bot.id);
  const memoryBatches = (botMemoryBatches ?? [])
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

  // Older servers have no global defaults, so every setting is the Bot's own.
  const supportsInheritance = supportsCustomRoutine && bot.overrides !== null;
  // Only edited settings show the form's copy; everything else shows the live value.
  const shownPatrol = dirty.has("patrol")
    ? {
        on: patrolOn,
        mode: patrolMode,
        intervalHoursInput: patrolIntervalHoursInput,
        from: patrolFrom,
        to: patrolTo,
        times: patrolTimes,
        days: patrolDays,
      }
    : {
        on: initialPatrol.on,
        mode: initialPatrol.mode,
        intervalHoursInput: String(initialPatrol.intervalHours),
        from: initialPatrol.from,
        to: initialPatrol.to,
        times: initialPatrol.times,
        days: initialPatrol.days,
      };
  // Saving while a reset or take-back is in flight would write the old values back.
  const busy = submitting || resettingKey !== null || undoingChangeId !== null;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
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
        setSoul(null);
      }
      const parsedIntervalHours = clampBotPatrolIntervalHours(
        Number(shownPatrol.intervalHoursInput),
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
      const normalizedPatrolTimes = normalizeBotTimesList(shownPatrol.times);
      const patrolPatch = !supportsCustomRoutine
        ? dirty.has("patrol") || focusDirty
          ? toLegacyBotPatrolUpdate({
              on: shownPatrol.on,
              mode: shownPatrol.mode,
              intervalHours: parsedIntervalHours,
              times: normalizedPatrolTimes,
              days: shownPatrol.days,
              focus: patrolFocus,
            })
          : undefined
        : dirty.has("patrol")
          ? {
              on: patrolOn,
              mode: patrolMode,
              intervalHours: parsedIntervalHours,
              from: normalizeBotTimeOfDay(patrolFrom) ?? initialPatrol.from,
              to: normalizeBotTimeOfDay(patrolTo) ?? initialPatrol.to,
              times: normalizedPatrolTimes,
              days: [...patrolDays],
              ...(focusDirty ? { focus: patrolFocus } : {}),
            }
          : // The focus belongs to this Bot alone, so on its own it must not override the schedule.
            focusDirty
            ? { focus: patrolFocus }
            : undefined;
      const changes = {
        ...(nameDraft !== null && trimmed !== bot.name ? { name: trimmed } : {}),
        ...(descriptionDraft !== null && description.trim() !== bot.description
          ? { description: description.trim() }
          : {}),
        ...(color !== bot.avatar.color || image !== bot.avatar.image
          ? { avatar: { color, ...(image ? { image } : {}) } }
          : {}),
        // Sending an unchanged "enabled" would wake a parked patrol on every save.
        ...(enabled === bot.paused ? { paused: !enabled } : {}),
        ...(lead !== (bot.role === "lead")
          ? { role: lead ? ("lead" as const) : ("member" as const) }
          : {}),
        ...(projectId !== bot.projectId ? { projectId } : {}),
        ...(patrolPatch ? { patrol: patrolPatch } : {}),
        ...(dirty.has("tidy")
          ? {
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
            }
          : {}),
        ...(dirty.has("workerModelSelection") ? { workerModelSelection: workerModel } : {}),
        ...(supportsCustomRoutine && dirty.has("staleItems")
          ? { staleItems: { on: staleOn, days: parsedStaleDays } }
          : {}),
        ...(supportsCustomRoutine && dirty.has("wrapUp") ? { wrapUp: { on: wrapUpOn } } : {}),
        ...(dirty.has("workLimitMinutes")
          ? {
              workLimitMinutes: (() => {
                const parsed = Number(workLimitInput);
                return Number.isFinite(parsed) && workLimitInput.trim() !== ""
                  ? Math.min(1440, Math.max(0, Math.round(parsed)))
                  : (bot.workLimitMinutes ?? 0);
              })(),
            }
          : {}),
      };
      if (Object.keys(changes).length > 0) {
        await updateBot(environmentId, {
          botId: bot.id,
          ...changes,
          ...(supportsInheritance ? { overrideFields: [...dirty] } : {}),
        });
      }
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

  const isStoredOverride = (key: BotOverrideKey) => bot.overrides?.includes(key) ?? false;
  const isOwn = (key: BotOverrideKey) =>
    !supportsInheritance || dirty.has(key) || isStoredOverride(key);

  const markDirty = (key: BotOverrideKey) => setDirty((current) => new Set(current).add(key));
  // Copies the values in effect into the form, so editing starts from what the Bot does now.
  const loadEffective = (key: BotOverrideKey) => {
    switch (key) {
      case "workerModelSelection":
        setWorkerModel(bot.workerModelSelection ?? null);
        break;
      case "patrol":
        setPatrolOn(initialPatrol.on);
        setPatrolMode(initialPatrol.mode);
        setPatrolIntervalHoursInput(String(initialPatrol.intervalHours));
        setPatrolFrom(initialPatrol.from);
        setPatrolTo(initialPatrol.to);
        setPatrolTimes(initialPatrol.times);
        setPatrolDays(initialPatrol.days);
        break;
      case "tidy":
        setTidyOn(initialTidy.on);
        setTidyTimeOfDay(initialTidy.timeOfDay);
        setTidyDays(initialTidy.days);
        setTidyModel(initialTidy.modelSelection);
        break;
      case "staleItems":
        setStaleOn(initialStaleItems.on);
        setStaleDaysInput(String(initialStaleItems.days));
        break;
      case "wrapUp":
        setWrapUpOn(initialWrapUp.on);
        break;
      case "workLimitMinutes":
        setWorkLimitInput(String(bot.workLimitMinutes ?? 0));
        break;
    }
  };

  // The first edit starts from the live values, which may have moved since the dialog opened.
  const edits =
    <Value,>(key: BotOverrideKey, set: (value: Value) => void) =>
    (value: Value) => {
      if (!dirty.has(key)) loadEffective(key);
      set(value);
      markDirty(key);
    };

  const startOverride = (key: BotOverrideKey) => {
    loadEffective(key);
    markDirty(key);
  };

  const followGlobal = async (key: BotOverrideKey) => {
    if (busy) return;
    if (isStoredOverride(key)) {
      setResettingKey(key);
      try {
        // The client merges the returned values into the Bot before this resolves.
        await resetBotOverrides(environmentId, { botId: bot.id, fields: [key] });
      } catch (error) {
        setResettingKey(null);
        toastManager.add({
          type: "error",
          title: gt("Could not follow the global setting"),
          description: errorText(error),
        });
        return;
      }
      setResettingKey(null);
    }
    dropDirty(key);
  };

  const editedTidy = dirty.has("tidy");
  const editedStaleItems = dirty.has("staleItems");
  const routineProps = {
    environmentId,
    bot,
    botModelSelection,
    botDisabled: bot.paused || !enabled,
    workerModel: dirty.has("workerModelSelection")
      ? workerModel
      : (bot.workerModelSelection ?? null),
    onWorkerModelChange: edits("workerModelSelection", setWorkerModel),
    patrolOn: shownPatrol.on,
    onPatrolOnChange: edits("patrol", setPatrolOn),
    patrolMode: shownPatrol.mode,
    onPatrolModeChange: edits("patrol", setPatrolMode),
    patrolIntervalHoursInput: shownPatrol.intervalHoursInput,
    onPatrolIntervalHoursInputChange: edits("patrol", setPatrolIntervalHoursInput),
    patrolFrom: shownPatrol.from,
    onPatrolFromChange: edits("patrol", setPatrolFrom),
    patrolTo: shownPatrol.to,
    onPatrolToChange: edits("patrol", setPatrolTo),
    patrolTimes: shownPatrol.times,
    onPatrolTimesChange: edits("patrol", setPatrolTimes),
    patrolDays: shownPatrol.days,
    onPatrolDaysChange: edits("patrol", setPatrolDays),
    patrolFocus,
    onPatrolFocusChange: setPatrolFocus,
    patrolling,
    onPatrolNow: () => void handlePatrolNow(),
    tidyOn: editedTidy ? tidyOn : initialTidy.on,
    onTidyOnChange: edits("tidy", setTidyOn),
    tidyTimeOfDay: editedTidy ? tidyTimeOfDay : initialTidy.timeOfDay,
    onTidyTimeOfDayChange: edits("tidy", setTidyTimeOfDay),
    tidyDays: editedTidy ? tidyDays : initialTidy.days,
    onTidyDaysChange: edits("tidy", setTidyDays),
    tidyModel: editedTidy ? tidyModel : initialTidy.modelSelection,
    onTidyModelChange: edits("tidy", setTidyModel),
    lastTidyTextFallback: lastTidyText,
    tidying,
    onTidyNow: () => void handleTidyNow(),
    staleOn: editedStaleItems ? staleOn : initialStaleItems.on,
    onStaleOnChange: edits("staleItems", setStaleOn),
    staleDaysInput: editedStaleItems ? staleDaysInput : String(initialStaleItems.days),
    onStaleDaysInputChange: edits("staleItems", setStaleDaysInput),
    wrapUpOn: dirty.has("wrapUp") ? wrapUpOn : initialWrapUp.on,
    onWrapUpOnChange: edits("wrapUp", setWrapUpOn),
    workLimitInput: dirty.has("workLimitMinutes")
      ? workLimitInput
      : String(bot.workLimitMinutes ?? 0),
    onWorkLimitInputChange: edits("workLimitMinutes", setWorkLimitInput),
  } as const;

  const overrideLabels: Record<BotOverrideKey, string> = {
    workerModelSelection: gt("Model for the tasks it hands out"),
    patrol: gt("Patrol"),
    tidy: gt("Memory upkeep"),
    staleItems: gt("Stale items"),
    wrapUp: gt("Wrap up and fold context when idle"),
    workLimitMinutes: gt("Wake me when a worker runs long"),
  };

  const navItems = [
    {
      id: "identity",
      label: gt("Identity & personality", { $context: "Bot settings section" }),
      icon: <UserIcon aria-hidden="true" className="size-4 shrink-0" />,
    },
    {
      id: "overrides",
      label: gt("Inherit & override", { $context: "Bot settings section" }),
      icon: <SlidersHorizontalIcon aria-hidden="true" className="size-4 shrink-0" />,
    },
  ] as const;
  const activeSectionTitle = navItems.find((item) => item.id === activeTab)?.label;

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {/* Left Vertical Grouped Navigation Rail */}
        <aside className="flex shrink-0 flex-col border-b border-border/60 bg-muted/25 md:w-56 md:border-r md:border-b-0">
          <div className="flex items-center gap-3 border-b border-border/60 px-4 py-4 pr-12 md:py-5 md:pr-4">
            <BotAvatar
              color={color}
              image={image}
              size="lg"
              lead={lead}
              status={enabled ? "idle" : "paused"}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-foreground">
                  {name.trim() || bot.name}
                </span>
                {lead ? (
                  <span className="shrink-0 rounded-full bg-primary/14 px-1.5 py-px text-3xs font-semibold text-primary">
                    {gt("Lead", { $context: "short badge for Lead Bot" })}
                  </span>
                ) : null}
              </div>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    enabled ? "bg-info" : "bg-muted-foreground/40",
                  )}
                />
                <span>
                  {enabled ? gt("Enabled", { $context: "Bot is switched on" }) : gt("Paused")}
                </span>
              </span>
            </div>
          </div>

          <nav
            aria-label={gt("Bot settings")}
            className="flex flex-row gap-1 overflow-x-auto px-3 py-2 md:flex-1 md:flex-col md:gap-0.5 md:overflow-x-visible md:overflow-y-auto md:px-2.5 md:py-4"
          >
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    setRevealMemory(false);
                    setActiveTab(item.id);
                  }}
                  className={cn(
                    "flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:w-full",
                    active
                      ? "bg-accent font-medium text-foreground"
                      : "font-normal text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex shrink-0",
                      active ? "text-primary" : "text-muted-foreground",
                    )}
                  >
                    {item.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="border-t border-border/60 p-2.5">
            <Button
              type="button"
              variant="ghost-muted"
              size="sm"
              onClick={() => {
                onClose();
                void navigate({ to: "/settings/bots", search: { environmentId } });
              }}
            >
              <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
              {gt("Global bot settings")}
            </Button>
          </div>
        </aside>

        {/* Right Active Section Content Pane */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border/60 pl-6 pr-12">
            <div className="min-w-0">
              <DialogTitle className="sr-only">{gt("Bot settings")}</DialogTitle>
              <DialogDescription className="sr-only">{name.trim() || bot.name}</DialogDescription>
              <h2 className="truncate text-base font-semibold text-foreground">
                {activeSectionTitle}
              </h2>
            </div>
          </div>

          <form
            id={FORM_ID}
            onSubmit={(event) => void handleSubmit(event)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <ScrollArea scrollFade className="min-h-0 flex-1">
              <div className="flex flex-col gap-5 px-6 py-5">
                {activeTab === "identity" ? (
                  <>
                    <BotIdentityFields
                      idPrefix="bot-edit"
                      name={name}
                      onNameChange={setName}
                      color={color}
                      onColorChange={(nextColor) => {
                        setColor(nextColor);
                        onColorPreviewChange?.(nextColor);
                      }}
                      image={image}
                      onImageChange={(value) => setImageDraft({ value })}
                    />

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="bot-edit-desc"
                        className="text-xs font-medium text-foreground"
                      >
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

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      {envProjects.length > 0 ? (
                        <BotProjectSelect
                          id="bot-edit-project"
                          label={gt("Work folder")}
                          projects={envProjects}
                          value={projectId}
                          onChange={setProjectId}
                        />
                      ) : null}

                      <div className="flex min-w-0 flex-col gap-1.5">
                        <span className="text-xs font-medium text-foreground">
                          {gt("Home folder")}
                        </span>
                        <div className="flex h-8.5 items-center gap-2 rounded-lg border border-border/60 bg-muted/30 pr-1 pl-3">
                          <SharedTooltipTrigger
                            render={
                              <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" />
                            }
                            label={bot.homeDir}
                          >
                            {bot.homeDir}
                          </SharedTooltipTrigger>
                          <Button
                            type="button"
                            variant="ghost-muted"
                            size="icon-xs"
                            aria-label={homeDirCopied ? gt("Copied") : gt("Copy home folder path")}
                            onClick={() => copyHomeDir(bot.homeDir)}
                          >
                            {homeDirCopied ? (
                              <CheckIcon className="size-3.5 text-success-foreground" />
                            ) : (
                              <CopyIcon className="size-3.5" />
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/35">
                      <SettingRow label={gt("Enabled", { $context: "Bot is switched on" })}>
                        <Switch
                          aria-label={gt("Enabled", { $context: "Bot is switched on" })}
                          checked={enabled}
                          onCheckedChange={setEnabled}
                        />
                      </SettingRow>
                      <SettingRow
                        label={gt("Lead Bot")}
                        description={gt(
                          "Can give your other Bots work, change them, and create new ones. Only one Bot is the lead.",
                        )}
                      >
                        <Switch
                          aria-label={gt("Lead Bot")}
                          checked={lead}
                          onCheckedChange={setLead}
                        />
                      </SettingRow>
                    </div>

                    {leadChanges.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        <span className="text-xs font-medium text-foreground">
                          {gt("Changed by the lead Bot")}
                        </span>
                        <ul className="m-0 flex list-none flex-col divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/35 p-0">
                          {leadChanges.map((change) => (
                            <li
                              key={change.id}
                              className="flex items-center justify-between gap-3 px-4 py-2.5"
                            >
                              <span className="min-w-0 flex-1 text-sm text-foreground">
                                {change.summary}
                                <span className="ml-2 text-xs text-muted-foreground">
                                  {formatRelativeTimeLabel(change.createdAt, undefined, messages)}
                                </span>
                              </span>
                              <Button
                                size="compact"
                                variant="outline"
                                disabled={undoingChangeId !== null || submitting}
                                onClick={() => void takeBackChange(change)}
                              >
                                {gt("Take back")}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="bot-edit-soul"
                          className="text-xs font-medium text-foreground"
                        >
                          {gt("Its character and rules")}
                        </label>
                        <div className="flex items-center gap-2">
                          <span className="rounded-md bg-muted/60 px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                            {SOUL_FILE_NAME}
                          </span>
                          <span className="text-2xs text-muted-foreground tabular-nums">
                            {soul.length}
                          </span>
                        </div>
                      </div>
                      <Textarea
                        id="bot-edit-soul"
                        rows={9}
                        disabled={files === null}
                        value={soul}
                        onChange={(event) => setSoul(event.target.value)}
                      />
                      {filesNotice}
                    </div>

                    <div
                      ref={revealMemory ? revealSection : undefined}
                      className="flex flex-col gap-5"
                    >
                      <BotMemoryTab
                        environmentId={environmentId}
                        botId={bot.id}
                        lines={memoryLines}
                        batches={memoryBatches}
                        onOpenDiffBatch={setDiffBatch}
                      />
                    </div>

                    <BotRoutineTab part="solo" {...routineProps} />
                  </>
                ) : null}

                {activeTab === "overrides" ? (
                  <div className="flex flex-col divide-y divide-border/50">
                    {BOT_OVERRIDE_KEYS.map((key) => {
                      const own = isOwn(key);
                      return (
                        <section key={key} className="flex flex-col gap-3 py-4 first:pt-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-medium text-foreground">
                              {overrideLabels[key]}
                            </h3>
                            {supportsInheritance ? (
                              <>
                                <Badge variant={own ? "info" : "outline"} size="sm">
                                  {own ? gt("Overridden") : gt("Follows global")}
                                </Badge>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="compact"
                                  className="ml-auto"
                                  disabled={busy}
                                  onClick={() =>
                                    own ? void followGlobal(key) : startOverride(key)
                                  }
                                >
                                  {own ? gt("Follow global again") : gt("Set separately")}
                                </Button>
                              </>
                            ) : null}
                          </div>
                          {own ? (
                            <BotRoutineTab part={key} {...routineProps} />
                          ) : (
                            <p className="m-0 text-xs text-muted-foreground tabular-nums">
                              <BotRoutineTab part={key} summaryOnly {...routineProps} />
                            </p>
                          )}
                        </section>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </ScrollArea>

            {saveError ? (
              <div
                role="alert"
                className="mx-6 mb-2 flex items-center justify-between gap-2 rounded-xl bg-destructive/12 px-3 py-2 text-xs text-destructive"
              >
                <span className="min-w-0 flex-1">{saveError}</span>
                <Button
                  type="submit"
                  form={FORM_ID}
                  size="compact"
                  variant="outline"
                  disabled={!name.trim() || busy}
                >
                  {gt("Retry")}
                </Button>
              </div>
            ) : null}

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 px-6 py-3.5">
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                {gt("Cancel")}
              </Button>
              <Button type="submit" form={FORM_ID} size="sm" disabled={!name.trim() || busy}>
                {gt("Save changes")}
              </Button>
            </div>
          </form>
        </div>
      </div>

      <BotMemoryDiffDialog
        environmentId={environmentId}
        batch={liveDiffBatch}
        accentColor={color}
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
  initialTab,
}: {
  readonly bot: BotRecord | null;
  readonly botModelSelection: ModelSelection | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly initialTab?: BotSettingsTab | undefined;
}) {
  const [colorPreview, setColorPreview] = useState<{
    readonly environmentId: EnvironmentId;
    readonly botId: string;
    readonly baseColor: BotAvatarColor;
    readonly color: BotAvatarColor;
  } | null>(null);

  if (!bot) return null;

  const previewColor =
    colorPreview &&
    colorPreview.environmentId === environmentId &&
    colorPreview.botId === bot.id &&
    colorPreview.baseColor === bot.avatar.color
      ? colorPreview.color
      : bot.avatar.color;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) setColorPreview(null);
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogPopup
        data-bot-accent={previewColor}
        className="h-[min(42rem,calc(100dvh-2rem))] max-w-4xl overflow-hidden"
      >
        <BotSettingsForm
          key={`${environmentId}:${bot.id}`}
          bot={bot}
          botModelSelection={botModelSelection}
          environmentId={environmentId}
          onColorPreviewChange={(nextColor) =>
            setColorPreview({
              environmentId,
              botId: bot.id,
              baseColor: bot.avatar.color,
              color: nextColor,
            })
          }
          onClose={() => handleOpenChange(false)}
          initialTab={initialTab}
        />
      </DialogPopup>
    </Dialog>
  );
}
