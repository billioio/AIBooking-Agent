// Calendar and clock helpers. Dates are plain "YYYY-MM-DD" strings and times are "HH:MM" wall-clock strings in the
// shop's own time zone, so nothing here depends on the server's time zone.
import type { Lang } from "./types";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export type LocalNow = { date: string; minutes: number };

// The current date and minutes-since-midnight in the given IANA time zone.
export function localNow(timeZone: string, now: Date = new Date()): LocalNow {
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const DAY_MS = 86_400_000;

// How far the wall clock of `timeZone` is ahead of UTC at the instant `ms`, in milliseconds.
function offsetAt(timeZone: string, ms: number): number {
  const p = Object.fromEntries(formatterFor(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - Math.floor(ms / 1000) * 1000;
}

// The instant (ms since the epoch) at which the wall clock of `timeZone` reads `minutes` after midnight on `date`.
// null when that wall-clock time doesn't exist (inside the hour skipped when clocks go forward); when it happens twice
// (clocks going back) the earlier instant is returned.
export function zonedInstant(timeZone: string, date: string, minutes: number): number | null {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const offsets = [...new Set([offsetAt(timeZone, wall - DAY_MS), offsetAt(timeZone, wall + DAY_MS)])];
  const valid = offsets.map((offset) => wall - offset).filter((instant) => offsetAt(timeZone, instant) === wall - instant);
  return valid.length > 0 ? Math.min(...valid) : null;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Strict calendar check: "2026-02-30" is rejected.
export function isValidDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// 0 = Sunday ... 6 = Saturday
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHm(value: string): number | null {
  const match = HM_RE.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function formatHm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const weekdayName = (date: string, short = false): string => {
  const name = WEEKDAYS[weekdayOf(date)]!;
  return short ? name.slice(0, 3) : name;
};

const WEEKDAYS_ZH = ["日", "一", "二", "三", "四", "五", "六"];

// "2026-12-04" -> zh-TW "12/4（週五）" or "2026 年 12 月 4 日（週五）"; en "Fri 4 Dec" or "Friday 4 December 2026"
export function formatDate(date: string, lang: Lang = "en", short = true): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  if (lang === "zh-TW") {
    const weekday = `週${WEEKDAYS_ZH[weekdayOf(date)]}`;
    return short ? `${m}/${d}（${weekday}）` : `${y} 年 ${m} 月 ${d} 日（${weekday}）`;
  }
  const month = MONTHS[m - 1]!;
  return short ? `${weekdayName(date, true)} ${d} ${month.slice(0, 3)}` : `${weekdayName(date)} ${d} ${month} ${y}`;
}

// "19:05" -> en "7:05 PM", zh-TW "19:05"
export function formatClock(time: string, lang: Lang = "en"): string {
  const minutes = parseHm(time);
  if (minutes === null || lang === "zh-TW") return time;
  const h = Math.floor(minutes / 60);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(minutes % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

// "17:30" + 60 -> "18:30" (wraps at midnight)
export function addToHm(time: string, minutes: number): string {
  return formatHm((((parseHm(time) ?? 0) + minutes) % 1440 + 1440) % 1440);
}

// The instant the given local date starts at (midnight, or the first valid minute when a clock change skips it).
export function dayStart(timeZone: string, date: string): number {
  return zonedInstant(timeZone, date, 0) ?? zonedInstant(timeZone, date, 60) ?? Date.parse(`${date}T00:00:00Z`);
}

// "GMT+8", "PST" ... the zone's short name at the given local date and time.
export function zoneAbbreviation(timeZone: string, date: string, time: string): string {
  const instant = zonedInstant(timeZone, date, parseHm(time) ?? 0) ?? Date.parse(`${date}T12:00:00Z`);
  const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(new Date(instant)).find((p) => p.type === "timeZoneName");
  return part?.value ?? timeZone;
}
