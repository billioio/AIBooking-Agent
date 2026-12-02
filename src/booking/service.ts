// Availability and booking against the shop's calendar. This is the only place that writes to the calendar, and it does so under a
// per-shop lock: check that the slot is still free, take it in the ledger, write the event, confirm.
import { dateProblem, freeStarts, suggestDays, type DateProblem, type DaySlots, type SuggestOptions } from "../core/availability";
import type { Ledger } from "../core/ledger";
import type { Logger } from "../core/log";
import { serviceName, servicePrice, shopName } from "../core/shops";
import { addDays, dayStart, localNow, parseHm, zonedInstant } from "../core/time";
import type { BookingDetails, Guest, Interval, Lang, ServiceInfo, ShopInfo } from "../core/types";
import { calendarEventId, newBookingCode } from "../core/util";
import { shopCalendarEntry } from "../calendar/event";
import { CalendarError, type CalendarSource, type CalendarTarget } from "../calendar/source";

const MINUTE = 60_000;

/** The calendar could not be read (or the booking could not be written for a definite reason). */
export class CalendarUnavailableError extends Error {
  constructor(
    message: string,
    readonly code: CalendarError["code"] | "unknown" = "unavailable",
  ) {
    super(message);
    this.name = "CalendarUnavailableError";
  }
}

export interface BookingServiceDeps {
  calendar: CalendarSource;
  ledger: Ledger;
  log: Logger;
  now?: () => Date;
  /** How long a calendar read is reused for browsing (default 10 s). Booking always reads fresh. */
  cacheMs?: number;
  /** How long an unfinished booking keeps its slot (default 15 min). */
  holdMs?: number;
}

export type SlotsResult = { ok: true; slots: string[] } | { ok: false; problem: DateProblem };

export type BookResult =
  | {
      ok: true;
      booking: BookingDetails;
      eventId: string;
      link?: string;
      existed: boolean;
      /** The calendar itself e-mailed the customer an invitation (so no invite e-mail of ours is needed). */
      invited: boolean;
    }
  | {
      ok: false;
      code: "slot_taken" | "invalid_slot" | "calendar_unavailable" | "calendar_rejected";
      /** False when the calendar write may or may not have happened: the same card can be confirmed again safely. */
      definite: boolean;
      message: string;
    };

export interface BookInput {
  shop: ShopInfo;
  service: ServiceInfo;
  date: string;
  time: string;
  guest: Guest;
  /** The confirmation card's id: the idempotency key. */
  proposalId: string;
  /** The customer's language (for the details they get back and the invite e-mail). */
  lang: Lang;
  /**
   * The shop owner's own calendar addresses: invited next to the customer, so every booking reaches the owner's phone whether or not the
   * customer gave an e-mail address. An address the customer typed themselves is listed once.
   */
  ownerGuests?: Array<{ email: string; name?: string }>;
}

export class BookingService {
  private readonly cache = new Map<string, { at: number; busy: Interval[] }>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly pings = new Map<string, { at: number; result: { ok: boolean; detail: string } }>();

  constructor(private readonly deps: BookingServiceDeps) {}

  private nowMs(): number {
    return (this.deps.now?.() ?? new Date()).getTime();
  }

  private get holdMs(): number {
    return this.deps.holdMs ?? 15 * MINUTE;
  }

  get kind(): CalendarSource["kind"] {
    return this.deps.calendar.kind;
  }

  today(shop: ShopInfo): string {
    return localNow(shop.timezone, new Date(this.nowMs())).date;
  }

  private target(shop: ShopInfo): CalendarTarget {
    return { shopId: shop.id, calendarId: shop.calendarId, timezone: shop.timezone };
  }

  /** Whether the shop's calendar can be read right now (remembered for 30 s). */
  async ping(shop: ShopInfo): Promise<{ ok: boolean; detail: string }> {
    const hit = this.pings.get(shop.id);
    if (hit && this.nowMs() - hit.at < 30_000) return hit.result;
    const result = await this.deps.calendar.ping(this.target(shop));
    this.pings.set(shop.id, { at: this.nowMs(), result });
    return result;
  }

  private async calendarBusy(shop: ShopInfo, from: number, to: number, fresh: boolean): Promise<Interval[]> {
    const key = `${shop.id}|${from}|${to}`;
    const hit = this.cache.get(key);
    if (!fresh && hit && this.nowMs() - hit.at < (this.deps.cacheMs ?? 10_000)) return hit.busy;
    try {
      const busy = await this.deps.calendar.busy(this.target(shop), from, to);
      if (this.cache.size > 200) this.cache.clear();
      this.cache.set(key, { at: this.nowMs(), busy });
      return busy;
    } catch (error) {
      if (error instanceof CalendarError) {
        this.deps.log.warn("reading the shop calendar failed", { shop: shop.id, code: error.code, error: error.message });
        throw new CalendarUnavailableError(error.message, error.code);
      }
      throw error;
    }
  }

  /** Everything that is taken between `from` and `to`: the shop's calendar plus the slots we booked ourselves. */
  async busy(shop: ShopInfo, from: number, to: number, fresh = false): Promise<Interval[]> {
    const calendar = await this.calendarBusy(shop, from, to, fresh);
    return [...calendar, ...this.deps.ledger.busyFor(shop.id, from, to, this.nowMs(), this.holdMs)];
  }

  /** The free start times of `service` on `date` (HH:MM, shop local time), or why the day cannot be booked. */
  async slots(shop: ShopInfo, service: ServiceInfo, date: string, fresh = false): Promise<SlotsResult> {
    const problem = dateProblem(shop, date, this.today(shop));
    if (problem) return { ok: false, problem };
    const margin = shop.bufferMinutes * MINUTE;
    const busy = await this.busy(shop, dayStart(shop.timezone, date) - margin, dayStart(shop.timezone, addDays(date, 1)) + margin, fresh);
    return { ok: true, slots: freeStarts(shop, service, date, busy, this.nowMs()) };
  }

  /** The next days with room for `service`, each with a few suggested start times. */
  async suggest(shop: ShopInfo, service: ServiceInfo, fromDate: string, options: SuggestOptions = {}): Promise<DaySlots[]> {
    const today = this.today(shop);
    const start = fromDate < today ? today : fromDate;
    const horizon = Math.min(options.horizon ?? 14, shop.maxAdvanceDays + 1);
    const margin = shop.bufferMinutes * MINUTE;
    const busy = await this.busy(shop, dayStart(shop.timezone, start) - margin, dayStart(shop.timezone, addDays(start, horizon)) + margin);
    return suggestDays(shop, service, start, today, busy, this.nowMs(), { ...options, horizon });
  }

  // One booking at a time per shop: the check, the slot hold and the calendar write must not interleave with another customer's.
  private async locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  async book(input: BookInput): Promise<BookResult> {
    const { shop, service, date, time, guest, proposalId, lang } = input;
    return this.locked(shop.id, async (): Promise<BookResult> => {
      const minutes = parseHm(time);
      const startMs = minutes === null ? null : zonedInstant(shop.timezone, date, minutes);
      if (startMs === null) return { ok: false, code: "invalid_slot", definite: true, message: `${date} ${time} is not a valid time in ${shop.timezone}` };
      const endMs = startMs + service.durationMinutes * MINUTE;

      const prior = this.deps.ledger.bookingByProposal(proposalId);
      let code: string;
      if (prior && prior.state !== "failed") {
        code = prior.code; // the same card again (its first try may or may not have reached the calendar): the slot is already ours
      } else {
        let free: SlotsResult;
        try {
          free = await this.slots(shop, service, date, true);
        } catch (error) {
          if (error instanceof CalendarUnavailableError) return { ok: false, code: "calendar_unavailable", definite: true, message: error.message };
          throw error;
        }
        if (!free.ok || !free.slots.includes(time)) return { ok: false, code: "slot_taken", definite: true, message: "that time is no longer free" };
        const reserved = this.deps.ledger.reserve(
          { code: newBookingCode(), proposalId, shopId: shop.id, serviceId: service.id, startMs, endMs },
          { nowMs: this.nowMs(), holdMs: this.holdMs, bufferMs: shop.bufferMinutes * MINUTE },
        );
        if (reserved.outcome === "conflict") return { ok: false, code: "slot_taken", definite: true, message: "that time was just taken" };
        code = reserved.row.code;
      }

      const booking: BookingDetails = {
        code,
        shopId: shop.id,
        shopName: shopName(shop, lang),
        shopPhone: shop.phone,
        address: shop.address,
        timezone: shop.timezone,
        serviceId: service.id,
        serviceName: serviceName(service, lang),
        durationMinutes: service.durationMinutes,
        price: servicePrice(service, lang),
        date,
        time,
        lang,
      };
      try {
        const customer = guest.email ? [{ email: guest.email, name: guest.name }] : [];
        const owner = (input.ownerGuests ?? []).filter(({ email }) => email.toLowerCase() !== guest.email?.toLowerCase());
        const guests = [...customer, ...owner];
        const attendees = this.deps.calendar.invitesGuests && guests.length > 0 ? guests : undefined;
        const created = await this.deps.calendar.createEvent(this.target(shop), {
          id: calendarEventId(shop.id, code),
          ...shopCalendarEntry(shop, service, booking, guest),
          start: startMs,
          end: endMs,
          timeZone: shop.timezone,
          extra: { bookingCode: code, source: "ai-booking-chatbot" },
          ...(attendees ? { attendees } : {}),
        });
        this.deps.ledger.markConfirmed(code, created.id, this.nowMs());
        this.cache.clear(); // the calendar just changed
        this.deps.log.info("booking written to the calendar", { code, shop: shop.id, calendar: this.deps.calendar.kind, existed: created.existed });
        return { ok: true, booking, eventId: created.id, link: created.link, existed: created.existed, invited: created.invited === true && Boolean(guest.email) };
      } catch (error) {
        if (!(error instanceof CalendarError)) throw error;
        this.deps.log.warn("writing the booking to the calendar failed", { code, shop: shop.id, kind: error.code, definite: error.definite, error: error.message });
        if (error.definite) {
          this.deps.ledger.markFailed(code, this.nowMs());
          return { ok: false, code: error.code === "rejected" ? "calendar_rejected" : "calendar_unavailable", definite: true, message: error.message };
        }
        return { ok: false, code: "calendar_unavailable", definite: false, message: error.message };
      }
    });
  }
}

export const findService = (shop: ShopInfo, id: string | undefined): ServiceInfo | undefined => (id ? shop.services.find((s) => s.id === id) : undefined);
