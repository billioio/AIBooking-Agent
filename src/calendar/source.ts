// What the booking code needs from "the shop's calendar": read the busy blocks, write one event. Google Calendar implements it
// for real (google.ts); the demo calendar (demo.ts) lets the whole flow run without any Google account.
import type { Interval } from "../core/types";

export interface CalendarTarget {
  shopId: string;
  /** Google Calendar id: "primary" or "xxx@group.calendar.google.com". */
  calendarId: string;
  timezone: string;
}

export interface NewEvent {
  /** Chosen by us, the same for every retry of one booking: that is what makes creating the event idempotent. a-v and 0-9 only. */
  id: string;
  summary: string;
  description: string;
  location?: string;
  /** Epoch milliseconds. */
  start: number;
  end: number;
  timeZone: string;
  /** Stored with the event so the shop can find it again (private extended properties in Google Calendar). */
  extra?: Record<string, string>;
  /**
   * People the calendar itself should invite by e-mail (Google Calendar then sends them its own invitation). Only given to a
   * calendar whose `invitesGuests` is true; every other calendar never receives attendees.
   */
  attendees?: Array<{ email: string; name?: string }>;
}

export interface CreatedEvent {
  id: string;
  /** Link that opens the event in the shop's Google Calendar, when the calendar offers one. */
  link?: string;
  /** True when an event with this id already existed (an earlier attempt got through). */
  existed: boolean;
  /** True when the calendar e-mailed the attendees an invitation (now, or on the attempt that created the event). */
  invited?: boolean;
}

export type CalendarErrorCode =
  /** Network trouble, timeout, 5xx or rate limit: try again later. */
  | "unavailable"
  /** The credentials were refused or lack permission for this calendar. */
  | "auth"
  /** The calendar does not exist (wrong calendar id, or not shared with our account). */
  | "not_found"
  /** The calendar refused this request (bad data). */
  | "rejected";

export class CalendarError extends Error {
  constructor(
    message: string,
    readonly code: CalendarErrorCode,
    /** False when the outcome of a write is unknown (the request may or may not have gone through). */
    readonly definite: boolean,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}

export interface CalendarSource {
  /** "google": Google Calendar API with our own credentials. "script": the shop owner's Google Apps Script bridge. "demo": in memory. */
  readonly kind: "google" | "script" | "demo";
  /** True when creating an event with `attendees` makes the calendar e-mail them an invitation, so we must not send one ourselves. */
  readonly invitesGuests: boolean;
  /** Busy blocks between `from` and `to` (epoch ms), in any order, possibly overlapping. Throws CalendarError. */
  busy(target: CalendarTarget, from: number, to: number): Promise<Interval[]>;
  /** Creates the event, or reports that it already exists. Throws CalendarError. */
  createEvent(target: CalendarTarget, event: NewEvent): Promise<CreatedEvent>;
  /** A quick check that the calendar can be read. Never throws. */
  ping(target: CalendarTarget): Promise<{ ok: boolean; detail: string }>;
  close(): void;
}
