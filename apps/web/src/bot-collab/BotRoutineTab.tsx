import { useAtomValue } from "@effect/atom-react";
import {
  BOT_PATROL_INTERVAL_MAX_HOURS,
  BOT_PATROL_INTERVAL_MIN_HOURS,
  BOT_PATROL_MAX_FIXED_TIMES,
  BOT_STALE_AFTER_DAYS_MAX,
  BOT_STALE_AFTER_DAYS_MIN,
  BOT_WEEKDAY_ORDER_MON_FIRST,
  DEFAULT_BOT_STALE_AFTER_DAYS,
  type BotPatrolMode,
  type BotWeekday,
  type EnvironmentId,
  type ModelSelection,
  ProjectId,
  type ProviderInstanceId,
  type ScheduledTask,
  type ScheduledTaskHealthStatus,
  type ScheduledTaskReplayResult,
  clampBotPatrolIntervalHours,
  computePatrolRunMinutes,
  formatBotMinutesOfDay,
  normalizeBotTimeOfDay,
  normalizeBotTimesList,
  normalizeBotWeekdays,
  parseBotTimeOfDayMinutes,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT, useLocale, useMessages } from "gt-react";
import { PlayIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
} from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { TimeField } from "../components/ui/date-time-picker";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import { providerInstanceEntriesFor } from "../providerInstances";
import { useEnvironmentQuery } from "../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { formatDayAwareTimestamp, formatTimeOfDay } from "../timestampFormat";
import { cn } from "~/lib/utils";
import {
  botActionTierLabel,
  computeNextRoutineRun,
  filterBotEventTriggers,
  formatBotDaysSummary,
  formatNextRoutineRunLabel,
  formatShortCalendarWeekday,
  fullWeekdayLabel,
  getWallClockInTimeZone,
  replayGateOutcomeLabel,
  resolveBotTimeZoneInfo,
  scheduledTaskHealthLabel,
  scheduledTaskTriggerTypeLabel,
  shortWeekdayToggleLabel,
  timelinePercent,
} from "./botRoutine.logic";
import { useBotCollabState } from "./botCollabClient";
import type { BotOverrideKey, BotRecord } from "./types";

function isModelSelectionUnavailable(
  value: ModelSelection,
  providerCount: number,
  entries: ReturnType<typeof providerInstanceEntriesFor>,
): boolean {
  if (providerCount === 0) return false;
  const entry = entries.find((candidate) => candidate.instanceId === value.instanceId);
  return (
    !entry ||
    !entry.enabled ||
    !entry.installed ||
    !entry.isAvailable ||
    (entry.models.length > 0 && !entry.models.some((model) => model.slug === value.model))
  );
}

export function BotModelSelectionControl({
  environmentId,
  projectId,
  botModelSelection,
  value,
  onChange,
  disabled = false,
  unavailableHint,
  followLabel,
  resetLabel,
  onlyInstanceIds,
  resettable = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly botModelSelection: ModelSelection | null;
  readonly value: ModelSelection | null;
  readonly onChange: (model: ModelSelection | null) => void;
  readonly disabled?: boolean;
  readonly unavailableHint?: string;
  readonly followLabel?: string;
  readonly resetLabel?: string;
  readonly onlyInstanceIds?: ReadonlyArray<string> | null;
  readonly resettable?: boolean;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    ProjectId.make(projectId),
  ).filter((entry) => !onlyInstanceIds || onlyInstanceIds.includes(entry.instanceId));

  const shownSelection = value ?? botModelSelection;
  const shownInstanceId =
    shownSelection?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const shownModel = shownSelection?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === shownInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    shownInstanceId,
    shownModel,
  );
  const unavailable =
    unavailableHint !== undefined &&
    value !== null &&
    isModelSelectionUnavailable(value, providers.length, instanceEntries);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ProviderModelPicker
          environmentId={environmentId}
          disabled={disabled}
          activeInstanceId={shownInstanceId}
          model={shownModel}
          lockedProvider={null}
          instanceEntries={instanceEntries}
          modelOptionsByInstance={modelOptionsByInstance}
          isComposerOwned={false}
          triggerClassName={cn(SETTINGS_PICKER_TRIGGER_CLASSNAME, "min-w-0 flex-1 truncate")}
          {...(value === null
            ? { triggerLabel: followLabel ?? gt("Follow this Bot's model") }
            : {})}
          onInstanceModelChange={(instanceId, model) => {
            if (value && instanceId === value.instanceId && model === value.model) {
              return;
            }
            onChange(createModelSelection(instanceId, model));
          }}
        />
        {value !== null && activeEntry ? (
          <TraitsPicker
            provider={activeEntry.driverKind}
            models={activeEntry.models}
            model={value.model}
            modelOptions={value.options ?? []}
            allowPromptInjectedEffort={false}
            disabled={disabled}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onModelOptionsChange={(options) =>
              onChange(createModelSelection(value.instanceId, value.model, options))
            }
          />
        ) : null}
        {value !== null && resettable ? (
          <SettingResetButton
            ariaLabel={resetLabel ?? gt("Use the Bot's own model")}
            tooltip={resetLabel ?? gt("Use the Bot's own model")}
            disabled={disabled}
            onClick={() => onChange(null)}
          />
        ) : null}
      </div>
      {unavailable ? <span className="text-xs text-warning">{unavailableHint}</span> : null}
    </div>
  );
}

function WeekdayToggleRow({
  ariaLabel,
  disabled,
  days,
  onChange,
  compact = false,
}: {
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly onChange: (days: ReadonlyArray<BotWeekday>) => void;
  readonly compact?: boolean;
}) {
  const messages = useMessages();

  return (
    <div role="group" aria-label={ariaLabel} className="grid grid-cols-7 gap-1.5">
      {BOT_WEEKDAY_ORDER_MON_FIRST.map((day) => {
        const active = days.includes(day);
        return (
          <button
            key={day}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            aria-label={fullWeekdayLabel(day, messages)}
            onClick={() =>
              onChange(
                normalizeBotWeekdays(
                  active ? days.filter((entry) => entry !== day) : [...days, day],
                ),
              )
            }
            className={cn(
              "cursor-pointer rounded-lg text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              compact ? "h-7" : "h-9",
              active
                ? "bg-primary text-primary-foreground"
                : "bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {shortWeekdayToggleLabel(day, messages)}
          </button>
        );
      })}
    </div>
  );
}

function healthBadgeVariant(status: ScheduledTaskHealthStatus) {
  if (status === "healthy") return "success";
  if (status === "degraded") return "warning";
  if (status === "disconnected") return "error";
  return "outline";
}

function BotEventTriggerRow({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const gt = useGT();
  const messages = useMessages();
  const healthQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskHealth({ environmentId, input: { id: task.id } }),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "toggle bot event trigger",
  });
  const replayTask = useAtomCommand(serverEnvironment.replayScheduledTask, {
    label: "shadow replay bot event trigger",
  });
  const [toggling, setToggling] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState<ScheduledTaskReplayResult | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);

  const health = healthQuery.data;
  const blockedCount = health
    ? health.filteredCount + health.gatedOutCount + health.cooldownCount
    : 0;

  const handleToggle = async (enabled: boolean) => {
    setToggling(true);
    await setEnabled({ environmentId, input: { id: task.id, enabled } });
    setToggling(false);
  };

  const handleShadowReplay = async () => {
    setReplaying(true);
    setReplayError(null);
    const result = await replayTask({
      environmentId,
      input: { id: task.id, runSemanticGate: true },
    });
    setReplaying(false);
    if (result._tag === "Success") {
      setReplayResult(result.value);
    } else {
      setReplayError(gt("Shadow replay failed."));
    }
  };

  return (
    <div className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{task.title}</span>
          <Badge variant="outline" size="sm">
            {scheduledTaskTriggerTypeLabel(task, messages)}
          </Badge>
          <Badge variant="outline" size="sm">
            {botActionTierLabel(task.botActionTier, messages)}
          </Badge>
          {health ? (
            <Badge variant={healthBadgeVariant(health.status)} size="sm">
              {scheduledTaskHealthLabel(health.status, messages)}
            </Badge>
          ) : null}
          {health ? (
            <span className="text-2xs text-muted-foreground tabular-nums">
              {gt("Passed {passed} · Blocked {blocked}", {
                passed: health.dispatchedCount,
                blocked: blockedCount,
              })}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={replaying}
            onClick={() => void handleShadowReplay()}
          >
            <PlayIcon className="size-3" />
            {replaying ? gt("Replaying...") : gt("Shadow replay")}
          </Button>
          <Switch
            aria-label={gt("Toggle {title}", { title: task.title })}
            checked={task.enabled}
            disabled={toggling}
            onCheckedChange={(checked) => void handleToggle(checked)}
          />
        </div>
      </div>
      {replayError ? <p className="m-0 text-xs text-destructive">{replayError}</p> : null}
      {replayResult ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span>
            {replayResult.matchedFilters
              ? gt("Filters: matched")
              : gt("Filters: blocked ({reason})", {
                  reason: replayResult.failedFilterDescription ?? "-",
                })}
          </span>
          {replayResult.gateOutcome ? (
            <span>
              {gt("Gate: {outcome}", {
                outcome: replayGateOutcomeLabel(replayResult.gateOutcome, messages),
              })}
              {replayResult.gateConfidence !== null
                ? ` (${Math.round(replayResult.gateConfidence * 100)}%)`
                : ""}
            </span>
          ) : null}
          <span>
            {gt("Tier: {tier}", {
              tier: botActionTierLabel(replayResult.resolvedTier, messages),
            })}
          </span>
          <Badge variant={replayResult.wouldWakeCoordinator ? "warning" : "outline"} size="sm">
            {replayResult.wouldWakeCoordinator ? gt("Would wake Bot") : gt("No Bot wake")}
          </Badge>
        </div>
      ) : null}
    </div>
  );
}

function BotEventTriggersSection({
  environmentId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const triggers = filterBotEventTriggers(tasksQuery.data?.tasks ?? [], botId);

  return (
    <section className="flex flex-col gap-2.5 rounded-xl bg-muted/35 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{gt("Event triggers")}</span>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            void navigate({
              to: "/settings/scheduled-tasks",
              search: { environmentId, targetBotId: botId },
            })
          }
        >
          <PlusIcon className="size-3" />
          {gt("New trigger")}
        </Button>
      </div>
      {triggers.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">
          {gt("No event triggers bound to this Bot.")}
        </p>
      ) : (
        <div className="divide-y divide-border/50">
          {triggers.map((task) => (
            <BotEventTriggerRow key={task.id} environmentId={environmentId} task={task} />
          ))}
        </div>
      )}
    </section>
  );
}

/** One inheritable setting, or the settings only this Bot has (`solo`). */
export function BotRoutineTab({
  part,
  summaryOnly = false,
  workerModel,
  onWorkerModelChange,
  environmentId,
  bot,
  botModelSelection,
  botDisabled,
  patrolOn,
  onPatrolOnChange,
  patrolMode,
  onPatrolModeChange,
  patrolIntervalHoursInput,
  onPatrolIntervalHoursInputChange,
  patrolFrom,
  onPatrolFromChange,
  patrolTo,
  onPatrolToChange,
  patrolTimes,
  onPatrolTimesChange,
  patrolDays,
  onPatrolDaysChange,
  patrolFocus,
  onPatrolFocusChange,
  patrolling,
  onPatrolNow,
  tidyOn,
  onTidyOnChange,
  tidyTimeOfDay,
  onTidyTimeOfDayChange,
  tidyDays,
  onTidyDaysChange,
  tidyModel,
  onTidyModelChange,
  lastTidyTextFallback,
  tidying,
  onTidyNow,
  staleOn,
  onStaleOnChange,
  staleDaysInput,
  onStaleDaysInputChange,
  wrapUpOn,
  onWrapUpOnChange,
  workLimitInput,
  onWorkLimitInputChange,
}: {
  readonly part: BotOverrideKey | "solo";
  /** Renders just the value in effect, for a setting that follows the global defaults. */
  readonly summaryOnly?: boolean;
  readonly workerModel: ModelSelection | null;
  readonly onWorkerModelChange: (model: ModelSelection | null) => void;
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly botModelSelection: ModelSelection | null;
  readonly botDisabled: boolean;
  readonly patrolOn: boolean;
  readonly onPatrolOnChange: (on: boolean) => void;
  readonly patrolMode: BotPatrolMode;
  readonly onPatrolModeChange: (mode: BotPatrolMode) => void;
  readonly patrolIntervalHoursInput: string;
  readonly onPatrolIntervalHoursInputChange: (value: string) => void;
  readonly patrolFrom: string;
  readonly onPatrolFromChange: (value: string) => void;
  readonly patrolTo: string;
  readonly onPatrolToChange: (value: string) => void;
  readonly patrolTimes: ReadonlyArray<string>;
  readonly onPatrolTimesChange: (times: ReadonlyArray<string>) => void;
  readonly patrolDays: ReadonlyArray<BotWeekday>;
  readonly onPatrolDaysChange: (days: ReadonlyArray<BotWeekday>) => void;
  readonly patrolFocus: string;
  readonly onPatrolFocusChange: (focus: string) => void;
  readonly patrolling: boolean;
  readonly onPatrolNow: () => void;
  readonly tidyOn: boolean;
  readonly onTidyOnChange: (on: boolean) => void;
  readonly tidyTimeOfDay: string;
  readonly onTidyTimeOfDayChange: (value: string) => void;
  readonly tidyDays: ReadonlyArray<BotWeekday>;
  readonly onTidyDaysChange: (days: ReadonlyArray<BotWeekday>) => void;
  readonly tidyModel: ModelSelection | null;
  readonly onTidyModelChange: (model: ModelSelection | null) => void;
  readonly lastTidyTextFallback: string;
  readonly tidying: boolean;
  readonly onTidyNow: () => void;
  readonly staleOn: boolean;
  readonly onStaleOnChange: (on: boolean) => void;
  readonly staleDaysInput: string;
  readonly onStaleDaysInputChange: (value: string) => void;
  readonly wrapUpOn: boolean;
  readonly onWrapUpOnChange: (on: boolean) => void;
  readonly workLimitInput: string;
  readonly onWorkLimitInputChange: (value: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const botState = useBotCollabState(environmentId);
  const nowIso = useNowMinute();
  const nowMs = Date.parse(`${nowIso}Z`);
  const settings = useEnvironmentSettings(environmentId);
  const { timestampFormat } = settings;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    ProjectId.make(bot.projectId),
  );

  const [newPatrolTime, setNewPatrolTime] = useState("21:00");

  const serverTimeZone = botState.snapshot.timeZone;
  const { ianaTimeZone, label: timeZoneLabel } = resolveBotTimeZoneInfo(serverTimeZone, nowIso);
  const { weekday: todayWeekday, minutes: nowMinutes } = getWallClockInTimeZone(
    nowMs,
    serverTimeZone,
  );

  const parsedIntervalHours = clampBotPatrolIntervalHours(
    Number(patrolIntervalHoursInput),
    bot.patrol?.intervalHours ?? 4,
  );
  const normalizedFrom = normalizeBotTimeOfDay(patrolFrom) ?? bot.patrol?.from ?? "08:00";
  const normalizedTo = normalizeBotTimeOfDay(patrolTo) ?? bot.patrol?.to ?? "20:00";
  const patrolRunMinutes = computePatrolRunMinutes({
    mode: patrolMode,
    intervalHours: parsedIntervalHours,
    from: normalizedFrom,
    to: normalizedTo,
    times: patrolTimes,
  });

  const normalizedTidyTime = normalizeBotTimeOfDay(tidyTimeOfDay) ?? bot.tidy?.timeOfDay ?? "03:00";
  const tidyMinute = parseBotTimeOfDayMinutes(normalizedTidyTime);
  const tidyRunMinutes = tidyMinute === null ? [] : [tidyMinute];

  const patrolDaysSet = new Set(patrolDays);
  const tidyDaysSet = new Set(tidyDays);
  const showPatrolToday = !botDisabled && patrolOn && patrolDaysSet.has(todayWeekday);
  const showTidyToday = !botDisabled && tidyOn && tidyDaysSet.has(todayWeekday);

  const patrolDaysLabel = formatBotDaysSummary(patrolDays, messages);
  const tidyDaysLabel = formatBotDaysSummary(tidyDays, messages);

  const patrolParked = !botDisabled && patrolOn && bot.patrol.parked;
  const parkedText = gt("Resting", { $context: "patrol is parked until something new comes up" });
  const nextPatrolRun =
    !botDisabled && patrolOn && !patrolParked
      ? computeNextRoutineRun(patrolRunMinutes, patrolDays, nowMs, serverTimeZone)
      : null;
  const nextTidyRun =
    !botDisabled && tidyOn
      ? computeNextRoutineRun(tidyRunMinutes, tidyDays, nowMs, serverTimeZone)
      : null;
  const nextPatrolText = formatNextRoutineRunLabel(
    nextPatrolRun,
    timestampFormat,
    locale,
    messages,
  );
  const nextTidyText = formatNextRoutineRunLabel(nextTidyRun, timestampFormat, locale, messages);

  const timesSeparator = locale.startsWith("zh") ? "、" : ", ";
  const patrolWhenSummary =
    patrolMode === "times"
      ? patrolRunMinutes.length > 0
        ? patrolRunMinutes
            .map((minutes) => formatTimeOfDay(formatBotMinutesOfDay(minutes), timestampFormat))
            .join(timesSeparator)
        : gt("No times set")
      : gt("Every {hours, plural, one {{hours} hour} other {{hours} hours}} · {from}–{to}", {
          hours: parsedIntervalHours,
          from: formatTimeOfDay(normalizedFrom, timestampFormat),
          to: formatTimeOfDay(normalizedTo, timestampFormat),
        });

  const patrolSummary = botDisabled
    ? gt("Paused")
    : !patrolOn
      ? gt("Off")
      : patrolParked
        ? [patrolWhenSummary, patrolDaysLabel, parkedText].join(" · ")
        : gt("{when} · {days} · Next {next}", {
            when: patrolWhenSummary,
            days: patrolDaysLabel,
            next: nextPatrolText,
          });

  const tidyModelEntry = tidyModel
    ? instanceEntries.find((entry) => entry.instanceId === tidyModel.instanceId)
    : undefined;
  const tidyModelLabel =
    tidyModel === null
      ? gt("Follow this Bot's model")
      : (tidyModelEntry?.models.find((entry) => entry.slug === tidyModel.model)?.name ??
        tidyModel.model);
  const tidyFormattedTime = formatTimeOfDay(normalizedTidyTime, timestampFormat);
  const tidySummary = botDisabled
    ? gt("Paused")
    : !tidyOn
      ? gt("Off")
      : gt("{days} {time} · {model} · Next {next}", {
          days: tidyDaysLabel,
          time: tidyFormattedTime,
          model: tidyModelLabel,
          next: nextTidyText,
        });

  const lastPatrolAt = bot.patrol.lastPatrolAt
    ? formatDayAwareTimestamp(
        bot.patrol.lastPatrolAt,
        timestampFormat,
        nowMs,
        ianaTimeZone,
        messages,
      )
    : null;
  let patrolCountsText = "";
  if (
    lastPatrolAt &&
    bot.patrol.lastPatrolLookedAt !== null &&
    bot.patrol.lastPatrolFound !== null
  ) {
    const checked = gt("{count, plural, one {{count} place} other {{count} places}}", {
      count: bot.patrol.lastPatrolLookedAt,
    });
    const found = gt("{count, plural, one {{count} item} other {{count} items}}", {
      count: bot.patrol.lastPatrolFound,
    });
    patrolCountsText = gt("Last patrol {time}: checked {checked}, found {found}", {
      time: lastPatrolAt,
      checked,
      found,
    });
  } else if (lastPatrolAt) {
    patrolCountsText = gt("Last patrol {time}", { time: lastPatrolAt });
  } else {
    patrolCountsText = gt("Not patrolled yet");
  }

  const patrolStatusLine = botDisabled
    ? gt("{patrolInfo} · Paused", { patrolInfo: patrolCountsText })
    : patrolParked
      ? [patrolCountsText, parkedText].join(" · ")
      : patrolOn
        ? gt("{patrolInfo} · Next {next}", { patrolInfo: patrolCountsText, next: nextPatrolText })
        : gt("{patrolInfo} · Off", { patrolInfo: patrolCountsText });

  const lastTidyAt = bot.tidy.lastTidyAt
    ? formatDayAwareTimestamp(bot.tidy.lastTidyAt, timestampFormat, nowMs, ianaTimeZone, messages)
    : null;
  const tidyMetaBase = lastTidyAt
    ? bot.tidy.lastTidySummary
      ? gt("Last tidied {time}: {summary}", { time: lastTidyAt, summary: bot.tidy.lastTidySummary })
      : gt("Last tidied {time}", { time: lastTidyAt })
    : lastTidyTextFallback;
  const tidyStatusLine = botDisabled
    ? gt("{tidyInfo} · Paused", { tidyInfo: tidyMetaBase })
    : tidyOn
      ? gt("{tidyInfo} · Next {next}", { tidyInfo: tidyMetaBase, next: nextTidyText })
      : gt("{tidyInfo} · Off", { tidyInfo: tidyMetaBase });

  const handleAddPatrolTime = () => {
    const normalized = normalizeBotTimeOfDay(newPatrolTime);
    if (!normalized || patrolTimes.length >= BOT_PATROL_MAX_FIXED_TIMES) return;
    if (patrolTimes.includes(normalized)) return;
    onPatrolTimesChange(normalizeBotTimesList([...patrolTimes, normalized]));
  };

  const nowTimeText = formatTimeOfDay(formatBotMinutesOfDay(nowMinutes), timestampFormat);
  const todayLabel = timeZoneLabel
    ? gt("Today · {weekday} · Now {time} ({zone})", {
        weekday: formatShortCalendarWeekday(todayWeekday, locale),
        time: nowTimeText,
        zone: timeZoneLabel,
      })
    : gt("Today · {weekday} · Now {time}", {
        weekday: formatShortCalendarWeekday(todayWeekday, locale),
        time: nowTimeText,
      });

  const todayScheduleEntries = [
    ...(showPatrolToday
      ? patrolRunMinutes.map((minutes) => ({ kind: "patrol" as const, minutes }))
      : []),
    ...(showTidyToday ? tidyRunMinutes.map((minutes) => ({ kind: "tidy" as const, minutes })) : []),
  ].toSorted((a, b) => a.minutes - b.minutes || (a.kind === "patrol" ? -1 : 1));

  const intervalHoursEl = (
    <Input
      id="bot-patrol-hours"
      type="number"
      nativeInput
      size="sm"
      font="mono"
      min={BOT_PATROL_INTERVAL_MIN_HOURS}
      max={BOT_PATROL_INTERVAL_MAX_HOURS}
      step={1}
      disabled={!patrolOn}
      aria-label={gt("Interval in hours")}
      className="w-16 text-center"
      value={patrolIntervalHoursInput}
      onChange={(event) => onPatrolIntervalHoursInputChange(event.target.value)}
      onBlur={() => {
        const parsed = Number(patrolIntervalHoursInput);
        const fallback = bot.patrol?.intervalHours ?? 4;
        const next = String(
          !Number.isFinite(parsed) || patrolIntervalHoursInput.trim() === ""
            ? fallback
            : clampBotPatrolIntervalHours(parsed, fallback),
        );
        if (next !== patrolIntervalHoursInput) onPatrolIntervalHoursInputChange(next);
      }}
    />
  );

  const fromInputEl = (
    <TimeField
      id="bot-patrol-from"
      size="sm"
      disabled={!patrolOn}
      aria-label={gt("Start time")}
      className="w-24"
      value={patrolFrom}
      onChange={onPatrolFromChange}
    />
  );

  const toInputEl = (
    <TimeField
      id="bot-patrol-to"
      size="sm"
      disabled={!patrolOn}
      aria-label={gt("End time")}
      className="w-24"
      value={patrolTo}
      onChange={onPatrolToChange}
    />
  );

  const staleDaysEl = (
    <Input
      id="bot-stale-days"
      type="number"
      nativeInput
      size="sm"
      font="mono"
      min={BOT_STALE_AFTER_DAYS_MIN}
      max={BOT_STALE_AFTER_DAYS_MAX}
      step={1}
      disabled={!staleOn}
      aria-label={gt("Days without movement before marking stale")}
      className="w-14 text-center"
      value={staleDaysInput}
      onChange={(event) => onStaleDaysInputChange(event.target.value)}
      onBlur={() => {
        const parsed = Number(staleDaysInput);
        const next = String(
          !Number.isFinite(parsed) || staleDaysInput.trim() === ""
            ? (bot.staleItems?.days ?? bot.staleAfterDays ?? DEFAULT_BOT_STALE_AFTER_DAYS)
            : Math.min(
                BOT_STALE_AFTER_DAYS_MAX,
                Math.max(BOT_STALE_AFTER_DAYS_MIN, Math.round(parsed)),
              ),
        );
        if (next !== staleDaysInput) onStaleDaysInputChange(next);
      }}
    />
  );

  const patrolFromMin = parseBotTimeOfDayMinutes(normalizedFrom);
  const patrolToMin = parseBotTimeOfDayMinutes(normalizedTo);
  const showActiveWindow =
    patrolMode === "interval" &&
    showPatrolToday &&
    patrolFromMin !== null &&
    patrolToMin !== null &&
    patrolFromMin < patrolToMin;
  const weekdaysPreset = BOT_WEEKDAY_ORDER_MON_FIRST.slice(0, 5);

  if (summaryOnly) {
    const workerModelEntry = workerModel
      ? instanceEntries.find((entry) => entry.instanceId === workerModel.instanceId)
      : undefined;
    const workLimit = Number(workLimitInput);
    switch (part) {
      case "workerModelSelection": {
        if (workerModel === null) return gt("Follow this Bot's model");
        const label =
          workerModelEntry?.models.find((entry) => entry.slug === workerModel.model)?.name ??
          workerModel.model;
        if (!isModelSelectionUnavailable(workerModel, providers.length, instanceEntries)) {
          return label;
        }
        return (
          <>
            {label}
            <span className="block text-warning">
              {gt("Unavailable, using the Bot's own model.")}
            </span>
          </>
        );
      }
      case "patrol":
        return patrolSummary;
      case "tidy":
        return tidySummary;
      case "staleItems":
        return staleOn
          ? gt("{days, plural, one {{days} day} other {{days} days}} without movement", {
              days: Number(staleDaysInput),
            })
          : gt("Off");
      case "wrapUp":
        return wrapUpOn ? gt("On", { $context: "setting is switched on" }) : gt("Off");
      case "workLimitMinutes":
        return workLimit > 0
          ? gt("{minutes, plural, one {{minutes} minute} other {{minutes} minutes}}", {
              minutes: workLimit,
            })
          : gt("Off");
      case "solo":
        return null;
    }
  }

  if (part === "workerModelSelection") {
    return (
      <div className="flex flex-col gap-2">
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
          onChange={onWorkerModelChange}
          unavailableHint={gt("Unavailable, using the Bot's own model.")}
        />
      </div>
    );
  }

  if (part === "patrol") {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
            {patrolSummary}
          </span>
          <Switch
            aria-label={gt("Enable patrol")}
            checked={patrolOn}
            onCheckedChange={onPatrolOnChange}
          />
        </div>
        <section
          aria-label={gt("Today's schedule")}
          className="flex flex-col gap-2 rounded-xl bg-muted/35 px-4 pt-3.5 pb-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground tabular-nums">{todayLabel}</span>
            <div className="flex items-center gap-3.5 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full bg-primary" />
                {gt("Patrol")}
              </span>
              <span className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-xs bg-warning" />
                {gt("Memory upkeep")}
              </span>
            </div>
          </div>
          <div aria-hidden="true" className="relative h-7">
            <div className="absolute inset-x-0 top-[13px] h-0.5 rounded-full bg-border" />
            {showActiveWindow ? (
              <div
                className="absolute top-[11px] h-2 rounded-full bg-primary/18"
                style={{
                  left: timelinePercent(patrolFromMin),
                  width: `${(((patrolToMin - patrolFromMin) / 1440) * 100).toFixed(2)}%`,
                }}
              />
            ) : null}
            <div
              className="absolute top-0 bottom-0 w-px bg-info/70"
              style={{ left: timelinePercent(nowMinutes) }}
            >
              <span className="absolute top-0 left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-info" />
            </div>
            {showPatrolToday
              ? patrolRunMinutes.map((minutes) => {
                  const label = formatTimeOfDay(formatBotMinutesOfDay(minutes), timestampFormat);
                  return (
                    <SharedTooltipTrigger
                      key={`p-${minutes}`}
                      render={
                        <span
                          className={cn(
                            "absolute top-[9px] -ml-[5px] size-2.5 rounded-full ring-2 ring-background",
                            minutes < nowMinutes ? "bg-primary/45" : "bg-primary",
                          )}
                          style={{ left: timelinePercent(minutes) }}
                        />
                      }
                      label={gt("Patrol {time}", { time: label })}
                    />
                  );
                })
              : null}
            {showTidyToday
              ? tidyRunMinutes.map((minutes) => {
                  const label = formatTimeOfDay(formatBotMinutesOfDay(minutes), timestampFormat);
                  return (
                    <SharedTooltipTrigger
                      key={`t-${minutes}`}
                      render={
                        <span
                          className={cn(
                            "absolute top-[9px] -ml-[5px] size-2.5 rounded-xs ring-2 ring-background",
                            minutes < nowMinutes ? "bg-warning/45" : "bg-warning",
                          )}
                          style={{ left: timelinePercent(minutes) }}
                        />
                      }
                      label={gt("Memory upkeep {time}", { time: label })}
                    />
                  );
                })
              : null}
          </div>
          <div
            aria-hidden="true"
            className="grid grid-cols-5 text-2xs text-muted-foreground tabular-nums"
          >
            <span>0:00</span>
            <span className="-translate-x-[38%] text-center">6:00</span>
            <span className="text-center">12:00</span>
            <span className="translate-x-[38%] text-center">18:00</span>
            <span className="text-right">24:00</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pt-1">
            {todayScheduleEntries.length > 0 ? (
              <ul
                aria-label={gt("Today's scheduled times")}
                className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-2xs text-muted-foreground tabular-nums"
              >
                {todayScheduleEntries.map((entry) => {
                  const label = formatTimeOfDay(
                    formatBotMinutesOfDay(entry.minutes),
                    timestampFormat,
                  );
                  return (
                    <li
                      key={`${entry.kind}-${entry.minutes}`}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md bg-background/60 px-1.5 py-0.5",
                        entry.minutes < nowMinutes && "opacity-60",
                      )}
                    >
                      <span
                        aria-hidden
                        className={
                          entry.kind === "patrol"
                            ? "size-1.5 rounded-full bg-primary"
                            : "size-1.5 rounded-xs bg-warning"
                        }
                      />
                      <span>
                        <span className="sr-only">
                          {entry.kind === "patrol" ? gt("Patrol") : gt("Memory upkeep")}{" "}
                        </span>
                        {label}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="m-0 text-2xs text-muted-foreground">{gt("No runs scheduled today")}</p>
            )}
            {nextPatrolRun ? (
              <span className="text-2xs font-medium text-primary tabular-nums">
                {gt("Next {next}", { next: nextPatrolText })}
              </span>
            ) : null}
          </div>
        </section>

        <div className="flex flex-col gap-2">
          <span className="text-xs text-muted-foreground">
            {gt("When", { $context: "when a schedule runs" })}
          </span>
          <ToggleGroup
            variant="segmented"
            disabled={!patrolOn}
            aria-label={gt("Patrol schedule mode")}
            value={[patrolMode]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "interval" || next === "times") onPatrolModeChange(next);
            }}
          >
            <Toggle value="interval">{gt("At intervals")}</Toggle>
            <Toggle value="times">{gt("Fixed times")}</Toggle>
          </ToggleGroup>

          {patrolMode === "interval" ? (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-foreground">
              <T>
                Every <Var>{intervalHoursEl}</Var> hours, from <Var>{fromInputEl}</Var> to{" "}
                <Var>{toInputEl}</Var>
              </T>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {patrolTimes.map((time) => {
                const label = formatTimeOfDay(time, timestampFormat);
                return (
                  <span
                    key={time}
                    className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-primary/14 ps-3 pe-1 text-xs font-medium text-foreground tabular-nums"
                  >
                    <span>{label}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={!patrolOn}
                      aria-label={gt("Remove {time}", { time: label })}
                      onClick={() =>
                        onPatrolTimesChange(patrolTimes.filter((entry) => entry !== time))
                      }
                    >
                      <XIcon className="size-3" />
                    </Button>
                  </span>
                );
              })}
              <div className="inline-flex items-center gap-1.5">
                <TimeField
                  id="bot-patrol-new-time"
                  size="sm"
                  disabled={!patrolOn}
                  aria-label={gt("New patrol time")}
                  className="w-24"
                  value={newPatrolTime}
                  onChange={setNewPatrolTime}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    !patrolOn ||
                    !normalizeBotTimeOfDay(newPatrolTime) ||
                    patrolTimes.length >= BOT_PATROL_MAX_FIXED_TIMES
                  }
                  onClick={handleAddPatrolTime}
                >
                  {gt("Add")}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {gt("Which days · {days}", { days: patrolDaysLabel })}
            </span>
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost-muted"
                size="compact"
                disabled={!patrolOn}
                onClick={() => onPatrolDaysChange(BOT_WEEKDAY_ORDER_MON_FIRST)}
              >
                {gt("Every day")}
              </Button>
              <Button
                type="button"
                variant="ghost-muted"
                size="compact"
                disabled={!patrolOn}
                onClick={() => onPatrolDaysChange(weekdaysPreset)}
              >
                {gt("Weekdays")}
              </Button>
            </div>
          </div>
          <WeekdayToggleRow
            ariaLabel={gt("Patrol days")}
            disabled={!patrolOn}
            days={patrolDays}
            onChange={onPatrolDaysChange}
          />
        </div>
      </div>
    );
  }

  if (part === "tidy") {
    return (
      <div className="flex flex-col gap-3.5">
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
            {tidySummary}
          </span>
          <Switch
            aria-label={gt("Memory upkeep")}
            checked={tidyOn}
            onCheckedChange={onTidyOnChange}
          />
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="bot-tidy-time" className="text-xs text-muted-foreground">
              {gt("Time", { $context: "time of day to run memory upkeep" })}
            </label>
            <TimeField
              id="bot-tidy-time"
              size="sm"
              disabled={!tidyOn}
              className="w-24"
              value={tidyTimeOfDay}
              onChange={onTidyTimeOfDayChange}
            />
          </div>
          <div className="flex min-w-48 flex-1 flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{gt("Which model")}</span>
            <BotModelSelectionControl
              environmentId={environmentId}
              projectId={bot.projectId}
              botModelSelection={botModelSelection}
              value={tidyModel}
              onChange={onTidyModelChange}
              disabled={!tidyOn}
            />
          </div>
          <div className="flex min-w-64 flex-1 flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              {gt("Which days · {days}", { days: tidyDaysLabel })}
            </span>
            <WeekdayToggleRow
              compact
              ariaLabel={gt("Memory upkeep days")}
              disabled={!tidyOn}
              days={tidyDays}
              onChange={onTidyDaysChange}
            />
          </div>
        </div>
      </div>
    );
  }

  if (part === "staleItems") {
    return (
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <T>
            Move from In progress to Stale after <Var>{staleDaysEl}</Var> days without movement
          </T>
        </div>
        <Switch
          aria-label={gt("Enable stale items")}
          checked={staleOn}
          onCheckedChange={onStaleOnChange}
        />
      </div>
    );
  }

  if (part === "wrapUp") {
    return (
      <div className="flex items-center gap-3">
        <p className="m-0 min-w-0 flex-1 text-xs text-muted-foreground">
          {gt("Fold finished items with a short summary as soon as nothing is running")}
        </p>
        <Switch
          aria-label={gt("Enable wrap-up when idle")}
          checked={wrapUpOn}
          onCheckedChange={onWrapUpOnChange}
        />
      </div>
    );
  }

  if (part === "workLimitMinutes") {
    return (
      <div className="flex items-center gap-3">
        <p className="m-0 min-w-0 flex-1 text-xs text-muted-foreground">
          {gt("Minutes of work before a worker wakes this Bot; 0 turns it off")}
        </p>
        <Input
          nativeInput
          size="sm"
          font="mono"
          min={0}
          max={1440}
          step={1}
          aria-label={gt("Minutes of work before a worker wakes this Bot")}
          className="w-16 text-center"
          value={workLimitInput}
          onChange={(event) => onWorkLimitInputChange(event.target.value)}
          onBlur={() => {
            const parsed = Number(workLimitInput);
            const next = String(
              !Number.isFinite(parsed) || workLimitInput.trim() === ""
                ? (bot.workLimitMinutes ?? 0)
                : Math.min(1440, Math.max(0, Math.round(parsed))),
            );
            if (next !== workLimitInput) onWorkLimitInputChange(next);
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="bot-patrol-focus" className="text-xs font-medium text-foreground">
          {gt("Focus (optional)")}
        </label>
        <Textarea
          id="bot-patrol-focus"
          rows={2}
          value={patrolFocus}
          onChange={(event) => onPatrolFocusChange(event.target.value)}
          placeholder={gt("Expiring certificates, disk usage, failed scheduled jobs")}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground tabular-nums">
          {patrolStatusLine}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={patrolling || botDisabled}
          onClick={onPatrolNow}
        >
          {gt("Patrol now")}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground tabular-nums">
          {tidyStatusLine}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={tidying || botDisabled}
          onClick={onTidyNow}
        >
          {gt("Tidy now")}
        </Button>
      </div>

      <BotEventTriggersSection environmentId={environmentId} botId={bot.id} />
    </div>
  );
}
