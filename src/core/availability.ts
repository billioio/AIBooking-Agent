// The availability engine: which start times can a customer still book? Pure functions. The busy blocks (the shop's Google
// Calendar plus the bookings we made ourselves) come in as arguments, so everything here is easy to test.
import { addDays, formatHm, isValidDate, parseHm, weekdayOf, zonedInstant } from "./time";
import type { Interval, ServiceInfo, ShopInfo } from "./types";

export type DateProblem = { code: "invalid" } | { code: "past" } | { code: "too_far"; last: string } | { code: "closed" };

const MINUTE = 60_000;

/** Why nothing can be booked on `date` (the shop's local calendar date), or undefined when the day is open for booking. */
export function dateProblem(shop: ShopInfo, date: string, today: string): DateProblem | undefined {
  if (!isValidDate(date)) return { code: "invalid" };
  if (date < today) return { code: "past" };
  const last = addDays(today, shop.maxAdvanceDays);
  if (date > last) return { code: "too_far", last };
  if (shop.closedDates.includes(date) || shop.hours[weekdayOf(date)]!.length === 0) return { code: "closed" };
  return undefined;
}

/**
 * The start times (HH:MM, shop local) at which `service` fits on `date`: inside the opening hours, on the slot grid, after the
 * minimum notice, and clear of every busy block (plus the shop's buffer on both sides).
 */
export function freeStarts(shop: ShopInfo, service: ServiceInfo, date: string, busy: readonly Interval[], nowMs: number): string[] {
  if (!isValidDate(date) || shop.closedDates.includes(date)) return [];
  const earliest = nowMs + shop.minNoticeMinutes * MINUTE;
  const buffer = shop.bufferMinutes * MINUTE;
  const duration = service.durationMinutes * MINUTE;
  const starts: string[] = [];
  for (const range of shop.hours[weekdayOf(date)]!) {
    for (let minutes = range.open; minutes + service.durationMinutes <= range.close; minutes += shop.slotStepMinutes) {
      const start = zonedInstant(shop.timezone, date, minutes);
      if (start === null || start < earliest) continue;
      const end = start + duration;
      if (busy.some((block) => start < block.end + buffer && end + buffer > block.start)) continue;
      starts.push(formatHm(minutes));
    }
  }
  return starts;
}

/** At most `count` items, evenly spread over the list (first and last included). */
export function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  if (count <= 1) return items.slice(0, count);
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

/** Start times from `from` (inclusive) to `to` (exclusive), in minutes after midnight. */
export interface TimeWindow {
  from: number;
  to: number;
}

export type DayPart = "morning" | "noon" | "afternoon" | "evening";

/** What "morning", "noon", "afternoon" and "evening" mean for a start time. */
export const DAY_PARTS: Record<DayPart, TimeWindow> = {
  morning: { from: 0, to: 720 },
  noon: { from: 660, to: 840 },
  afternoon: { from: 720, to: 1080 },
  evening: { from: 1080, to: 1440 },
};

export const isDayPart = (value: unknown): value is DayPart => typeof value === "string" && Object.hasOwn(DAY_PARTS, value);

/** The start times (HH:MM) that fall inside the window. */
export function inWindow(slots: string[], window: TimeWindow): string[] {
  return slots.filter((slot) => {
    const minutes = parseHm(slot);
    return minutes !== null && minutes >= window.from && minutes < window.to;
  });
}

/** The `count` times closest to `preferred` (HH:MM), in chronological order. */
export function nearestSlots(slots: string[], preferred: string, count: number): string[] {
  const target = parseHm(preferred);
  if (target === null) return slots.slice(0, count);
  return [...slots]
    .sort((a, b) => Math.abs((parseHm(a) ?? 0) - target) - Math.abs((parseHm(b) ?? 0) - target) || a.localeCompare(b))
    .slice(0, count)
    .sort();
}

export interface DaySlots {
  date: string;
  slots: string[];
}

export interface SuggestOptions {
  /** HH:MM: show the times closest to it; without it the times are spread over the day. */
  preferred?: string;
  /** Show the earliest times of each day instead of spreading them over the day ("what is the soonest I can come?"). */
  earliest?: boolean;
  /** Only start times inside this window (see DAY_PARTS). */
  window?: TimeWindow;
  /** How many days to return (default 3). */
  days?: number;
  /** How many times per day (default 3). */
  perDay?: number;
  /** How many days ahead to look (default 14). */
  horizon?: number;
}

/** The next days that still have room for `service`, starting at `fromDate`, each with a few suggested times. */
export function suggestDays(shop: ShopInfo, service: ServiceInfo, fromDate: string, today: string, busy: readonly Interval[], nowMs: number, options: SuggestOptions = {}): DaySlots[] {
  const wantDays = options.days ?? 3;
  const perDay = options.perDay ?? 3;
  const horizon = Math.min(options.horizon ?? 14, shop.maxAdvanceDays + 1);
  const found: DaySlots[] = [];
  for (let offset = 0; offset < horizon && found.length < wantDays; offset += 1) {
    const date = addDays(fromDate < today ? today : fromDate, offset);
    if (dateProblem(shop, date, today)) continue;
    const all = freeStarts(shop, service, date, busy, nowMs);
    const slots = options.window ? inWindow(all, options.window) : all;
    if (slots.length === 0) continue;
    const picked = options.earliest ? slots.slice(0, perDay) : options.preferred && parseHm(options.preferred) !== null ? nearestSlots(slots, options.preferred, perDay) : spread(slots, perDay);
    found.push({ date, slots: picked });
  }
  return found;
}
