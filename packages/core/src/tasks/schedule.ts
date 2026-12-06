// When a scheduled task runs: once, every N minutes, on chosen days at a time
// of day, or a cron expression. Times are the server's local time.

export type Schedule =
  | { kind: "once"; at: number }
  | { kind: "every"; minutes: number }
  /** days: 0 = Sunday … 6 = Saturday; empty or missing means every day. */
  | { kind: "daily"; time: string; days?: number[] }
  | { kind: "cron"; expr: string };

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

function field(text: string, min: number, max: number, names?: string[]): Set<number> {
  const out = new Set<number>();
  const value = (v: string) => {
    const i = names?.indexOf(v.toLowerCase().slice(0, 3)) ?? -1;
    const n = i >= 0 ? i + min : Number(v);
    if (!Number.isInteger(n) || n < min || n > max + (max === 6 ? 1 : 0)) throw new Error(`"${v}" is out of range (${min}-${max})`);
    return max === 6 && n === 7 ? 0 : n; // 7 is Sunday too
  };
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`"${part}" has a bad step`);
    let lo: number;
    let hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-") as [string, string];
      [lo, hi] = [value(a), value(b)];
      if (max === 6 && b === "7") hi = 6;
    } else {
      lo = value(range);
      hi = stepText === undefined ? lo : max;
    }
    if (lo > hi) throw new Error(`"${part}" runs backwards`);
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = (MACROS[expr.trim().toLowerCase()] ?? expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("A cron expression has five fields: minute hour day-of-month month day-of-week (e.g. 30 8 * * 1-5).");
  const [mi, ho, dm, mo, dw] = parts as [string, string, string, string, string];
  return {
    minute: field(mi, 0, 59),
    hour: field(ho, 0, 23),
    dom: field(dm, 1, 31),
    month: field(mo, 1, 12, MONTH_NAMES),
    dow: field(dw, 0, 6, DAY_NAMES),
    domAny: dm === "*",
    dowAny: dw === "*",
  };
}

/** The first minute after `after` that matches. Standard cron: if both day fields are set, either may match. */
function nextCron(c: Cron, after: number): number | undefined {
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after + 5 * 366 * 86_400_000;
  while (d.getTime() < limit) {
    if (!c.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0);
      continue;
    }
    const domOk = c.dom.has(d.getDate());
    const dowOk = c.dow.has(d.getDay());
    const dayOk = c.domAny && c.dowAny ? true : c.domAny ? dowOk : c.dowAny ? domOk : domOk || dowOk;
    if (!dayOk) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0);
      continue;
    }
    if (!c.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0);
      continue;
    }
    if (!c.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1);
      continue;
    }
    return d.getTime();
  }
  return undefined;
}

function parseTime(time: string): [number, number] {
  const m = time.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) throw new Error(`"${time}" isn't a time of day like 08:30 or 6pm.`);
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  if (h > 23 || min > 59) throw new Error(`"${time}" isn't a time of day.`);
  return [h, min];
}

/** Check a schedule and put it in its stored form. Throws with a plain message when it's wrong. */
export function checkSchedule(s: Schedule): Schedule {
  switch (s.kind) {
    case "once":
      if (!Number.isFinite(s.at)) throw new Error("Give the date and time to run at.");
      return { kind: "once", at: s.at };
    case "every":
      if (!Number.isFinite(s.minutes) || s.minutes < 5) throw new Error("Repeating tasks run at most every 5 minutes.");
      return { kind: "every", minutes: Math.round(s.minutes) };
    case "daily": {
      const [h, m] = parseTime(s.time);
      const days = [...new Set((s.days ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
      return { kind: "daily", time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, ...(days.length && days.length < 7 ? { days } : {}) };
    }
    case "cron":
      parseCron(s.expr);
      return { kind: "cron", expr: s.expr.trim() };
    default:
      throw new Error("Unknown schedule.");
  }
}

/**
 * When the task should next run, after `now`. `lastRun` anchors repeating
 * intervals. Undefined when it never will again (a one-off that has run).
 */
export function nextRun(s: Schedule, now: number, lastRun?: number): number | undefined {
  switch (s.kind) {
    case "once":
      return lastRun === undefined ? s.at : undefined;
    case "every": {
      const step = s.minutes * 60_000;
      if (lastRun === undefined) return now + step;
      // Missed runs (server off, task paused) don't pile up: an overdue task runs once, now.
      return Math.max(lastRun + step, now);
    }
    case "daily": {
      const [h, m] = parseTime(s.time);
      const d = new Date(now);
      d.setSeconds(0, 0);
      d.setHours(h, m);
      if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      for (let i = 0; i < 8; i++) {
        if (!s.days?.length || s.days.includes(d.getDay())) return d.getTime();
        d.setDate(d.getDate() + 1);
        d.setHours(h, m);
      }
      return undefined;
    }
    case "cron":
      return nextCron(parseCron(s.expr), now);
  }
}

const DAY_LABEL = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The schedule in words, for lists and confirmations. */
export function describeSchedule(s: Schedule): string {
  switch (s.kind) {
    case "once":
      return `once, ${new Date(s.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
    case "every":
      return s.minutes % 1440 === 0 ? `every ${s.minutes / 1440 === 1 ? "day" : `${s.minutes / 1440} days`}` : s.minutes % 60 === 0 ? `every ${s.minutes / 60 === 1 ? "hour" : `${s.minutes / 60} hours`}` : `every ${s.minutes} minutes`;
    case "daily": {
      const days = s.days ?? [];
      const when =
        !days.length ? "every day" : days.join() === "1,2,3,4,5" ? "weekdays" : days.join() === "0,6" ? "weekends" : days.map((d) => DAY_LABEL[d]).join(", ");
      return `${when} at ${s.time}`;
    }
    case "cron":
      return `cron ${s.expr}`;
  }
}
