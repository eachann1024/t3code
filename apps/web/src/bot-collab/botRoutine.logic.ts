import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  type BotEventActionTier,
  type BotWeekday,
  type ScheduledTask,
  type ScheduledTaskHealthStatus,
  type ScheduledTaskReplayResult,
  formatBotMinutesOfDay,
  normalizeBotWeekdays,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../i18n/messages";
import { formatTimeOfDay } from "../timestampFormat";

function monFirstRank(day: BotWeekday): number {
  switch (day) {
    case 1:
      return 0;
    case 2:
      return 1;
    case 3:
      return 2;
    case 4:
      return 3;
    case 5:
      return 4;
    case 6:
      return 5;
    default:
      return 6;
  }
}

export function shortWeekdayToggleLabel(day: BotWeekday, resolve: MessageResolver = m): string {
  switch (day) {
    case 0:
      return resolve(msg("Sun", { $context: "short weekday toggle button" }));
    case 1:
      return resolve(msg("Mon", { $context: "short weekday toggle button" }));
    case 2:
      return resolve(msg("Tue", { $context: "short weekday toggle button" }));
    case 3:
      return resolve(msg("Wed", { $context: "short weekday toggle button" }));
    case 4:
      return resolve(msg("Thu", { $context: "short weekday toggle button" }));
    case 5:
      return resolve(msg("Fri", { $context: "short weekday toggle button" }));
    default:
      return resolve(msg("Sat", { $context: "short weekday toggle button" }));
  }
}

export function fullWeekdayLabel(day: BotWeekday, resolve: MessageResolver = m): string {
  switch (day) {
    case 0:
      return resolve(msg("Sunday"));
    case 1:
      return resolve(msg("Monday"));
    case 2:
      return resolve(msg("Tuesday"));
    case 3:
      return resolve(msg("Wednesday"));
    case 4:
      return resolve(msg("Thursday"));
    case 5:
      return resolve(msg("Friday"));
    default:
      return resolve(msg("Saturday"));
  }
}

export function formatBotDaysSummary(
  days: ReadonlyArray<BotWeekday>,
  resolve: MessageResolver = m,
): string {
  const normalized = normalizeBotWeekdays(days);
  if (normalized.length === 7) return resolve(msg("Every day"));
  if (normalized.length === 0) return resolve(msg("Paused"));
  if (
    normalized.length === 5 &&
    normalized[0] === 1 &&
    normalized[1] === 2 &&
    normalized[2] === 3 &&
    normalized[3] === 4 &&
    normalized[4] === 5
  ) {
    return resolve(msg("Weekdays"));
  }
  if (normalized.length === 2 && normalized[0] === 0 && normalized[1] === 6) {
    return resolve(msg("Weekends"));
  }

  const ordered = [...normalized].sort((a, b) => monFirstRank(a) - monFirstRank(b));
  const separator = resolve(msg(", ", { $context: "weekday list separator" }));
  const joined = ordered.map((day) => shortWeekdayToggleLabel(day, resolve)).join(separator);
  return resolve(
    msg("{days}", {
      days: joined,
      $context: "selected weekdays list, e.g. Mon, Wed, Fri; prefix with 周 in Chinese",
    }),
  );
}

export interface ComputedRoutineRun {
  readonly dayOffset: number;
  readonly weekday: BotWeekday;
  readonly minutes: number;
}

const SHORT_WEEKDAY_TO_INDEX: Readonly<Record<string, BotWeekday>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseFixedOffsetMinutes(timeZone: string): number | null {
  if (timeZone === "UTC" || timeZone === "Etc/UTC" || timeZone === "GMT") return 0;
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(timeZone.trim());
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function isValidIanaTimeZone(timeZone: string | undefined): timeZone is string {
  if (!timeZone) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function resolveBotTimeZoneInfo(
  timeZone: string | undefined,
  referenceIso?: string | null,
): { readonly ianaTimeZone: string | undefined; readonly label: string | undefined } {
  if (!timeZone) return { ianaTimeZone: undefined, label: undefined };
  const ianaTimeZone = isValidIanaTimeZone(timeZone) ? timeZone : undefined;
  const label =
    scheduleTimeZoneLabel(timeZone, referenceIso) ??
    (parseFixedOffsetMinutes(timeZone) !== null ? `UTC${timeZone}` : undefined);
  return { ianaTimeZone, label };
}

export function getWallClockInTimeZone(
  nowMs: number,
  timeZone?: string,
): { readonly weekday: BotWeekday; readonly minutes: number } {
  if (timeZone) {
    if (isValidIanaTimeZone(timeZone)) {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(nowMs));
      const weekdayStr = parts.find((part) => part.type === "weekday")?.value;
      const hour = Number(parts.find((part) => part.type === "hour")?.value);
      const minute = Number(parts.find((part) => part.type === "minute")?.value);
      const weekday = weekdayStr ? SHORT_WEEKDAY_TO_INDEX[weekdayStr] : undefined;
      if (weekday !== undefined && Number.isInteger(hour) && Number.isInteger(minute)) {
        return { weekday, minutes: (hour % 24) * 60 + minute };
      }
    }
    const offsetMinutes = parseFixedOffsetMinutes(timeZone);
    if (offsetMinutes !== null) {
      const shifted = new Date(nowMs + offsetMinutes * 60_000);
      return {
        weekday: shifted.getUTCDay() as BotWeekday,
        minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
      };
    }
  }
  const now = new Date(nowMs);
  return {
    weekday: now.getDay() as BotWeekday,
    minutes: now.getHours() * 60 + now.getMinutes(),
  };
}

export function computeNextRoutineRun(
  runMinutes: ReadonlyArray<number>,
  days: ReadonlyArray<BotWeekday>,
  nowMs: number,
  timeZone?: string,
): ComputedRoutineRun | null {
  const normalizedDays = normalizeBotWeekdays(days);
  if (runMinutes.length === 0 || normalizedDays.length === 0) return null;
  const sortedMinutes = [...new Set(runMinutes)].sort((a, b) => a - b);
  const daySet = new Set<number>(normalizedDays);
  const { weekday: today, minutes: nowMinutes } = getWallClockInTimeZone(nowMs, timeZone);

  for (let offset = 0; offset <= 7; offset += 1) {
    const weekday = ((today + offset) % 7) as BotWeekday;
    if (!daySet.has(weekday)) continue;
    for (const candidateMinutes of sortedMinutes) {
      if (offset > 0 || candidateMinutes > nowMinutes) {
        return { dayOffset: offset, weekday, minutes: candidateMinutes };
      }
    }
  }
  return null;
}

export function formatShortCalendarWeekday(
  day: BotWeekday,
  locale: string = getActiveLocale(),
): string {
  // 2024-01-07 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(2024, 0, 7 + day)),
  );
}

export function formatNextRoutineRunLabel(
  next: ComputedRoutineRun | null,
  timestampFormat: TimestampFormat,
  locale: string = getActiveLocale(),
  resolve: MessageResolver = m,
): string {
  if (next === null) return "-";
  const time = formatTimeOfDay(formatBotMinutesOfDay(next.minutes), timestampFormat);
  if (next.dayOffset === 0) return resolve(msg("Today {time}", { time }));
  if (next.dayOffset === 1) return resolve(msg("Tomorrow {time}", { time }));
  return resolve(
    msg("{weekday} {time}", {
      weekday: formatShortCalendarWeekday(next.weekday, locale),
      time,
    }),
  );
}

export function timelinePercent(minutes: number): string {
  const clamped = Math.max(0, Math.min(1440, minutes));
  return `${((clamped / 1440) * 100).toFixed(2)}%`;
}

export function filterBotEventTriggers(
  tasks: ReadonlyArray<ScheduledTask>,
  botId: string,
): ReadonlyArray<ScheduledTask> {
  return tasks.filter((task) => task.targetBotId === botId);
}

export function botActionTierLabel(
  tier: BotEventActionTier | null | undefined,
  resolve: MessageResolver = m,
): string {
  switch (tier) {
    case "archive":
      return resolve(msg("Tier 0 · Archive"));
    case "quiet_absorb":
      return resolve(msg("Tier 1 · Quiet absorb"));
    case "dispatch_worker":
      return resolve(msg("Tier 2 · Dispatch worker"));
    case "wake_coordinator":
      return resolve(msg("Tier 3 · Wake Bot"));
    default:
      return resolve(msg("Default"));
  }
}

export function scheduledTaskHealthLabel(
  status: ScheduledTaskHealthStatus,
  resolve: MessageResolver = m,
): string {
  switch (status) {
    case "healthy":
      return resolve(msg("Healthy"));
    case "degraded":
      return resolve(msg("Degraded"));
    case "disconnected":
      return resolve(msg("Disconnected"));
    case "paused":
      return resolve(msg("Paused"));
  }
}

export function scheduledTaskTriggerTypeLabel(
  task: Pick<ScheduledTask, "schedule" | "eventSource">,
  resolve: MessageResolver = m,
): string {
  if (task.eventSource?.type === "mcp_poll") return resolve(msg("MCP poll"));
  if (task.eventSource?.type === "http_poll") return resolve(msg("HTTP poll"));
  if (task.schedule.type === "webhook") return resolve(msg("Webhook"));
  return resolve(msg("Schedule"));
}

export function replayGateOutcomeLabel(
  outcome: ScheduledTaskReplayResult["gateOutcome"],
  resolve: MessageResolver = m,
): string {
  switch (outcome) {
    case "pass":
      return resolve(msg("Passed"));
    case "drop":
      return resolve(msg("Dropped"));
    case "gray_pass":
      return resolve(msg("Gray pass"));
    case "error_pass":
      return resolve(msg("Error pass"));
    default:
      return resolve(msg("Skipped"));
  }
}
