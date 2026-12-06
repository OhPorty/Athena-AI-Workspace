import { describe, expect, it } from "vitest";
import { checkSchedule, describeSchedule, nextRun, parseCron } from "../src/tasks/schedule.ts";

const at = (s: string) => new Date(s).getTime();
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toString().slice(0, 21));

describe("schedules", () => {
  const now = at("2026-11-10T10:15:00"); // a Tuesday

  it("once runs at its time, then never again", () => {
    const s = { kind: "once" as const, at: at("2026-11-12T09:30:00") };
    expect(nextRun(s, now)).toBe(s.at);
    expect(nextRun(s, now, s.at)).toBeUndefined();
  });

  it("every N minutes counts from the last run, and an overdue one runs once, now", () => {
    const s = { kind: "every" as const, minutes: 60 };
    expect(nextRun(s, now)).toBe(now + 3_600_000);
    expect(nextRun(s, now, now - 600_000)).toBe(now + 3_000_000);
    expect(nextRun(s, now, now - 10 * 3_600_000)).toBe(now);
    expect(() => checkSchedule({ kind: "every", minutes: 1 })).toThrow("5 minutes");
  });

  it("daily at a time, optionally on chosen days", () => {
    expect(iso(nextRun({ kind: "daily", time: "08:30" }, now))).toBe("Wed Nov 11 2026 08:30");
    expect(iso(nextRun({ kind: "daily", time: "11:00" }, now))).toBe("Tue Nov 10 2026 11:00");
    expect(iso(nextRun({ kind: "daily", time: "08:30", days: [1] }, now))).toBe("Mon Nov 16 2026 08:30");
    expect(checkSchedule({ kind: "daily", time: "6pm", days: [5, 1, 2, 3, 4] })).toEqual({ kind: "daily", time: "18:00", days: [1, 2, 3, 4, 5] });
    expect(describeSchedule({ kind: "daily", time: "08:30", days: [1, 2, 3, 4, 5] })).toBe("weekdays at 08:30");
    expect(() => checkSchedule({ kind: "daily", time: "25:00" })).toThrow();
  });

  it("cron, including ranges, steps, names and either-day matching", () => {
    expect(iso(nextRun({ kind: "cron", expr: "30 8 * * 1-5" }, now))).toBe("Wed Nov 11 2026 08:30");
    expect(iso(nextRun({ kind: "cron", expr: "*/20 * * * *" }, now))).toBe("Tue Nov 10 2026 10:20");
    expect(iso(nextRun({ kind: "cron", expr: "0 9 * * sat" }, now))).toBe("Sat Nov 14 2026 09:00");
    expect(iso(nextRun({ kind: "cron", expr: "0 0 1 jan *" }, now))).toBe("Fri Jan 01 2027 00:00");
    expect(iso(nextRun({ kind: "cron", expr: "0 12 13 * 5" }, now))).toBe("Fri Nov 13 2026 12:00");
    expect(iso(nextRun({ kind: "cron", expr: "@daily" }, now))).toBe("Wed Nov 11 2026 00:00");
    expect(() => parseCron("61 * * * *")).toThrow("out of range");
    expect(() => parseCron("* * *")).toThrow("five fields");
  });
});
