// Repeating time blocks: a small, predictable subset of iCalendar RRULE.
//   FREQ=DAILY|WEEKLY|MONTHLY, INTERVAL=n, BYDAY=MO,TU,… (weekly), COUNT=n, UNTIL=YYYYMMDD
// Times are local ("YYYY-MM-DDTHH:mm"). Each occurrence is identified by its date
// (at most one per day), which is also how per-occurrence exceptions are keyed.
import type { BlockException, TimeBlock } from "./types.ts";

export const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY";
  interval: number;
  byDay?: number[]; // 0 = Sunday
  count?: number;
  until?: string; // inclusive local date "YYYY-MM-DD"
}

export class RuleError extends Error {}

export function parseRule(text: string): Rule {
  const parts = Object.fromEntries(
    text
      .replace(/^RRULE:/i, "")
      .split(";")
      .filter(Boolean)
      .map((p) => {
        const [k, v = ""] = p.split("=");
        return [k.trim().toUpperCase(), v.trim().toUpperCase()];
      }),
  );
  const freq = parts.FREQ;
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY") {
    throw new RuleError(`Repeat must be daily, weekly or monthly (got "${text}").`);
  }
  const known = new Set(["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL", "WKST"]);
  const unknown = Object.keys(parts).filter((k) => !known.has(k));
  if (unknown.length) throw new RuleError(`Unsupported repeat option: ${unknown.join(", ")}.`);
  const rule: Rule = { freq, interval: 1 };
  if (parts.INTERVAL) {
    const n = Number(parts.INTERVAL);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new RuleError("INTERVAL must be a whole number from 1 to 365.");
    rule.interval = n;
  }
  if (parts.BYDAY) {
    if (freq !== "WEEKLY") throw new RuleError("Days of the week only work with weekly repeats.");
    const days = parts.BYDAY.split(",").map((d: string) => WEEKDAYS.indexOf(d as (typeof WEEKDAYS)[number]));
    if (days.some((d: number) => d < 0)) throw new RuleError(`Unknown day in BYDAY=${parts.BYDAY} (use MO,TU,WE,TH,FR,SA,SU).`);
    rule.byDay = [...new Set<number>(days)].sort();
  }
  if (parts.COUNT) {
    const n = Number(parts.COUNT);
    if (!Number.isInteger(n) || n < 1) throw new RuleError("COUNT must be a positive whole number.");
    rule.count = n;
  }
  if (parts.UNTIL) {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(parts.UNTIL);
    if (!m) throw new RuleError("UNTIL must look like 20270131.");
    rule.until = `${m[1]}-${m[2]}-${m[3]}`;
  }
  return rule;
}

export function formatRule(rule: Rule): string {
  const parts = [`FREQ=${rule.freq}`];
  if (rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.byDay?.length) parts.push(`BYDAY=${rule.byDay.map((d) => WEEKDAYS[d]).join(",")}`);
  if (rule.count) parts.push(`COUNT=${rule.count}`);
  if (rule.until) parts.push(`UNTIL=${rule.until.replace(/-/g, "")}`);
  return parts.join(";");
}

/** Friendly presets accepted anywhere a rule is: daily, weekdays, weekly, biweekly, monthly. */
export function presetRule(preset: string, start: string): string | null {
  const day = WEEKDAYS[toDate(start).getDay()];
  switch (preset.trim().toLowerCase()) {
    case "daily":
      return "FREQ=DAILY";
    case "weekdays":
      return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
    case "weekly":
      return `FREQ=WEEKLY;BYDAY=${day}`;
    case "biweekly":
      return `FREQ=WEEKLY;INTERVAL=2;BYDAY=${day}`;
    case "monthly":
      return "FREQ=MONTHLY";
    default:
      return null;
  }
}

/** "Weekly on Monday", "Every 2 weeks on Mon, Wed", "Daily", "Monthly on day 7". */
export function describeRule(text: string, start: string): string {
  let rule: Rule;
  try {
    rule = parseRule(text);
  } catch {
    return text;
  }
  const every = (unit: string) => (rule.interval > 1 ? `Every ${rule.interval} ${unit}s` : unit === "day" ? "Daily" : unit === "week" ? "Weekly" : "Monthly");
  let out: string;
  if (rule.freq === "DAILY") out = every("day");
  else if (rule.freq === "MONTHLY") out = `${every("month")} on day ${toDate(start).getDate()}`;
  else {
    const days = rule.byDay?.length ? rule.byDay : [toDate(start).getDay()];
    const isWeekdays = days.join() === "1,2,3,4,5" && rule.interval === 1;
    out = isWeekdays ? "Every weekday" : `${every("week")} on ${days.length === 1 ? DAY_NAMES[days[0]] : days.map((d) => DAY_NAMES[d].slice(0, 3)).join(", ")}`;
  }
  if (rule.until) out += `, until ${rule.until}`;
  if (rule.count) out += `, ${rule.count} times`;
  return out;
}

// ---------------------------------------------------------------- dates

function pad(n: number) {
  return String(n).padStart(2, "0");
}

export function toDate(local: string): Date {
  const [d, t = "00:00"] = local.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [h, min] = t.split(":").map(Number);
  return new Date(y, m - 1, day, h, min);
}

export function fromDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

// ---------------------------------------------------------------- expansion

export interface Occurrence {
  /** Date of the original (unmodified) occurrence, "YYYY-MM-DD": its identity. */
  date: string;
  start: string;
  end: string;
  /** True when moved or resized on its own. */
  changed: boolean;
}

/** Original occurrence starts, in order, until `to` (exclusive) or the rule ends. */
function* originals(block: TimeBlock, rule: Rule, to: string): Generator<Date> {
  const first = toDate(block.start);
  const limit = toDate(to);
  const until = rule.until ? toDate(`${rule.until}T23:59`) : null;
  let n = 0;
  const emit = (d: Date) => {
    if (d < first) return "skip";
    if ((until && d > until) || d >= limit || (rule.count && n >= rule.count)) return "stop";
    n++;
    return "ok";
  };
  for (let i = 0; i < 20_000; i++) {
    if (rule.freq === "DAILY") {
      const d = addDays(first, i * rule.interval);
      const r = emit(d);
      if (r === "stop") return;
      if (r === "ok") yield d;
    } else if (rule.freq === "WEEKLY") {
      const days = rule.byDay?.length ? rule.byDay : [first.getDay()];
      const weekStart = addDays(first, -first.getDay() + i * 7 * rule.interval); // that week's Sunday, same time
      for (const wd of days) {
        const d = addDays(weekStart, wd);
        const r = emit(d);
        if (r === "stop") return;
        if (r === "ok") yield d;
      }
    } else {
      const d = new Date(first);
      d.setDate(1);
      d.setMonth(first.getMonth() + i * rule.interval);
      if (new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() < first.getDate()) continue; // e.g. no 31st
      d.setDate(first.getDate());
      const r = emit(d);
      if (r === "stop") return;
      if (r === "ok") yield d;
    }
  }
}

/** Occurrences overlapping [from, to), with exceptions applied (moved or skipped dates). */
export function expand(block: TimeBlock, from: string, to: string): Occurrence[] {
  if (!block.repeat) {
    return block.end > from && block.start < to ? [{ date: block.start.slice(0, 10), start: block.start, end: block.end, changed: false }] : [];
  }
  const rule = parseRule(block.repeat);
  const length = toDate(block.end).getTime() - toDate(block.start).getTime();
  const exceptions = new Map((block.exceptions ?? []).map((e) => [e.date, e]));
  const out: Occurrence[] = [];
  // Look a day past `to`: an exception can move an occurrence earlier into the range.
  const horizon = fromDate(addDays(toDate(to), 1));
  for (const d of originals(block, rule, horizon)) {
    const date = fromDate(d).slice(0, 10);
    const ex = exceptions.get(date);
    if (ex?.skip) continue;
    const start = ex?.start ?? fromDate(d);
    const end = ex?.end ?? fromDate(new Date(d.getTime() + length));
    if (end > from && start < to) out.push({ date, start, end, changed: !!ex });
  }
  return out;
}

/** Is `date` an original occurrence of this block? */
export function isOccurrence(block: TimeBlock, date: string): boolean {
  if (!block.repeat) return block.start.slice(0, 10) === date;
  const rule = parseRule(block.repeat);
  for (const d of originals(block, rule, `${date}T23:59`)) if (fromDate(d).slice(0, 10) === date) return true;
  return false;
}

export type { BlockException };
