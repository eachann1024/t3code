import { describe, expect, it } from "vite-plus/test";

import {
  computeNextRoutineRun,
  formatBotDaysSummary,
  formatNextRoutineRunLabel,
} from "./botRoutine.logic";

describe("botRoutine.logic", () => {
  it("formats weekday combinations with automatic labels", () => {
    expect(formatBotDaysSummary([0, 1, 2, 3, 4, 5, 6])).toBe("Every day");
    expect(formatBotDaysSummary([])).toBe("Paused");
    expect(formatBotDaysSummary([1, 2, 3, 4, 5])).toBe("Weekdays");
    expect(formatBotDaysSummary([6, 0])).toBe("Weekends");
    expect(formatBotDaysSummary([5, 1, 3])).toBe("Mon, Wed, Fri");
  });

  it("computes and formats the next routine run across days", () => {
    // 2026-07-04 11:20 local (Saturday, day = 6)
    const now = new Date(2026, 6, 4, 11, 20, 0, 0).getTime();

    const todayRun = computeNextRoutineRun([480, 720, 960], [6, 0], now);
    expect(todayRun).toEqual({ dayOffset: 0, weekday: 6, minutes: 720 });
    expect(formatNextRoutineRunLabel(todayRun, "24-hour", "en-US")).toBe("Today 12:00");

    const tomorrowRun = computeNextRoutineRun([480], [0], now);
    expect(tomorrowRun).toEqual({ dayOffset: 1, weekday: 0, minutes: 480 });
    expect(formatNextRoutineRunLabel(tomorrowRun, "24-hour", "en-US")).toBe("Tomorrow 8:00");

    const laterRun = computeNextRoutineRun([510], [1], now);
    expect(laterRun).toEqual({ dayOffset: 2, weekday: 1, minutes: 510 });
    expect(formatNextRoutineRunLabel(laterRun, "24-hour", "en-US")).toBe("Mon 8:30");

    expect(computeNextRoutineRun([], [1, 2], now)).toBeNull();
    expect(computeNextRoutineRun([480], [], now)).toBeNull();
    expect(formatNextRoutineRunLabel(null, "24-hour", "en-US")).toBe("-");
  });
});
