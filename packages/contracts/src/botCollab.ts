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

/** Above this a busy Bot still saves memory and soft-compacts, keeping its open work in full. */
export const BOT_WRAP_UP_BUSY_PERCENT = 80;

export interface BotWrapUpSettings {
  /** Wrap up and fold finished Items whenever the Bot is idle; off leaves only an explicit `bot_wrap_up`. */
  readonly on: boolean;
}

export const DEFAULT_BOT_WRAP_UP: BotWrapUpSettings = { on: true };

export const BotWrapUpUpdatePatch = Schema.Struct({
  on: Schema.optional(Schema.Boolean),
});
export type BotWrapUpUpdatePatch = typeof BotWrapUpUpdatePatch.Type;

export function decodeBotWrapUpSettings(raw: unknown): BotWrapUpSettings {
  if (!isRecord(raw)) return DEFAULT_BOT_WRAP_UP;
  return { on: typeof raw.on === "boolean" ? raw.on : DEFAULT_BOT_WRAP_UP.on };
}

export function applyBotWrapUpPatch(
  existing: BotWrapUpSettings,
  patch: BotWrapUpUpdatePatch,
): BotWrapUpSettings {
  return { on: patch.on ?? existing.on };
}

/** Bot settings a single Bot may override; anything not listed follows the global defaults. */
export const BOT_OVERRIDE_KEYS = [
  "workerModelSelection",
  "patrol",
  "tidy",
  "staleItems",
  "wrapUp",
  "workLimitMinutes",
] as const;
export type BotOverrideKey = (typeof BOT_OVERRIDE_KEYS)[number];

export const BOT_MAX_PARALLEL_WORKERS_MAX = 64;

export interface BotGlobalDefaults {
  readonly workerModelSelection: ModelSelection | null;
  readonly patrol: Pick<
    BotPatrolSettings,
    "on" | "mode" | "intervalHours" | "from" | "to" | "times" | "days"
  >;
  readonly tidy: Pick<BotTidySettings, "on" | "timeOfDay" | "days" | "modelSelection">;
  readonly staleItems: BotStaleItemsSettings;
  readonly wrapUp: BotWrapUpSettings;
  /** 0 turns the limit off. */
  readonly workLimitMinutes: number;
  /** Workers of one run that may work at once; the rest wait their turn. */
  readonly maxParallelWorkers: number;
  readonly repoDefaults: {
    readonly checkCommand: string;
    readonly installCommand: string;
    readonly prebuildCommand: string;
  };
}

export function pickGlobalPatrol(patrol: BotPatrolSettings): BotGlobalDefaults["patrol"] {
  const { on, mode, intervalHours, from, to, times, days } = patrol;
  return { on, mode, intervalHours, from, to, times, days };
}

export function pickGlobalTidy(tidy: BotTidySettings): BotGlobalDefaults["tidy"] {
  const { on, timeOfDay, days, modelSelection } = tidy;
  return { on, timeOfDay, days, modelSelection };
}

export const DEFAULT_BOT_GLOBAL_DEFAULTS: BotGlobalDefaults = {
  workerModelSelection: null,
  patrol: pickGlobalPatrol(DEFAULT_BOT_PATROL),
  tidy: pickGlobalTidy(DEFAULT_BOT_TIDY),
  staleItems: DEFAULT_BOT_STALE_ITEMS,
  wrapUp: DEFAULT_BOT_WRAP_UP,
  workLimitMinutes: 0,
  maxParallelWorkers: 16,
  repoDefaults: { checkCommand: "", installCommand: "", prebuildCommand: "" },
};

export function decodeBotGlobalDefaults(raw: unknown): BotGlobalDefaults {
  if (!isRecord(raw)) return DEFAULT_BOT_GLOBAL_DEFAULTS;
  const repo = isRecord(raw.repoDefaults) ? raw.repoDefaults : {};
  const command = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  return {
    workerModelSelection: Option.getOrNull(decodeModelSelectionOption(raw.workerModelSelection)),
    patrol: pickGlobalPatrol(decodeBotPatrolSettings(raw.patrol)),
    tidy: pickGlobalTidy(decodeBotTidySettings(raw.tidy)),
    staleItems: decodeBotStaleItemsSettings(raw.staleItems),
    wrapUp: decodeBotWrapUpSettings(raw.wrapUp),
    workLimitMinutes:
      typeof raw.workLimitMinutes === "number" && Number.isFinite(raw.workLimitMinutes)
        ? Math.min(1440, Math.max(0, Math.round(raw.workLimitMinutes)))
        : DEFAULT_BOT_GLOBAL_DEFAULTS.workLimitMinutes,
    maxParallelWorkers:
      typeof raw.maxParallelWorkers === "number" && Number.isFinite(raw.maxParallelWorkers)
        ? Math.min(BOT_MAX_PARALLEL_WORKERS_MAX, Math.max(1, Math.round(raw.maxParallelWorkers)))
        : DEFAULT_BOT_GLOBAL_DEFAULTS.maxParallelWorkers,
    repoDefaults: {
      checkCommand: command(repo.checkCommand),
      installCommand: command(repo.installCommand),
      prebuildCommand: command(repo.prebuildCommand),
    },
  };
}

/** What a client may send to change the global defaults; every level may be partial. */
export const BotGlobalDefaultsPatch = Schema.Struct({
  workerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  patrol: Schema.optional(
    Schema.Struct({
      on: BotPatrolUpdatePatch.fields.on,
      mode: BotPatrolUpdatePatch.fields.mode,
      intervalHours: BotPatrolUpdatePatch.fields.intervalHours,
      from: BotPatrolUpdatePatch.fields.from,
      to: BotPatrolUpdatePatch.fields.to,
      times: BotPatrolUpdatePatch.fields.times,
      days: Schema.optional(Schema.Array(BotWeekday)),
    }),
  ),
  tidy: Schema.optional(
    Schema.Struct({
      on: BotTidyUpdatePatch.fields.on,
      timeOfDay: BotTidyUpdatePatch.fields.timeOfDay,
      days: BotTidyUpdatePatch.fields.days,
      modelSelection: BotTidyUpdatePatch.fields.modelSelection,
    }),
  ),
  staleItems: Schema.optional(BotStaleItemsUpdatePatch),
  wrapUp: Schema.optional(BotWrapUpUpdatePatch),
  workLimitMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 })),
  ),
  maxParallelWorkers: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BOT_MAX_PARALLEL_WORKERS_MAX })),
  ),
  repoDefaults: Schema.optional(
    Schema.Struct({
      checkCommand: Schema.optional(Schema.String),
      installCommand: Schema.optional(Schema.String),
      prebuildCommand: Schema.optional(Schema.String),
    }),
  ),
});
export type BotGlobalDefaultsPatch = typeof BotGlobalDefaultsPatch.Type;

/** Merges each sub-object one level deep, so a patch may carry only the fields that change. */
export function applyBotGlobalDefaultsPatch(
  current: BotGlobalDefaults,
  patch: BotGlobalDefaultsPatch,
): BotGlobalDefaults {
  return decodeBotGlobalDefaults({
    workerModelSelection:
      patch.workerModelSelection === undefined
        ? current.workerModelSelection
        : patch.workerModelSelection,
    patrol: { ...current.patrol, ...patch.patrol },
    tidy: { ...current.tidy, ...patch.tidy },
    staleItems: { ...current.staleItems, ...patch.staleItems },
    wrapUp: { ...current.wrapUp, ...patch.wrapUp },
    workLimitMinutes: patch.workLimitMinutes ?? current.workLimitMinutes,
    maxParallelWorkers: patch.maxParallelWorkers ?? current.maxParallelWorkers,
    repoDefaults: { ...current.repoDefaults, ...patch.repoDefaults },
  });
}

export function decodeBotOverrideKeys(raw: unknown): BotOverrideKey[] {
  if (!Array.isArray(raw)) return [];
  return BOT_OVERRIDE_KEYS.filter((key) => raw.includes(key));
}

/** Lightweight mapping between a Bot Item and a home-thread run so the UI can fold process turns. */
export const BOT_SNAPSHOT_DELTA_ACCEPT = "text/event-stream; bot-snapshot=delta-v1";

export type BotSnapshotFieldDelta =
  | { readonly kind: "value"; readonly value: unknown }
  | {
      readonly kind: "map";
      readonly upsert: Readonly<Record<string, unknown>>;
      readonly remove: ReadonlyArray<string>;
    }
  | {
      readonly kind: "list";
      readonly upsert: Readonly<Record<string, unknown>>;
      readonly order?: ReadonlyArray<string>;
    };

export interface BotSnapshotDelta {
  readonly type: "bot_snapshot_delta";
  readonly baseVersion: number;
  readonly version: number;
  readonly fields: Readonly<Record<string, BotSnapshotFieldDelta>>;
}

export function botSnapshotRecordKey(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  if ("id" in value && typeof value.id === "string") return value.id;
  if ("seq" in value && typeof value.seq === "number") return String(value.seq);
  if ("itemId" in value && "runId" in value) return JSON.stringify([value.itemId, value.runId]);
  if ("threadId" in value && "botId" in value && "kind" in value) {
    return JSON.stringify([
      value.threadId,
      value.botId,
      value.kind,
      "taskId" in value ? value.taskId : null,
    ]);
  }
  return null;
}

export interface BotItemRunLink {
  readonly botId: string;
  readonly itemId: string;
  readonly runId: string;
}

export const BotBoardTone = Schema.Literals(["ok", "warn", "bad", "info"]);
export type BotBoardTone = typeof BotBoardTone.Type;

export const BotBoardKpiItem = Schema.Struct({
  l: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  v: Schema.Union([TrimmedNonEmptyString.check(Schema.isMaxLength(80)), Schema.Finite]),
  s: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  tone: Schema.optional(BotBoardTone),
});
export type BotBoardKpiItem = typeof BotBoardKpiItem.Type;

export const BotBoardKpiBlock = Schema.Struct({
  t: Schema.Literal("kpi"),
  items: Schema.Array(BotBoardKpiItem).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
export type BotBoardKpiBlock = typeof BotBoardKpiBlock.Type;

export const BotBoardBarItem = Schema.Struct({
  l: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  v: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  v2: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  tag: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  tone: Schema.optional(BotBoardTone),
});
export type BotBoardBarItem = typeof BotBoardBarItem.Type;

export const BotBoardBarsBlock = Schema.Struct({
  t: Schema.Literal("bars"),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  sub: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  unit: Schema.optional(Schema.String.check(Schema.isMaxLength(24))),
  items: Schema.Array(BotBoardBarItem).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
export type BotBoardBarsBlock = typeof BotBoardBarsBlock.Type;

export const BotBoardLineSeries = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  vals: Schema.Array(Schema.Finite).check(Schema.isMinLength(2), Schema.isMaxLength(40)),
  tone: Schema.optional(BotBoardTone),
});
export type BotBoardLineSeries = typeof BotBoardLineSeries.Type;

export const BotBoardLineBlock = Schema.Struct({
  t: Schema.Literal("line"),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  sub: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  unit: Schema.optional(Schema.String.check(Schema.isMaxLength(24))),
  x: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(40))).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(40),
  ),
  series: Schema.Array(BotBoardLineSeries).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
export type BotBoardLineBlock = typeof BotBoardLineBlock.Type;

export const BotBoardTableBlock = Schema.Struct({
  t: Schema.Literal("table"),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  sub: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  cols: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(60))).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(8),
  ),
  rows: Schema.Array(
    Schema.Array(Schema.Union([Schema.String.check(Schema.isMaxLength(240)), Schema.Finite])),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});
export type BotBoardTableBlock = typeof BotBoardTableBlock.Type;

export const BotBoardCardItem = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  badge: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  tone: Schema.optional(BotBoardTone),
  pts: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
});
export type BotBoardCardItem = typeof BotBoardCardItem.Type;

export const BotBoardCardsBlock = Schema.Struct({
  t: Schema.Literal("cards"),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  sub: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  items: Schema.Array(BotBoardCardItem).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export type BotBoardCardsBlock = typeof BotBoardCardsBlock.Type;

export const BotBoardBlock = Schema.Union([
  BotBoardKpiBlock,
  BotBoardBarsBlock,
  BotBoardLineBlock,
  BotBoardTableBlock,
  BotBoardCardsBlock,
]);
export type BotBoardBlock = typeof BotBoardBlock.Type;

export const BotBoard = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(140))),
  foot: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  blocks: Schema.Array(BotBoardBlock).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export type BotBoard = typeof BotBoard.Type;

const BOT_BOARD_MAX_BYTES = 16_384;
const BOT_BOARD_VALID_TONES = new Set<string>(["ok", "warn", "bad", "info"]);
const decodeBotBoardOption = Schema.decodeUnknownOption(BotBoard);

function normalizeBotBoardBlock(block: Record<string, unknown>) {
  const t = block.t === undefined ? (block.type ?? block.kind) : block.t;
  if (t === "table") {
    const cols = block.cols === undefined ? (block.columns ?? block.headers) : block.cols;
    if (
      Array.isArray(cols) &&
      cols.every(
        (col): col is { key: string; label: string } =>
          isRecord(col) && typeof col.key === "string" && typeof col.label === "string",
      ) &&
      Array.isArray(block.rows)
    ) {
      return {
        ...block,
        t,
        cols: cols.map((col) => col.label),
        rows: block.rows.map((row) =>
          isRecord(row)
            ? cols.map((col) => (Object.hasOwn(row, col.key) ? row[col.key] : undefined))
            : row,
        ),
      };
    }
    return { ...block, t, cols };
  }
  if ((t === "kpi" || t === "bars") && Array.isArray(block.items)) {
    return {
      ...block,
      t,
      items: block.items.map((item) =>
        isRecord(item)
          ? {
              ...item,
              l: item.l === undefined ? item.label : item.l,
              v: item.v === undefined ? item.value : item.v,
            }
          : item,
      ),
    };
  }
  return { ...block, t };
}

export function validateBotBoard(
  raw: unknown,
):
  | { readonly ok: true; readonly board: BotBoard }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "board must be a JSON object" };
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, error: "board must be JSON-serializable" };
  }
  if (serialized.length > BOT_BOARD_MAX_BYTES) {
    return { ok: false, error: `board exceeds maximum size (${BOT_BOARD_MAX_BYTES} bytes)` };
  }
  if (!Array.isArray(raw.blocks) || raw.blocks.length === 0 || raw.blocks.length > 8) {
    return { ok: false, error: "board.blocks must contain 1..8 blocks" };
  }
  const blocks = raw.blocks.map((block) =>
    isRecord(block) ? normalizeBotBoardBlock(block) : block,
  );
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!isRecord(block) || typeof block.t !== "string") {
      return { ok: false, error: `blocks[${i}]: must be an object with string field t` };
    }
    if (block.t === "custom") {
      return {
        ok: false,
        error: `blocks[${i}]: custom HTML blocks are not supported; use kpi, bars, line, table, or cards`,
      };
    }
    if (block.t === "kpi") {
      if (!Array.isArray(block.items) || block.items.length < 1 || block.items.length > 6) {
        return { ok: false, error: `blocks[${i}].items: need 1..6 items` };
      }
      for (let j = 0; j < block.items.length; j += 1) {
        const item = block.items[j];
        if (!isRecord(item))
          return { ok: false, error: `blocks[${i}].items[${j}]: must be object` };
        if (
          item.tone !== undefined &&
          (typeof item.tone !== "string" || !BOT_BOARD_VALID_TONES.has(item.tone))
        ) {
          return {
            ok: false,
            error: `blocks[${i}].items[${j}].tone: must be ok, warn, bad, or info`,
          };
        }
      }
    } else if (block.t === "bars") {
      if (!Array.isArray(block.items) || block.items.length < 1 || block.items.length > 16) {
        return { ok: false, error: `blocks[${i}].items: need 1..16 items` };
      }
    } else if (block.t === "line") {
      if (!Array.isArray(block.x) || block.x.length < 2 || block.x.length > 40) {
        return { ok: false, error: `blocks[${i}].x: need 2..40 labels` };
      }
      if (!Array.isArray(block.series) || block.series.length < 1 || block.series.length > 6) {
        return { ok: false, error: `blocks[${i}].series: need 1..6 series` };
      }
      for (let j = 0; j < block.series.length; j += 1) {
        const series = block.series[j];
        if (
          !isRecord(series) ||
          !Array.isArray(series.vals) ||
          series.vals.length !== block.x.length
        ) {
          return {
            ok: false,
            error: `blocks[${i}].series[${j}].vals: length must match x (${block.x.length})`,
          };
        }
      }
    } else if (block.t === "table") {
      if (!Array.isArray(block.cols) || block.cols.length < 2 || block.cols.length > 8) {
        return { ok: false, error: `blocks[${i}].cols: need 2..8 columns` };
      }
      if (!Array.isArray(block.rows) || block.rows.length < 1 || block.rows.length > 30) {
        return { ok: false, error: `blocks[${i}].rows: need 1..30 rows` };
      }
      for (let j = 0; j < block.rows.length; j += 1) {
        const row = block.rows[j];
        if (!Array.isArray(row) || row.length !== block.cols.length) {
          return {
            ok: false,
            error: `blocks[${i}].rows[${j}]: column count must match cols (${block.cols.length})`,
          };
        }
      }
    } else if (block.t === "cards") {
      if (!Array.isArray(block.items) || block.items.length < 1 || block.items.length > 8) {
        return { ok: false, error: `blocks[${i}].items: need 1..8 cards` };
      }
    } else {
      return {
        ok: false,
        error: `blocks[${i}].t: unsupported "${block.t}" (allowed: kpi, bars, line, table, cards)`,
      };
    }
  }
  const decoded = decodeBotBoardOption({ ...raw, blocks });
  if (Option.isNone(decoded)) {
    return {
      ok: false,
      error:
        "board fields failed schema validation (check required non-empty strings, finite numbers, tones ok|warn|bad|info, and length limits)",
    };
  }
  return { ok: true, board: decoded.value };
}

export function decodeBotBoard(raw: unknown): BotBoard | null {
  if (raw === null || raw === undefined) return null;
  const result = validateBotBoard(raw);
  return result.ok ? result.board : null;
}

export function redactBotBoard(board: BotBoard, redact: (text: string) => string): BotBoard {
  const opt = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : redact(value);
  return {
    ...(board.title !== undefined ? { title: redact(board.title) } : {}),
    ...(board.foot !== undefined ? { foot: redact(board.foot) } : {}),
    blocks: board.blocks.map((block): BotBoardBlock => {
      switch (block.t) {
        case "kpi":
          return {
            t: "kpi",
            items: block.items.map((item) => ({
              l: redact(item.l),
              v: typeof item.v === "string" ? redact(item.v) : item.v,
              ...(item.s !== undefined ? { s: redact(item.s) } : {}),
              ...(item.tone !== undefined ? { tone: item.tone } : {}),
            })),
          };
        case "bars":
          return {
            t: "bars",
            title: redact(block.title),
            ...(block.sub !== undefined ? { sub: opt(block.sub) } : {}),
            ...(block.unit !== undefined ? { unit: opt(block.unit) } : {}),
            items: block.items.map((item) => ({
              l: redact(item.l),
              v: item.v,
              ...(item.v2 !== undefined ? { v2: item.v2 } : {}),
              ...(item.tag !== undefined ? { tag: redact(item.tag) } : {}),
              ...(item.tone !== undefined ? { tone: item.tone } : {}),
            })),
          };
        case "line":
          return {
            t: "line",
            title: redact(block.title),
            ...(block.sub !== undefined ? { sub: opt(block.sub) } : {}),
            ...(block.unit !== undefined ? { unit: opt(block.unit) } : {}),
            x: block.x.map(redact),
            series: block.series.map((s) => ({
              name: redact(s.name),
              vals: [...s.vals],
              ...(s.tone !== undefined ? { tone: s.tone } : {}),
            })),
          };
        case "table":
          return {
            t: "table",
            title: redact(block.title),
            ...(block.sub !== undefined ? { sub: opt(block.sub) } : {}),
            cols: block.cols.map(redact),
            rows: block.rows.map((row) =>
              row.map((cell) => (typeof cell === "string" ? redact(cell) : cell)),
            ),
          };
        case "cards":
          return {
            t: "cards",
            title: redact(block.title),
            ...(block.sub !== undefined ? { sub: opt(block.sub) } : {}),
            items: block.items.map((item) => ({
              name: redact(item.name),
              ...(item.badge !== undefined ? { badge: redact(item.badge) } : {}),
              ...(item.tone !== undefined ? { tone: item.tone } : {}),
              pts: item.pts.map(redact),
            })),
          };
      }
    }),
  };
}

export const BotQuickAskInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  autoEscalate: Schema.optional(Schema.Boolean),
});
export type BotQuickAskInput = typeof BotQuickAskInput.Type;

export const BotQuickAskResult = Schema.Struct({
  askId: Schema.String,
  snapshotAt: Schema.String,
  answer: Schema.String,
  summarySynced: Schema.Boolean,
  modelLabel: Schema.NullOr(Schema.String),
  escalated: Schema.Boolean,
  timelineRecordId: Schema.NullOr(Schema.String),
});
export type BotQuickAskResult = typeof BotQuickAskResult.Type;

export const BotQuickAskEscalateInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  timelineRecordId: TrimmedNonEmptyString,
});
export type BotQuickAskEscalateInput = typeof BotQuickAskEscalateInput.Type;

export const BotQuickAskEscalateResult = Schema.Struct({
  ok: Schema.Boolean,
  alreadyEscalated: Schema.Boolean,
});
export type BotQuickAskEscalateResult = typeof BotQuickAskEscalateResult.Type;

export const BotWrapUpTriggerInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
});
export type BotWrapUpTriggerInput = typeof BotWrapUpTriggerInput.Type;

export const BotWrapUpTriggerStatus = Schema.Literals([
  "busy",
  "already_ready",
  "nothing_to_wrap",
  "triggered",
]);
export type BotWrapUpTriggerStatus = typeof BotWrapUpTriggerStatus.Type;

export const BotWrapUpTriggerResult = Schema.Struct({
  status: BotWrapUpTriggerStatus,
  detail: Schema.String,
  recordId: Schema.NullOr(Schema.String),
});
export type BotWrapUpTriggerResult = typeof BotWrapUpTriggerResult.Type;
