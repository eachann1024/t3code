import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const BotWeekday = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })).annotate({
  description: "Weekday. 0 is Sunday, 6 is Saturday.",
});
export type BotWeekday = typeof BotWeekday.Type;

export const BOT_WEEKDAY_ORDER_MON_FIRST: ReadonlyArray<BotWeekday> = [1, 2, 3, 4, 5, 6, 0];
const BOT_EVERY_DAY: ReadonlyArray<BotWeekday> = [0, 1, 2, 3, 4, 5, 6];
const BOT_WEEKDAYS: ReadonlyArray<BotWeekday> = [1, 2, 3, 4, 5];

export const BotTimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]\d|2[0-3]):([0-5]\d)$/),
).annotate({ description: "Local time as HH:MM, such as 09:30." });
export type BotTimeOfDay = typeof BotTimeOfDay.Type;

export const BotPatrolMode = Schema.Literals(["interval", "times"]);
export type BotPatrolMode = typeof BotPatrolMode.Type;

export const BOT_PATROL_INTERVAL_MIN_HOURS = 1;
export const BOT_PATROL_INTERVAL_MAX_HOURS = 24;
export const BOT_PATROL_MAX_FIXED_TIMES = 24;

export const BotPatrolIntervalHours = Schema.Int.check(
  Schema.isBetween({
    minimum: BOT_PATROL_INTERVAL_MIN_HOURS,
    maximum: BOT_PATROL_INTERVAL_MAX_HOURS,
  }),
);
export type BotPatrolIntervalHours = typeof BotPatrolIntervalHours.Type;

export const LegacyBotPatrolFrequency = Schema.Literals([
  "4h_daytime",
  "2h",
  "twice_daily",
  "mornings",
]);
export type LegacyBotPatrolFrequency = typeof LegacyBotPatrolFrequency.Type;

export const LegacyBotPatrolDays = Schema.Literals(["every_day", "weekdays"]);
export type LegacyBotPatrolDays = typeof LegacyBotPatrolDays.Type;

export const LegacyBotTidyFrequency = Schema.Literals(["nightly", "weekly"]);
export type LegacyBotTidyFrequency = typeof LegacyBotTidyFrequency.Type;

export const BOT_STALE_AFTER_DAYS_MIN = 1;
export const BOT_STALE_AFTER_DAYS_MAX = 90;
export const DEFAULT_BOT_STALE_AFTER_DAYS = 5;

export const BotStaleAfterDays = Schema.NullOr(
  Schema.Int.check(
    Schema.isBetween({ minimum: BOT_STALE_AFTER_DAYS_MIN, maximum: BOT_STALE_AFTER_DAYS_MAX }),
  ),
);
export type BotStaleAfterDays = typeof BotStaleAfterDays.Type;

export const BotStaleDays = Schema.Int.check(
  Schema.isBetween({ minimum: BOT_STALE_AFTER_DAYS_MIN, maximum: BOT_STALE_AFTER_DAYS_MAX }),
);
export type BotStaleDays = typeof BotStaleDays.Type;

export interface BotStaleItemsSettings {
  readonly on: boolean;
  readonly days: number;
}

export const DEFAULT_BOT_STALE_ITEMS: BotStaleItemsSettings = {
  on: true,
  days: DEFAULT_BOT_STALE_AFTER_DAYS,
};

export const BotStaleItemsUpdatePatch = Schema.Struct({
  on: Schema.optional(Schema.Boolean),
  days: Schema.optional(BotStaleDays),
});
export type BotStaleItemsUpdatePatch = typeof BotStaleItemsUpdatePatch.Type;

export interface BotTidySettings {
  readonly on: boolean;
  readonly timeOfDay: string;
  readonly days: ReadonlyArray<BotWeekday>;
  /** Null follows the Bot's own conversation model. */
  readonly modelSelection: ModelSelection | null;
  readonly taskId: string | null;
  readonly lastTidyAt?: string | null | undefined;
  readonly lastTidySummary?: string | null | undefined;
}

export const DEFAULT_BOT_TIDY: BotTidySettings = {
  on: true,
  timeOfDay: "03:00",
  days: BOT_EVERY_DAY,
  modelSelection: null,
  taskId: null,
  lastTidyAt: null,
  lastTidySummary: null,
};

export interface BotPatrolSettings {
  readonly on: boolean;
  readonly mode: BotPatrolMode;
  readonly intervalHours: number;
  readonly from: string;
  readonly to: string;
  readonly times: ReadonlyArray<string>;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly focus: string;
  readonly taskId: string | null;
  /** True while an idle patrol has paused the schedule; any new activity clears it. */
  readonly parked: boolean;
  readonly lastPatrolAt: string | null;
  readonly lastPatrolLookedAt: number | null;
  readonly lastPatrolFound: number | null;
  readonly lastPatrolSummary: string | null;
}

export const DEFAULT_BOT_PATROL: BotPatrolSettings = {
  on: true,
  mode: "interval",
  intervalHours: 4,
  from: "08:00",
  to: "20:00",
  times: ["09:00", "13:30", "18:00"],
  days: BOT_EVERY_DAY,
  focus: "",
  taskId: null,
  parked: false,
  lastPatrolAt: null,
  lastPatrolLookedAt: null,
  lastPatrolFound: null,
  lastPatrolSummary: null,
};

export const BotPatrolUpdatePatch = Schema.Struct({
  on: Schema.optional(Schema.Boolean),
  mode: Schema.optional(BotPatrolMode),
  intervalHours: Schema.optional(BotPatrolIntervalHours),
  from: Schema.optional(BotTimeOfDay),
  to: Schema.optional(BotTimeOfDay),
  times: Schema.optional(
    Schema.Array(BotTimeOfDay).check(Schema.isMaxLength(BOT_PATROL_MAX_FIXED_TIMES)),
  ),
  days: Schema.optional(Schema.Union([Schema.Array(BotWeekday), LegacyBotPatrolDays])),
  every: Schema.optional(LegacyBotPatrolFrequency),
  focus: Schema.optional(Schema.String),
});
export type BotPatrolUpdatePatch = typeof BotPatrolUpdatePatch.Type;

export const BotTidyUpdatePatch = Schema.Struct({
  on: Schema.optional(Schema.Boolean),
  timeOfDay: Schema.optional(BotTimeOfDay),
  days: Schema.optional(Schema.Array(BotWeekday)),
  every: Schema.optional(LegacyBotTidyFrequency),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type BotTidyUpdatePatch = typeof BotTidyUpdatePatch.Type;

const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);

export function parseBotTimeOfDayMinutes(value: string): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatBotMinutesOfDay(minutes: number): string {
  const normalized = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const hours = Math.floor(normalized / 60);
  const mins = normalized % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function normalizeBotTimeOfDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const minutes = parseBotTimeOfDayMinutes(value);
  return minutes === null ? null : formatBotMinutesOfDay(minutes);
}

export function clampBotPatrolIntervalHours(value: unknown, fallback = 4): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(
    BOT_PATROL_INTERVAL_MAX_HOURS,
    Math.max(BOT_PATROL_INTERVAL_MIN_HOURS, Math.round(value)),
  );
}

export function normalizeBotWeekdays(days: ReadonlyArray<number>): ReadonlyArray<BotWeekday> {
  const unique = new Set<BotWeekday>();
  for (const day of days) {
    if (Number.isInteger(day) && day >= 0 && day <= 6) {
      unique.add(day as BotWeekday);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function normalizeBotTimesList(times: ReadonlyArray<string>): ReadonlyArray<string> {
  const minutesSet = new Set<number>();
  for (const entry of times) {
    const minutes = parseBotTimeOfDayMinutes(entry);
    if (minutes !== null) minutesSet.add(minutes);
  }
  return [...minutesSet]
    .sort((a, b) => a - b)
    .slice(0, BOT_PATROL_MAX_FIXED_TIMES)
    .map(formatBotMinutesOfDay);
}

export function computePatrolRunMinutes(
  patrol: Pick<BotPatrolSettings, "mode" | "intervalHours" | "from" | "to" | "times">,
): ReadonlyArray<number> {
  if (patrol.mode === "times") {
    const set = new Set<number>();
    for (const entry of patrol.times) {
      const minutes = parseBotTimeOfDayMinutes(entry);
      if (minutes !== null) set.add(minutes);
    }
    return [...set].sort((a, b) => a - b);
  }

  const step =
    clampBotPatrolIntervalHours(patrol.intervalHours, DEFAULT_BOT_PATROL.intervalHours) * 60;
  const start = parseBotTimeOfDayMinutes(patrol.from) ?? 8 * 60;
  const endRaw = parseBotTimeOfDayMinutes(patrol.to) ?? 20 * 60;
  const end = endRaw < start ? endRaw + 1440 : endRaw;
  const runs = new Set<number>();
  for (let t = start; t <= end && runs.size < BOT_PATROL_MAX_FIXED_TIMES; t += step) {
    runs.add(t % 1440);
  }
  return [...runs].sort((a, b) => a - b);
}

export function computePatrolTimesOfDay(
  patrol: Pick<BotPatrolSettings, "mode" | "intervalHours" | "from" | "to" | "times">,
): ReadonlyArray<string> {
  return computePatrolRunMinutes(patrol).map(formatBotMinutesOfDay);
}

function decodeDaysValue(
  raw: unknown,
  fallback: ReadonlyArray<BotWeekday>,
): ReadonlyArray<BotWeekday> {
  if (Array.isArray(raw)) {
    return normalizeBotWeekdays(raw.filter((item): item is number => typeof item === "number"));
  }
  if (raw === "weekdays") return BOT_WEEKDAYS;
  if (raw === "every_day") return BOT_EVERY_DAY;
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function legacyPatrolPresetValues(every: unknown): Partial<BotPatrolSettings> {
  switch (every) {
    case "2h":
      return { mode: "interval", intervalHours: 2, from: "08:00", to: "20:00" };
    case "twice_daily":
      return { mode: "times", times: ["09:00", "18:00"] };
    case "mornings":
      return { mode: "times", times: ["09:00"] };
    case "4h_daytime":
      return { mode: "interval", intervalHours: 4, from: "08:00", to: "20:00" };
    default:
      return {};
  }
}

export function decodeBotPatrolSettings(raw: unknown): BotPatrolSettings {
  if (!isRecord(raw)) return DEFAULT_BOT_PATROL;
  const legacyPreset =
    raw.mode === "interval" || raw.mode === "times" ? {} : legacyPatrolPresetValues(raw.every);
  const mode: BotPatrolMode =
    raw.mode === "interval" || raw.mode === "times"
      ? raw.mode
      : (legacyPreset.mode ?? DEFAULT_BOT_PATROL.mode);
  const times = Array.isArray(raw.times)
    ? normalizeBotTimesList(raw.times.filter((item): item is string => typeof item === "string"))
    : (legacyPreset.times ?? DEFAULT_BOT_PATROL.times);

  return {
    on: typeof raw.on === "boolean" ? raw.on : DEFAULT_BOT_PATROL.on,
    mode,
    intervalHours: clampBotPatrolIntervalHours(
      raw.intervalHours,
      legacyPreset.intervalHours ?? DEFAULT_BOT_PATROL.intervalHours,
    ),
    from: normalizeBotTimeOfDay(raw.from) ?? legacyPreset.from ?? DEFAULT_BOT_PATROL.from,
    to: normalizeBotTimeOfDay(raw.to) ?? legacyPreset.to ?? DEFAULT_BOT_PATROL.to,
    times,
    days: decodeDaysValue(raw.days, DEFAULT_BOT_PATROL.days),
    focus: typeof raw.focus === "string" ? raw.focus : DEFAULT_BOT_PATROL.focus,
    taskId: typeof raw.taskId === "string" ? raw.taskId : null,
    parked: raw.parked === true,
    lastPatrolAt: typeof raw.lastPatrolAt === "string" ? raw.lastPatrolAt : null,
    lastPatrolLookedAt: typeof raw.lastPatrolLookedAt === "number" ? raw.lastPatrolLookedAt : null,
    lastPatrolFound: typeof raw.lastPatrolFound === "number" ? raw.lastPatrolFound : null,
    lastPatrolSummary: typeof raw.lastPatrolSummary === "string" ? raw.lastPatrolSummary : null,
  };
}

export function decodeBotTidySettings(raw: unknown): BotTidySettings {
  if (!isRecord(raw)) return DEFAULT_BOT_TIDY;
  const fallbackDays: ReadonlyArray<BotWeekday> =
    raw.every === "weekly" ? [0] : DEFAULT_BOT_TIDY.days;
  const parsedModel =
    raw.modelSelection === null || raw.modelSelection === undefined
      ? null
      : Option.getOrNull(decodeModelSelectionOption(raw.modelSelection));

  return {
    on: typeof raw.on === "boolean" ? raw.on : DEFAULT_BOT_TIDY.on,
    timeOfDay: normalizeBotTimeOfDay(raw.timeOfDay) ?? DEFAULT_BOT_TIDY.timeOfDay,
    days: decodeDaysValue(raw.days, fallbackDays),
    modelSelection: parsedModel,
    taskId: typeof raw.taskId === "string" ? raw.taskId : null,
    lastTidyAt: typeof raw.lastTidyAt === "string" ? raw.lastTidyAt : null,
    lastTidySummary: typeof raw.lastTidySummary === "string" ? raw.lastTidySummary : null,
  };
}

export function decodeBotStaleAfterDays(raw: unknown): BotStaleAfterDays {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.min(BOT_STALE_AFTER_DAYS_MAX, Math.max(BOT_STALE_AFTER_DAYS_MIN, Math.round(raw)));
}

export function decodeBotStaleItemsSettings(
  raw: unknown,
  legacyStaleAfterDays?: unknown,
): BotStaleItemsSettings {
  if (isRecord(raw) && (typeof raw.on === "boolean" || typeof raw.days === "number")) {
    const days =
      decodeBotStaleAfterDays(raw.days) ??
      decodeBotStaleAfterDays(legacyStaleAfterDays) ??
      DEFAULT_BOT_STALE_AFTER_DAYS;
    const on =
      typeof raw.on === "boolean"
        ? raw.on
        : legacyStaleAfterDays === undefined
          ? true
          : legacyStaleAfterDays !== null;
    return { on, days };
  }
  if (legacyStaleAfterDays === undefined) {
    return DEFAULT_BOT_STALE_ITEMS;
  }
  const parsedDays = decodeBotStaleAfterDays(legacyStaleAfterDays);
  return parsedDays === null
    ? { on: false, days: DEFAULT_BOT_STALE_AFTER_DAYS }
    : { on: true, days: parsedDays };
}

export function applyBotStaleItemsPatch(
  existing: BotStaleItemsSettings,
  patch: BotStaleItemsUpdatePatch,
): BotStaleItemsSettings {
  return {
    on: patch.on ?? existing.on,
    days:
      patch.days !== undefined
        ? (decodeBotStaleAfterDays(patch.days) ?? existing.days)
        : existing.days,
  };
}

export function hasModernBotRoutineShape(rawBot: unknown): boolean {
  if (!isRecord(rawBot)) return false;
  return (
    isRecord(rawBot.patrol) &&
    (rawBot.patrol.mode === "interval" || rawBot.patrol.mode === "times") &&
    isRecord(rawBot.tidy) &&
    typeof rawBot.tidy.timeOfDay === "string"
  );
}

export interface LegacyBotPatrolUpdate {
  readonly on: boolean;
  readonly every: LegacyBotPatrolFrequency;
  readonly days: LegacyBotPatrolDays;
  readonly focus: string;
}

export interface LegacyBotTidyUpdate {
  readonly on: boolean;
  readonly every: LegacyBotTidyFrequency;
  readonly modelSelection: ModelSelection | null;
}

export function toLegacyBotPatrolUpdate(input: {
  readonly on: boolean;
  readonly mode: BotPatrolMode;
  readonly intervalHours: number;
  readonly times: ReadonlyArray<string>;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly focus: string;
}): LegacyBotPatrolUpdate {
  const normalizedDays = normalizeBotWeekdays(input.days);
  const every: LegacyBotPatrolFrequency =
    input.mode === "times"
      ? input.times.length <= 1
        ? "mornings"
        : "twice_daily"
      : input.intervalHours <= 2
        ? "2h"
        : "4h_daytime";
  const isWeekdaysOnly =
    normalizedDays.length > 0 && normalizedDays.every((day) => day >= 1 && day <= 5);
  const hasRuns =
    normalizedDays.length > 0 && (input.mode === "interval" || input.times.length > 0);
  return {
    on: input.on && hasRuns,
    every,
    days: isWeekdaysOnly ? "weekdays" : "every_day",
    focus: input.focus,
  };
}

export function toLegacyBotTidyUpdate(input: {
  readonly on: boolean;
  readonly days: ReadonlyArray<BotWeekday>;
  readonly modelSelection: ModelSelection | null;
}): LegacyBotTidyUpdate {
  const normalizedDays = normalizeBotWeekdays(input.days);
  return {
    on: input.on && normalizedDays.length > 0,
    every: normalizedDays.length > 0 && normalizedDays.length <= 2 ? "weekly" : "nightly",
    modelSelection: input.modelSelection,
  };
}

export function applyBotPatrolPatch(
  existing: BotPatrolSettings,
  patch: BotPatrolUpdatePatch,
): BotPatrolSettings {
  const legacyPreset =
    patch.mode === undefined && patch.every !== undefined
      ? legacyPatrolPresetValues(patch.every)
      : {};
  const nextDays =
    patch.days !== undefined ? decodeDaysValue(patch.days, existing.days) : existing.days;

  return {
    ...existing,
    ...(patch.on === undefined ? {} : { on: patch.on }),
    mode: patch.mode ?? legacyPreset.mode ?? existing.mode,
    intervalHours:
      patch.intervalHours !== undefined
        ? clampBotPatrolIntervalHours(patch.intervalHours, existing.intervalHours)
        : (legacyPreset.intervalHours ?? existing.intervalHours),
    from:
      patch.from !== undefined
        ? (normalizeBotTimeOfDay(patch.from) ?? existing.from)
        : (legacyPreset.from ?? existing.from),
    to:
      patch.to !== undefined
        ? (normalizeBotTimeOfDay(patch.to) ?? existing.to)
        : (legacyPreset.to ?? existing.to),
    times:
      patch.times !== undefined
        ? normalizeBotTimesList(patch.times)
        : (legacyPreset.times ?? existing.times),
    days: nextDays,
    ...(patch.focus === undefined ? {} : { focus: patch.focus }),
  };
}

export function applyBotTidyPatch(
  existing: BotTidySettings,
  patch: BotTidyUpdatePatch,
): BotTidySettings {
  const nextDays =
    patch.days !== undefined
      ? normalizeBotWeekdays(patch.days)
      : patch.every === "weekly"
        ? ([0] as ReadonlyArray<BotWeekday>)
        : patch.every === "nightly"
          ? BOT_EVERY_DAY
          : existing.days;

  return {
    ...existing,
    ...(patch.on === undefined ? {} : { on: patch.on }),
    timeOfDay:
      patch.timeOfDay !== undefined
        ? (normalizeBotTimeOfDay(patch.timeOfDay) ?? existing.timeOfDay)
        : existing.timeOfDay,
    days: nextDays,
    ...(patch.modelSelection === undefined ? {} : { modelSelection: patch.modelSelection }),
  };
}

export const BOT_WRAP_UP_THRESHOLD_MIN = 20;
export const BOT_WRAP_UP_THRESHOLD_MAX = 90;
/** Above this a busy Bot still saves memory and soft-compacts, keeping its open work in full. */
export const BOT_WRAP_UP_BUSY_PERCENT = 80;

export interface BotWrapUpSettings {
  /** Wrap up and compact on its own when idle; off leaves only an explicit `bot_wrap_up`. */
  readonly on: boolean;
  /** Context use, as a percent of the window, that starts an idle wrap-up. */
  readonly thresholdPercent: number;
}

export const DEFAULT_BOT_WRAP_UP: BotWrapUpSettings = { on: true, thresholdPercent: 50 };

export const BotWrapUpThresholdPercent = Schema.Int.check(
  Schema.isBetween({ minimum: BOT_WRAP_UP_THRESHOLD_MIN, maximum: BOT_WRAP_UP_THRESHOLD_MAX }),
);

export const BotWrapUpUpdatePatch = Schema.Struct({
  on: Schema.optional(Schema.Boolean),
  thresholdPercent: Schema.optional(BotWrapUpThresholdPercent),
});
export type BotWrapUpUpdatePatch = typeof BotWrapUpUpdatePatch.Type;

function clampWrapUpThreshold(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(
    BOT_WRAP_UP_THRESHOLD_MAX,
    Math.max(BOT_WRAP_UP_THRESHOLD_MIN, Math.round(value)),
  );
}

export function decodeBotWrapUpSettings(raw: unknown): BotWrapUpSettings {
  if (!isRecord(raw)) return DEFAULT_BOT_WRAP_UP;
  return {
    on: typeof raw.on === "boolean" ? raw.on : DEFAULT_BOT_WRAP_UP.on,
    thresholdPercent: clampWrapUpThreshold(
      raw.thresholdPercent,
      DEFAULT_BOT_WRAP_UP.thresholdPercent,
    ),
  };
}

export function applyBotWrapUpPatch(
  existing: BotWrapUpSettings,
  patch: BotWrapUpUpdatePatch,
): BotWrapUpSettings {
  return {
    on: patch.on ?? existing.on,
    thresholdPercent:
      patch.thresholdPercent === undefined
        ? existing.thresholdPercent
        : clampWrapUpThreshold(patch.thresholdPercent, existing.thresholdPercent),
  };
}
