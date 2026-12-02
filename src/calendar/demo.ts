// A stand-in for the shop's Google Calendar, used when no Google credentials are configured, so the whole booking flow can be
// tried without any account. It starts with the busy blocks listed in the shop's `demoBusy` (relative to today, so there is always
// something to see) and remembers what gets booked until the server restarts.
import { addDays, localNow, parseHm, zonedInstant } from "../core/time";
import type { Interval, ShopInfo } from "../core/types";
import type { CalendarSource, CalendarTarget, CreatedEvent, NewEvent } from "./source";

export class DemoCalendar implements CalendarSource {
  readonly kind = "demo" as const;
  readonly invitesGuests = false;
  private readonly written = new Map<string, Map<string, NewEvent>>();
  private readonly shops: Map<string, ShopInfo>;

  constructor(
    shops: ShopInfo[],
    private readonly now: () => Date = () => new Date(),
  ) {
    this.shops = new Map(shops.map((shop) => [shop.id, shop]));
  }

  async busy(target: CalendarTarget, from: number, to: number): Promise<Interval[]> {
    const today = localNow(target.timezone, this.now()).date;
    const blocks: Interval[] = [];
    for (const rule of this.shops.get(target.shopId)?.demoBusy ?? []) {
      const date = addDays(today, rule.dayOffset);
      const start = zonedInstant(target.timezone, date, parseHm(rule.from) ?? 0);
      const end = zonedInstant(target.timezone, date, parseHm(rule.to) ?? 0);
      if (start !== null && end !== null) blocks.push({ start, end });
    }
    for (const event of this.written.get(target.shopId)?.values() ?? []) blocks.push({ start: event.start, end: event.end });
    return blocks.filter((block) => block.start < to && block.end > from);
  }

  async createEvent(target: CalendarTarget, event: NewEvent): Promise<CreatedEvent> {
    const events = this.written.get(target.shopId) ?? new Map<string, NewEvent>();
    this.written.set(target.shopId, events);
    if (events.has(event.id)) return { id: event.id, existed: true };
    events.set(event.id, event);
    return { id: event.id, existed: false };
  }

  async ping(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "demo calendar: bookings are not written to Google Calendar" };
  }

  /** The events written so far for one shop (tests and the demo banner use it). */
  events(shopId: string): NewEvent[] {
    return [...(this.written.get(shopId)?.values() ?? [])];
  }

  close(): void {}
}
