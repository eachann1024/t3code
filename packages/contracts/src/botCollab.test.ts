import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_BOT_PATROL,
  DEFAULT_BOT_TIDY,
  applyBotPatrolPatch,
  applyBotTidyPatch,
  computePatrolRunMinutes,
  computePatrolTimesOfDay,
  decodeBotPatrolSettings,
  decodeBotStaleAfterDays,
  decodeBotTidySettings,
} from "./botCollab.ts";

describe("botCollab routine contracts", () => {
  it("migrates legacy patrol presets and days into the custom schedule shape", () => {
    expect(
      decodeBotPatrolSettings({ on: true, every: "4h_daytime", days: "every_day", focus: "ci" }),
    ).toMatchObject({
      on: true,
      mode: "interval",
      intervalHours: 4,
      from: "08:00",
      to: "20:00",
      days: [0, 1, 2, 3, 4, 5, 6],
      focus: "ci",
    });

    expect(decodeBotPatrolSettings({ on: false, every: "2h", days: "weekdays" })).toMatchObject({
      on: false,
      mode: "interval",
      intervalHours: 2,
      from: "08:00",
      to: "20:00",
      days: [1, 2, 3, 4, 5],
    });

    expect(
      decodeBotPatrolSettings({ on: true, every: "twice_daily", days: "weekdays" }),
    ).toMatchObject({
      mode: "times",
      times: ["09:00", "18:00"],
      days: [1, 2, 3, 4, 5],
    });

    expect(
      decodeBotPatrolSettings({ on: true, every: "mornings", days: "every_day" }),
    ).toMatchObject({
      mode: "times",
      times: ["09:00"],
      days: [0, 1, 2, 3, 4, 5, 6],
    });
  });

  it("preserves explicit empty days and custom fields in modern patrol settings", () => {
    const decoded = decodeBotPatrolSettings({
      on: true,
      mode: "times",
      intervalHours: 3,
      from: "07:30",
      to: "21:15",
      times: ["18:05", "9:00", "18:05"],
      days: [],
      focus: "PRs",
    });
    expect(decoded.mode).toBe("times");
    expect(decoded.times).toEqual(["09:00", "18:05"]);
    expect(decoded.days).toEqual([]);
    expect(decoded.from).toBe("07:30");
    expect(decoded.to).toBe("21:15");
  });

  it("migrates legacy tidy presets and preserves custom tidy schedules", () => {
    expect(decodeBotTidySettings({ on: true, every: "nightly" })).toMatchObject({
      on: true,
      timeOfDay: "03:00",
      days: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(decodeBotTidySettings({ on: true, every: "weekly" })).toMatchObject({
      on: true,
      timeOfDay: "03:00",
      days: [0],
    });
    expect(
      decodeBotTidySettings({ on: false, timeOfDay: "4:15", days: [5, 1, 3, 1] }),
    ).toMatchObject({
      on: false,
      timeOfDay: "04:15",
      days: [1, 3, 5],
    });
  });

  it("computes patrol runs for minute-precision windows including overnight windows", () => {
    expect(
      computePatrolTimesOfDay({
        mode: "interval",
        intervalHours: 3,
        from: "08:30",
        to: "18:15",
        times: [],
      }),
    ).toEqual(["08:30", "11:30", "14:30", "17:30"]);

    expect(
      computePatrolRunMinutes({
        mode: "interval",
        intervalHours: 2,
        from: "22:00",
        to: "06:00",
        times: [],
      }),
    ).toEqual([0, 120, 240, 360, 1320]);

    expect(
      computePatrolTimesOfDay({
        mode: "times",
        intervalHours: 4,
        from: "08:00",
        to: "20:00",
        times: ["18:45", "09:10", "18:45"],
      }),
    ).toEqual(["09:10", "18:45"]);
  });

  it("decodes and clamps staleAfterDays and applies partial patches", () => {
    expect(decodeBotStaleAfterDays(null)).toBeNull();
    expect(decodeBotStaleAfterDays(0)).toBeNull();
    expect(decodeBotStaleAfterDays(12)).toBe(12);
    expect(decodeBotStaleAfterDays(120)).toBe(90);

    const patchedPatrol = applyBotPatrolPatch(DEFAULT_BOT_PATROL, {
      mode: "times",
      times: ["10:30", "15:45"],
      days: [1, 3, 5],
    });
    expect(patchedPatrol.mode).toBe("times");
    expect(patchedPatrol.times).toEqual(["10:30", "15:45"]);
    expect(patchedPatrol.days).toEqual([1, 3, 5]);
    expect(patchedPatrol.intervalHours).toBe(4);

    const patchedTidy = applyBotTidyPatch(DEFAULT_BOT_TIDY, {
      timeOfDay: "02:45",
      days: [1, 2, 3, 4, 5],
    });
    expect(patchedTidy.timeOfDay).toBe("02:45");
    expect(patchedTidy.days).toEqual([1, 2, 3, 4, 5]);
  });
});
