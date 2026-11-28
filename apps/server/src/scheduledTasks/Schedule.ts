import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    return DateTime.addDuration(from, Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS));
  }

  const times = (schedule.type === "fixed_times" ? schedule.timesOfDay : [schedule.timeOfDay])
    .map(parseTimeOfDay)
    .filter((entry): entry is { hour: number; minute: number } => entry !== null)
    .toSorted((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  if (times.length === 0) return null;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const fromMs = DateTime.toEpochMillis(from);
  let earliest: DateTime.DateTime | null = null;
  let earliestMs = Infinity;
  for (let offset = 0; offset <= 7; offset += 1) {
    const dayBase = DateTime.add(from, { days: offset });
    for (const time of times) {
      const candidate = DateTime.setParts(dayBase, {
        hour: time.hour,
        minute: time.minute,
        second: 0,
        millisecond: 0,
      });
      const candidateMs = DateTime.toEpochMillis(candidate);
      if (candidateMs <= fromMs) continue;
      if (weekdays !== null && !weekdays.has(DateTime.toParts(candidate).weekDay)) continue;
      if (candidateMs < earliestMs) {
        earliest = candidate;
        earliestMs = candidateMs;
      }
    }
  }
  return earliest;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

function normalizedTimesKey(timesOfDay: ReadonlyArray<string>): string {
  const unique = new Set<string>();
  const parsed: Array<{ hour: number; minute: number }> = [];
  for (const raw of timesOfDay) {
    const t = parseTimeOfDay(raw);
    if (t === null) continue;
    const key = `${t.hour}:${t.minute}`;
    if (unique.has(key)) continue;
    unique.add(key);
    parsed.push(t);
  }
  return parsed
    .toSorted((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute))
    .map((t) => `${t.hour}:${t.minute}`)
    .join(",");
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return b.type === "interval" && a.everyMs === b.everyMs;
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (a.type === "fixed_times") {
    if (b.type !== "fixed_times") return false;
    const aKey = normalizedTimesKey(a.timesOfDay);
    const bKey = normalizedTimesKey(b.timesOfDay);
    return aKey.length > 0 && aKey === bKey && weekdayKey(a.weekdays) === weekdayKey(b.weekdays);
  }
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time" && schedule.type !== "fixed_times") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}
