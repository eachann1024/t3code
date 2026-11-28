import { useAtomValue } from "@effect/atom-react";
import {
  BOT_PATROL_INTERVAL_MAX_HOURS,
  BOT_PATROL_INTERVAL_MIN_HOURS,
  BOT_PATROL_MAX_FIXED_TIMES,
  BOT_STALE_AFTER_DAYS_MAX,
  BOT_STALE_AFTER_DAYS_MIN,
  BOT_WRAP_UP_THRESHOLD_MAX,
  BOT_WRAP_UP_THRESHOLD_MIN,
  DEFAULT_BOT_WRAP_UP,
  BOT_WEEKDAY_ORDER_MON_FIRST,
  DEFAULT_BOT_STALE_AFTER_DAYS,
  type BotPatrolMode,
  type BotWeekday,
  type EnvironmentId,
  type ModelSelection,
  ProjectId,
  type ProviderInstanceId,
  clampBotPatrolIntervalHours,
  computePatrolRunMinutes,
  formatBotMinutesOfDay,
  normalizeBotTimeOfDay,
  normalizeBotTimesList,
  normalizeBotWeekdays,
  parseBotTimeOfDayMinutes,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, Var, useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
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
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { formatDayAwareTimestamp, formatTimeOfDay } from "../timestampFormat";
import { cn } from "~/lib/utils";
import {
  computeNextRoutineRun,
  formatBotDaysSummary,
  formatNextRoutineRunLabel,
  formatShortCalendarWeekday,
  fullWeekdayLabel,
  getWallClockInTimeZone,
  resolveBotTimeZoneInfo,
  shortWeekdayToggleLabel,
  timelinePercent,
} from "./botRoutine.logic";
import { useBotCollabState } from "./botCollabClient";
import type { BotRecord } from "./types";

type RoutineAccordionSection = "patrol" | "tidy" | null;

export function BotModelSelectionControl({
  environmentId,
  projectId,
  botModelSelection,
  value,
  onChange,
  disabled = false,
  unavailableHint,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly botModelSelection: ModelSelection | null;
  readonly value: ModelSelection | null;
  readonly onChange: (model: ModelSelection | null) => void;
  readonly disabled?: boolean;
  readonly unavailableHint?: string;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    ProjectId.make(projectId),
  );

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
    providers.length > 0 &&
    (!activeEntry ||
      !activeEntry.enabled ||
      !activeEntry.installed ||
      !activeEntry.isAvailable ||
      (activeEntry.models.length > 0 &&
        !activeEntry.models.some((model) => model.slug === value.model)));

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
          {...(value === null ? { triggerLabel: gt("Follow this Bot's model") } : {})}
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
        {value !== null ? (
          <SettingResetButton
            ariaLabel={gt("Use the Bot's own model")}
            tooltip={gt("Use the Bot's own model")}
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
}: {
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly onChange: (days: ReadonlyArray<BotWeekday>) => void;
}) {
  const messages = useMessages();

  return (
    <ToggleGroup
      multiple
      variant="outline"
      size="sm"
      disabled={disabled}
      aria-label={ariaLabel}
      value={days.map(String)}
      onValueChange={(values) => onChange(normalizeBotWeekdays(values.map(Number)))}
    >
      {BOT_WEEKDAY_ORDER_MON_FIRST.map((day) => (
        <Toggle
          key={day}
          value={String(day)}
          aria-label={fullWeekdayLabel(day, messages)}
          className="min-w-9"
        >
          {shortWeekdayToggleLabel(day, messages)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

export function BotRoutineTab({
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
  wrapUpThresholdInput,
  onWrapUpThresholdInputChange,
}: {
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
  readonly wrapUpThresholdInput: string;
  readonly onWrapUpThresholdInputChange: (value: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const botState = useBotCollabState(environmentId);
  const nowIso = useNowMinute();
  const nowMs = Date.parse(nowIso);
  const settings = useEnvironmentSettings(environmentId);
  const { timestampFormat } = settings;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    ProjectId.make(bot.projectId),
  );

  const [openSection, setOpenSection] = useState<RoutineAccordionSection>("patrol");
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

  const nextPatrolRun =
    !botDisabled && patrolOn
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
        if (!Number.isFinite(parsed) || patrolIntervalHoursInput.trim() === "") {
          onPatrolIntervalHoursInputChange(String(bot.patrol?.intervalHours ?? 4));
          return;
        }
        onPatrolIntervalHoursInputChange(
          String(clampBotPatrolIntervalHours(parsed, bot.patrol?.intervalHours ?? 4)),
        );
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
        if (!Number.isFinite(parsed) || staleDaysInput.trim() === "") {
          onStaleDaysInputChange(
            String(bot.staleItems?.days ?? bot.staleAfterDays ?? DEFAULT_BOT_STALE_AFTER_DAYS),
          );
          return;
        }
        const clamped = Math.min(
          BOT_STALE_AFTER_DAYS_MAX,
          Math.max(BOT_STALE_AFTER_DAYS_MIN, Math.round(parsed)),
        );
        onStaleDaysInputChange(String(clamped));
      }}
    />
  );

  const wrapUpThresholdEl = (
    <Input
      id="bot-wrap-up-threshold"
      type="number"
      nativeInput
      size="sm"
      font="mono"
      min={BOT_WRAP_UP_THRESHOLD_MIN}
      max={BOT_WRAP_UP_THRESHOLD_MAX}
      step={5}
      disabled={!wrapUpOn}
      aria-label={gt("Context use that starts a wrap-up, in percent")}
      className="w-14 text-center"
      value={wrapUpThresholdInput}
      onChange={(event) => onWrapUpThresholdInputChange(event.target.value)}
      onBlur={() => {
        const parsed = Number(wrapUpThresholdInput);
        if (!Number.isFinite(parsed) || wrapUpThresholdInput.trim() === "") {
          onWrapUpThresholdInputChange(
            String(bot.wrapUp?.thresholdPercent ?? DEFAULT_BOT_WRAP_UP.thresholdPercent),
          );
          return;
        }
        onWrapUpThresholdInputChange(
          String(
            Math.min(
              BOT_WRAP_UP_THRESHOLD_MAX,
              Math.max(BOT_WRAP_UP_THRESHOLD_MIN, Math.round(parsed)),
            ),
          ),
        );
      }}
    />
  );

  return (
    <div className="flex flex-col gap-3.5">
      <section
        aria-label={gt("Today's schedule")}
        className="flex flex-col gap-2 rounded-xl border border-border bg-muted/30 px-4 pt-3 pb-2.5"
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
          <div
            className="absolute top-1 bottom-1 w-0 border-l border-dashed border-muted-foreground/80"
            style={{ left: timelinePercent(nowMinutes) }}
          />
          {showPatrolToday
            ? patrolRunMinutes.map((minutes) => {
                const label = formatTimeOfDay(formatBotMinutesOfDay(minutes), timestampFormat);
                return (
                  <SharedTooltipTrigger
                    key={`p-${minutes}`}
                    render={
                      <span
                        className="absolute top-[9px] -ml-[5px] size-2.5 rounded-full bg-primary ring-2 ring-background"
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
                        className="absolute top-[9px] -ml-[5px] size-2.5 rounded-xs bg-warning ring-2 ring-background"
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
        {todayScheduleEntries.length > 0 ? (
          <ul
            aria-label={gt("Today's scheduled times")}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-2xs text-muted-foreground tabular-nums"
          >
            {todayScheduleEntries.map((entry) => {
              const label = formatTimeOfDay(formatBotMinutesOfDay(entry.minutes), timestampFormat);
              return (
                <li
                  key={`${entry.kind}-${entry.minutes}`}
                  className="inline-flex items-center gap-1"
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
          <p className="pt-0.5 text-2xs text-muted-foreground">{gt("No runs scheduled today")}</p>
        )}
      </section>

      <section className="rounded-xl border border-border">
        <Collapsible
          open={openSection === "patrol"}
          onOpenChange={(open) => setOpenSection(open ? "patrol" : null)}
        >
          <div className="flex items-center gap-2 px-2 py-1">
            <h2 className="m-0 min-w-0 flex-1 text-sm">
              <CollapsibleTrigger className="flex min-h-13 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <ChevronRightIcon
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
                    openSection === "patrol" && "rotate-90",
                  )}
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm font-semibold text-foreground">{gt("Patrol")}</span>
                  <span className="truncate text-xs font-normal text-muted-foreground tabular-nums">
                    {patrolSummary}
                  </span>
                </span>
              </CollapsibleTrigger>
            </h2>
            <div className="pe-2">
              <Switch
                aria-label={gt("Enable patrol")}
                checked={patrolOn}
                onCheckedChange={onPatrolOnChange}
              />
            </div>
          </div>

          <CollapsiblePanel>
            <div className="flex flex-col gap-3.5 px-4 pt-1 pb-4 pl-10.5">
              <p className="text-xs text-muted-foreground">
                {gt("Looks around on a schedule and acts on what needs doing without asking you.")}
              </p>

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
                  <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
                    <T>
                      Every <Var>{intervalHoursEl}</Var> hours, from <Var>{fromInputEl}</Var> to{" "}
                      <Var>{toInputEl}</Var>
                    </T>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {patrolTimes.map((time) => {
                      const label = formatTimeOfDay(time, timestampFormat);
                      return (
                        <span
                          key={time}
                          className="inline-flex h-8 items-center gap-0.5 rounded-full border border-primary/25 bg-primary/10 ps-3 pe-1 text-xs font-medium text-foreground tabular-nums"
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
                <span className="text-xs text-muted-foreground">
                  {gt("Which days · {days}", { days: patrolDaysLabel })}
                </span>
                <WeekdayToggleRow
                  ariaLabel={gt("Patrol days")}
                  disabled={!patrolOn}
                  days={patrolDays}
                  onChange={onPatrolDaysChange}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="bot-patrol-focus" className="text-xs text-muted-foreground">
                  {gt("What to focus on (optional, otherwise it decides from its role)")}
                </label>
                <Textarea
                  id="bot-patrol-focus"
                  rows={2}
                  disabled={!patrolOn}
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
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      <section className="rounded-xl border border-border">
        <Collapsible
          open={openSection === "tidy"}
          onOpenChange={(open) => setOpenSection(open ? "tidy" : null)}
        >
          <div className="flex items-center gap-2 px-2 py-1">
            <h2 className="m-0 min-w-0 flex-1 text-sm">
              <CollapsibleTrigger className="flex min-h-13 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <ChevronRightIcon
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
                    openSection === "tidy" && "rotate-90",
                  )}
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm font-semibold text-foreground">
                    {gt("Memory upkeep")}
                  </span>
                  <span className="truncate text-xs font-normal text-muted-foreground tabular-nums">
                    {tidySummary}
                  </span>
                </span>
              </CollapsibleTrigger>
            </h2>
            <div className="pe-2">
              <Switch
                aria-label={gt("Memory upkeep")}
                checked={tidyOn}
                onCheckedChange={onTidyOnChange}
              />
            </div>
          </div>

          <CollapsiblePanel>
            <div className="flex flex-col gap-3.5 px-4 pt-1 pb-4 pl-10.5">
              <p className="text-xs text-muted-foreground">
                {gt(
                  "Only adopts what you said directly; changes at most a fifth at a time, and every change can be undone.",
                )}
              </p>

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
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs text-muted-foreground">
                  {gt("Which days · {days}", { days: tidyDaysLabel })}
                </span>
                <WeekdayToggleRow
                  ariaLabel={gt("Memory upkeep days")}
                  disabled={!tidyOn}
                  days={tidyDays}
                  onChange={onTidyDaysChange}
                />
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
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      <section className="flex items-center gap-3 rounded-xl border border-border px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-sm font-semibold text-foreground">{gt("Stale items")}</h2>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <T>
              Move from In progress to Stale after <Var>{staleDaysEl}</Var> days without movement
            </T>
          </div>
        </div>
        <Switch
          aria-label={gt("Enable stale items")}
          checked={staleOn}
          onCheckedChange={onStaleOnChange}
        />
      </section>

      <section className="flex items-center gap-3 rounded-xl border border-border px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-sm font-semibold text-foreground">
            {gt("Wrap up and fold context when idle")}
          </h2>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <T>
              Fold finished items once context passes <Var>{wrapUpThresholdEl}</Var>% and nothing is
              running
            </T>
          </div>
        </div>
        <Switch
          aria-label={gt("Enable wrap-up when idle")}
          checked={wrapUpOn}
          onCheckedChange={onWrapUpOnChange}
        />
      </section>
    </div>
  );
}
