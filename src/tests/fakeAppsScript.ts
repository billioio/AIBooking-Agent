// A fake of the Google Apps Script web app that the shop owner deploys: it answers HTTP the way a deployed web app does and, behind
// that, runs the REAL google-apps-script/Code.gs text inside node:vm. The vm only has the Apps Script services that Code.gs may use
// (Calendar v3 advanced service, MailApp, Session, ContentService, Utilities, LockService, PropertiesService, Logger) and the
// ES2019 language, with the arguments and the errors of those services modelled strictly: a wrong shape throws, and anything else
// (console, UrlFetchApp, setTimeout, a newer JavaScript function ...) is simply not there. Plain Node (no test framework).
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createContext, runInContext, Script, type Context } from "node:vm";
import { zonedInstant } from "../core/time";

export const FAKE_SECRET = "test-secret-0123456789abcdef";
export const FAKE_OWNER = "owner@gmail.example";
/** The script's clock: Tuesday 1 Dec 2026, 13:13 in Taipei. */
export const FAKE_NOW = Date.parse("2026-12-01T05:13:00Z");
export const FAKE_DEPLOYMENT = "AKfycbFAKE";
export const SECRET_PLACEHOLDER = "PASTE-A-LONG-RANDOM-STRING-HERE";
export const SHOP_CALENDAR = "shop@group.calendar.google.com";
export const CALENDAR_ZONE = "Asia/Taipei";

/** Replaces the one-line `const NAME = ...;` settings at the top of Code.gs; a setting that is null or left out stays as shipped. */
export interface ScriptConfig {
  /** null: the placeholder text, as shipped. */
  secret?: string | null;
  /** null: ["primary"], as shipped. */
  calendarIds?: string[] | null;
  extraRecipients?: string[];
  maxInvitesPerDay?: number;
  maxEventsPerDay?: number;
  version?: number;
}

export interface FakeAppsScriptOptions {
  port?: number;
  /** The script to run instead of google-apps-script/Code.gs (for testing the fake itself). */
  source?: string;
}

export interface FakeEvent {
  id: string;
  calendarId: string;
  status: "confirmed" | "tentative" | "cancelled";
  summary: string;
  description: string;
  location?: string;
  /** Epoch ms; for an all-day event the start of its first day in the calendar's time zone. */
  start: number;
  end: number;
  /** "YYYY-MM-DD" start and (exclusive) end of an all-day event. */
  days?: { start: string; end: string };
  timeZone: string;
  transparency: "opaque" | "transparent";
  attendees: Array<{ email: string; displayName?: string; responseStatus: string; organizer?: boolean; self?: boolean }>;
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
  guestsCanModify?: boolean;
  guestsCanInviteOthers?: boolean;
  guestsCanSeeOtherGuests?: boolean;
  reminders?: { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
  htmlLink: string;
  /** The sendUpdates argument of the insert that created the event. */
  sendUpdates?: string;
  /** The event resource Code.gs passed to Calendar.Events.insert, exactly as it was sent. */
  sent?: Record<string, unknown>;
  /** Created by Code.gs (true) or put there by the test (false). */
  viaScript: boolean;
  createdAt: number;
}

export interface SeedEvent {
  id?: string;
  summary?: string;
  start?: number;
  end?: number;
  /** An all-day event: first day, and the day after the last one (default: one day). */
  days?: { start: string; end?: string };
  status?: FakeEvent["status"];
  transparency?: FakeEvent["transparency"];
  /** The calendar owner declined this invitation. */
  declined?: boolean;
}

export interface FakeAttachment {
  name: string;
  contentType: string;
  content: string;
}

export interface FakeMail {
  to: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  replyTo?: string;
  name?: string;
  /** What MailApp was given as `attachments`: files made with Utilities.newBlob. */
  attachments?: FakeAttachment[];
}

/** Every HTTP request the fake received, in arrival order. `status` is 0 while unanswered (or forever for a hung or dropped one). */
export interface FakeRequest {
  method: string;
  path: string;
  query: string;
  host: string;
  headers: IncomingHttpHeaders;
  body: string;
  status: number;
}

export type FaultKind =
  /** An HTML error page with this HTTP status (default 500). */
  | "http"
  /** A 302 to a one-time URL that has expired: the script has run, the answer is lost. */
  | "broken-echo"
  /** 200 with text that is not JSON. */
  | "bad-json"
  /** 302 to accounts.google.com: the deployment is not shared with "Anyone". Nothing runs. */
  | "signin"
  /** 200 with Google's sign-in page. */
  | "signin-page"
  /** 200 with "Authorization is required to perform that action". Nothing runs. */
  | "authorization"
  /** 200 with "Script function not found: doPost". Nothing runs. */
  | "no-do-post"
  /** 404 with "Sorry, unable to open the file at present": wrong URL, or the deployment was deleted. */
  | "unable-to-open"
  /** 200 with some other HTML page. */
  | "html"
  /** Never answers (until reset or close). */
  | "hang"
  /** Closes the connection without answering. */
  | "drop"
  /** Answers normally, after `ms` milliseconds. */
  | "delay"
  /** 302 to a host that is not Google's; fake.foreign records what arrives there. */
  | "foreign-redirect"
  /** `redirects` redirects (default 1) between the POST and the answer. */
  | "chain";

export interface FakeFault {
  kind: FaultKind;
  /** How many of the next matching requests it affects (default 1). */
  times?: number;
  /** "exec": the request to the web app URL (default). "echo": the request to the one-time URL, after the script has run. */
  stage?: "exec" | "echo";
  /** exec stage: run Code.gs before failing, like an answer that got lost on its way back (default: nothing runs). */
  runScript?: boolean;
  /** Only requests for this action. */
  action?: string;
  status?: number;
  ms?: number;
  redirects?: number;
}

export type ServiceName =
  | "Calendar.Events.insert"
  | "Calendar.Events.get"
  | "Calendar.Events.list"
  | "Calendar.Freebusy.query"
  | "MailApp.sendEmail"
  | "MailApp.getRemainingDailyQuota"
  | "Session.getEffectiveUser"
  | "PropertiesService.getProperty"
  | "PropertiesService.setProperty"
  | "LockService.waitLock";

/** Makes an Apps Script service throw, the way Apps Script and Google do. */
export interface ServiceFault {
  on: ServiceName;
  times?: number;
  /** Calendar methods: the HTTP status of Google's answer (default 500). */
  status?: number;
  reason?: string;
  message?: string;
  /** A plain Error with this text and no details: what Apps Script itself throws, for example "Service invoked too many times". */
  plain?: string;
  /** insert: store the event first and then throw, like a request that got through but whose answer was lost. */
  afterStoring?: boolean;
  /** Return this instead of the real answer. */
  answer?: unknown;
}

export interface FakeAppsScript {
  /** http://127.0.0.1:PORT/macros/s/AKfycbFAKE/exec */
  url: string;
  /** The same deployment in the form Google Workspace domains use. */
  workspaceUrl: string;
  /** What SECRET is set to in the running script. */
  secret: string;
  owner: string;
  /** The script's clock. */
  clock: { now: number };
  /** The other host that a "foreign-redirect" points at: it records everything it is sent. */
  foreign: { origin: string; requests: Array<{ method: string; path: string; headers: IncomingHttpHeaders; body: string }> };
  requests: FakeRequest[];
  /** What Code.gs wrote with Logger.log. */
  logs: string[];
  /** The mails MailApp sent. */
  mails: FakeMail[];
  /** Recipients MailApp may still send to today. */
  mailQuota: number;
  /** The script properties (Code.gs keeps its daily counters there). */
  properties: Map<string, string>;
  /** Every Apps Script service call Code.gs made, "Calendar.Events.insert" and so on. */
  calls: string[];
  lock: { acquired: number; released: number; held: boolean; /** The timeouts the script asked waitLock for, in milliseconds. */ waits: number[] };
  /** Rules of the model that the script (or a client) broke: writes outside the script lock, the secret in a place it must not be, ... */
  violations: string[];
  /** Redirects carry an absolute Location (http://host/macros/echo?...) instead of a path, as Google's do. */
  absoluteLocations: boolean;
  /** Evaluates JavaScript inside a fresh run of Code.gs and returns the result (JSON values only). */
  script: { run(expression: string): unknown };
  /** Run Code.gs with these settings on top of the default ones (secret FAKE_SECRET, calendars "primary" and the shop's) until the next reset. */
  configure(config: ScriptConfig): void;
  addCalendar(id: string, info?: { name?: string; timeZone?: string }): void;
  /** A busy block that was not created through the script (the owner's own appointment). */
  addBusy(calendarId: string, start: number, end: number, title?: string): FakeEvent;
  addTransparent(calendarId: string, start: number, end: number): FakeEvent;
  addDeclined(calendarId: string, start: number, end: number): FakeEvent;
  /** A deleted event that still holds its id. */
  addCancelled(calendarId: string, id: string, start: number, end: number): FakeEvent;
  addAllDay(calendarId: string, firstDay: string, dayAfterLast?: string): FakeEvent;
  addEvent(calendarId: string, event: SeedEvent): FakeEvent;
  /** All events of a calendar, seeded and created. */
  events(calendarId: string): FakeEvent[];
  /** The events Code.gs created. */
  created(calendarId: string): FakeEvent[];
  /** The next `times` waits for the script lock time out. */
  contendLock(times?: number): void;
  failService(fault: ServiceFault): void;
  fail(fault: FakeFault): void;
  /** Back to the state after start: default calendars, no events, mails, faults, logs or requests, the default settings. */
  reset(): void;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;
type ErrorKind = "Error" | "TypeError" | "RangeError";

interface Realm {
  /** An error made inside the script's own realm, so that `instanceof Error` in Code.gs behaves as it does in Apps Script. */
  error(kind: ErrorKind, message: string, props?: Json): Error;
  /** A copy of a JSON value made inside the script's realm. */
  json(value: unknown): unknown;
}

interface CalendarState {
  id: string;
  name: string;
  timeZone: string;
  events: Map<string, FakeEvent>;
}

interface TextOutput {
  content: string;
  mime: string;
}

type WebResult = { kind: "output"; content: string; mime: string } | { kind: "page"; status: number; html: string };

const DEFAULT_CONFIG: ScriptConfig = { secret: FAKE_SECRET, calendarIds: ["primary", SHOP_CALENDAR] };
const SCRIPT_FILE = "google-apps-script/Code.gs";
const SCRIPT_TIMEOUT_MS = 5000;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const EMAIL = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;
const EXEC_ROUTE = /^\/(?:macros\/s|a\/macros\/[^/]+\/s|a\/[^/]+\/macros\/s)\/([^/]+)\/exec$/;
const HOP_ROUTE = /^\/macros\/hop\/(\d+)$/;
// Every property of Google's Event resource: a typo is refused like Google does ("Unknown name"), a real property is not.
const EVENT_FIELDS = new Set([
  ...["kind", "etag", "id", "status", "htmlLink", "created", "updated", "summary", "description", "location", "colorId", "creator", "organizer", "start", "end"],
  ...["endTimeUnspecified", "recurrence", "recurringEventId", "originalStartTime", "transparency", "visibility", "iCalUID", "sequence", "attendees", "attendeesOmitted"],
  ...["extendedProperties", "hangoutLink", "conferenceData", "gadget", "anyoneCanAddSelf", "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests"],
  ...["privateCopy", "locked", "reminders", "source", "attachments", "eventType", "birthdayProperties", "focusTimeProperties", "outOfOfficeProperties", "workingLocationProperties"],
]);
const ATTENDEE_FIELDS = new Set(["email", "displayName", "optional", "resource", "responseStatus", "comment", "additionalGuests", "id", "organizer", "self"]);
const INSERT_ARGS = new Set(["conferenceDataVersion", "maxAttendees", "sendNotifications", "sendUpdates", "supportsAttachments"]);
const GET_ARGS = new Set(["alwaysIncludeEmail", "maxAttendees", "timeZone"]);
const LIST_ARGS = new Set(["alwaysIncludeEmail", "eventTypes", "iCalUID", "maxAttendees", "maxResults", "orderBy", "pageToken", "privateExtendedProperty", "q", "sharedExtendedProperty", "showDeleted", "showHiddenInvitations", "singleEvents", "syncToken", "timeMax", "timeMin", "timeZone", "updatedMin"]);
const FREEBUSY_FIELDS = new Set(["timeMin", "timeMax", "timeZone", "groupExpansionMax", "calendarExpansionMax", "items"]);
const MAIL_FIELDS = new Set(["to", "subject", "body", "htmlBody", "replyTo", "name", "attachments"]);
// Apps Script's own limits for one e-mail's attachments (https://developers.google.com/apps-script/guides/services/quotas).
const MAX_ATTACHMENTS = 250;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MIME_NAMES = ["JSON", "TEXT", "CSV", "ICAL", "JAVASCRIPT", "ATOM", "RSS", "VCARD", "XML"];

// What the V8 runtime of Apps Script lacks, although this Node has it: the language stops at ES2019, and the Date is the fake clock.
const BOOTSTRAP = `(function (nowFn) {
  'use strict';
  const NativeDate = Date;
  class FakeDate extends NativeDate {
    constructor(...args) {
      if (args.length === 0) super(nowFn());
      else super(...args);
    }
    static now() {
      return nowFn();
    }
  }
  const kinds = { Error: Error, TypeError: TypeError, RangeError: RangeError };
  const parse = JSON.parse;
  const drop = (owner, names) => {
    for (const name of names) delete owner[name];
  };
  drop(Object, ['hasOwn', 'groupBy']);
  drop(Map, ['groupBy']);
  drop(Array, ['fromAsync']);
  drop(Array.prototype, ['at', 'findLast', 'findLastIndex', 'toReversed', 'toSorted', 'toSpliced', 'with']);
  drop(String.prototype, ['at', 'replaceAll', 'matchAll', 'isWellFormed', 'toWellFormed']);
  drop(Promise, ['allSettled', 'any', 'withResolvers']);
  drop(Set.prototype, ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom']);
  globalThis.Date = FakeDate;
  drop(globalThis, ['console', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'AggregateError', 'WeakRef', 'FinalizationRegistry', 'Iterator']);
  delete globalThis.globalThis;
  return {
    error: (kind, message, props) => {
      const error = new kinds[kind](message);
      for (const key of Object.keys(props)) error[key] = props[key];
      return error;
    },
    parse: (text) => parse(text),
  };
})`;

type RealmTools = { error: (kind: ErrorKind, message: string, props: Json) => Error; parse: (text: string) => unknown };

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringMap = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every((v) => typeof v === "string");
const timeOf = (value: unknown): number => (typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : NaN);
const iso = (ms: number): string => new Date(ms).toISOString();
const rfc3339 = (ms: number): string => iso(ms).replace(".000Z", "Z");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const page = (title: string, text: string): string => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body><div>${text}</div></body></html>`;
const nextDay = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// Code.gs with its settings replaced.
function withConfig(source: string, config: ScriptConfig): string {
  let out = source;
  const set = (name: string, value: unknown): void => {
    const line = new RegExp(`^const ${name} = .*;$`, "m");
    if (!line.test(out)) throw new Error(`the script must keep a one-line "const ${name} = ...;" setting`);
    out = out.replace(line, () => `const ${name} = ${JSON.stringify(value)};`);
  };
  if (typeof config.secret === "string") set("SECRET", config.secret);
  if (config.calendarIds) set("CALENDAR_IDS", config.calendarIds);
  if (config.extraRecipients) set("EXTRA_RECIPIENTS", config.extraRecipients);
  if (config.maxInvitesPerDay !== undefined) set("MAX_INVITES_PER_DAY", config.maxInvitesPerDay);
  if (config.maxEventsPerDay !== undefined) set("MAX_EVENTS_PER_DAY", config.maxEventsPerDay);
  if (config.version !== undefined) set("VERSION", config.version);
  return out;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(chunk);
  }
  // Without a charset Google reads the body as ISO-8859-1 text, so a client that forgets it turns Chinese into mojibake.
  const charset = /charset=([^;\s]+)/i.exec(String(req.headers["content-type"] ?? ""))?.[1]?.toLowerCase();
  return Buffer.concat(chunks).toString(charset === "utf-8" || charset === "utf8" ? "utf8" : "latin1");
}

function readWhen(value: unknown, name: string): { ms: number; timeZone?: string } | string {
  if (!isRecord(value)) return `Missing ${name} time.`;
  const ms = timeOf(value.dateTime);
  if (Number.isNaN(ms)) return `Invalid value for: ${name}.dateTime (an RFC 3339 date-time with an offset is expected).`;
  if (value.timeZone !== undefined && !validZone(value.timeZone)) return `Invalid value for: ${name}.timeZone (an IANA time zone name is expected).`;
  return { ms, ...(typeof value.timeZone === "string" ? { timeZone: value.timeZone } : {}) };
}

type ParsedEvent = Omit<FakeEvent, "calendarId" | "htmlLink" | "viaScript" | "createdAt" | "sendUpdates" | "status">;

// Google's checks of an event resource; the answer is the event, or Google's complaint.
function readEvent(data: Json): ParsedEvent | string {
  for (const key of Object.keys(data)) if (!EVENT_FIELDS.has(key)) return `Invalid JSON payload received. Unknown name "${key}": Cannot find field.`;
  if (typeof data.id !== "string" || !/^[a-v0-9]{5,1024}$/.test(data.id)) return "Invalid resource id value (5 to 1024 characters from a-v and 0-9).";
  if (typeof data.summary !== "string") return "Invalid value for: summary (text expected).";
  if (data.description !== undefined && typeof data.description !== "string") return "Invalid value for: description (text expected).";
  if (data.location !== undefined && typeof data.location !== "string") return "Invalid value for: location (text expected).";
  const start = readWhen(data.start, "start");
  if (typeof start === "string") return start;
  const end = readWhen(data.end, "end");
  if (typeof end === "string") return end;
  if (end.ms <= start.ms) return "The specified time range is empty.";
  if (data.transparency !== undefined && data.transparency !== "opaque" && data.transparency !== "transparent") return "Invalid value for: transparency.";
  for (const flag of ["guestsCanModify", "guestsCanInviteOthers", "guestsCanSeeOtherGuests"] as const) {
    if (data[flag] !== undefined && typeof data[flag] !== "boolean") return `Invalid value for: ${flag} (true or false expected).`;
  }

  const attendees: ParsedEvent["attendees"] = [];
  if (data.attendees !== undefined) {
    if (!Array.isArray(data.attendees) || data.attendees.length > 200) return "Invalid value for: attendees (a list of at most 200 attendees).";
    for (const item of data.attendees as unknown[]) {
      if (!isRecord(item)) return "Invalid value for: attendees (objects expected).";
      for (const key of Object.keys(item)) if (!ATTENDEE_FIELDS.has(key)) return `Invalid JSON payload received. Unknown name "${key}" at 'attendees': Cannot find field.`;
      if (typeof item.email !== "string" || !EMAIL.test(item.email)) return "Invalid attendee email.";
      if (item.displayName !== undefined && typeof item.displayName !== "string") return "Invalid value for: attendees.displayName (text expected).";
      attendees.push({ email: item.email, ...(typeof item.displayName === "string" ? { displayName: item.displayName } : {}), responseStatus: "needsAction" });
    }
  }
  let extendedProperties: ParsedEvent["extendedProperties"];
  if (data.extendedProperties !== undefined) {
    const props = data.extendedProperties;
    if (!isRecord(props) || (props.private !== undefined && !isStringMap(props.private)) || (props.shared !== undefined && !isStringMap(props.shared))) {
      return "Invalid value for: extendedProperties (private and shared are maps of text).";
    }
    extendedProperties = props as ParsedEvent["extendedProperties"];
  }
  let reminders: ParsedEvent["reminders"];
  if (data.reminders !== undefined) {
    const value = data.reminders;
    if (!isRecord(value) || (value.useDefault !== undefined && typeof value.useDefault !== "boolean")) return "Invalid value for: reminders.";
    reminders = value as ParsedEvent["reminders"];
  }
  return {
    id: data.id,
    summary: data.summary,
    description: typeof data.description === "string" ? data.description : "",
    ...(typeof data.location === "string" ? { location: data.location } : {}),
    start: start.ms,
    end: end.ms,
    timeZone: start.timeZone ?? "UTC",
    transparency: data.transparency === "transparent" ? "transparent" : "opaque",
    attendees,
    ...(extendedProperties ? { extendedProperties } : {}),
    ...(typeof data.guestsCanModify === "boolean" ? { guestsCanModify: data.guestsCanModify } : {}),
    ...(typeof data.guestsCanInviteOthers === "boolean" ? { guestsCanInviteOthers: data.guestsCanInviteOthers } : {}),
    ...(typeof data.guestsCanSeeOtherGuests === "boolean" ? { guestsCanSeeOtherGuests: data.guestsCanSeeOtherGuests } : {}),
    ...(reminders ? { reminders } : {}),
  };
}

export async function startFakeAppsScript(options: FakeAppsScriptOptions = {}): Promise<FakeAppsScript> {
  const shipped = options.source ?? readFileSync(SCRIPT_FILE, "utf8");
  const calendars = new Map<string, CalendarState>();
  const outputs = new WeakMap<object, TextOutput>();
  const tokens = new Map<string, { result: WebResult; action: string; used: boolean; broken: boolean }>();
  const faults: Array<FakeFault & { left: number }> = [];
  const serviceFaults: Array<ServiceFault & { left: number }> = [];
  const hung = new Set<ServerResponse>();
  const lockState = { contended: 0 };
  let script: Script;

  const calendar = (id: string, create = false): CalendarState | undefined => {
    const key = id === FAKE_OWNER ? "primary" : id;
    let state = calendars.get(key);
    if (!state && create) calendars.set(key, (state = { id: key, name: key === "primary" ? FAKE_OWNER : "Shop bookings", timeZone: CALENDAR_ZONE, events: new Map() }));
    return state;
  };
  const required = (id: string): CalendarState => calendar(id) ?? (() => { throw new Error(`the fake has no calendar ${id}: add it with addCalendar first`); })();

  const take = <T extends { left: number }>(list: T[], accept: (item: T) => boolean): T | undefined => {
    const index = list.findIndex((item) => item.left > 0 && accept(item));
    if (index < 0) return undefined;
    const item = list[index];
    item.left -= 1;
    if (item.left === 0) list.splice(index, 1);
    return item;
  };

  const eventLink = (calendarId: string, id: string): string => `https://www.google.com/calendar/event?eid=${Buffer.from(`${id} ${calendarId}`).toString("base64").replace(/=+$/, "")}`;

  const addSeed = (calendarId: string, seed: SeedEvent): FakeEvent => {
    const state = required(calendarId);
    const id = seed.id ?? `seed${randomBytes(6).toString("hex")}`;
    let start = seed.start ?? 0;
    let end = seed.end ?? 0;
    if (seed.days) {
      const last = seed.days.end ?? nextDay(seed.days.start);
      start = zonedInstant(state.timeZone, seed.days.start, 0) ?? 0;
      end = zonedInstant(state.timeZone, last, 0) ?? 0;
    }
    if (!(end > start)) throw new Error("a seeded event must end after it starts");
    const event: FakeEvent = {
      id,
      calendarId: state.id,
      status: seed.status ?? "confirmed",
      summary: seed.summary ?? "Busy",
      description: "",
      start,
      end,
      ...(seed.days ? { days: { start: seed.days.start, end: seed.days.end ?? nextDay(seed.days.start) } } : {}),
      timeZone: state.timeZone,
      transparency: seed.transparency ?? "opaque",
      attendees: seed.declined ? [{ email: FAKE_OWNER, responseStatus: "declined", self: true }] : [],
      htmlLink: eventLink(state.id, id),
      viaScript: false,
      createdAt: fake.clock.now,
    };
    state.events.set(id, event);
    return structuredClone(event);
  };

  const resourceOf = (event: FakeEvent): Json => ({
    kind: "calendar#event",
    etag: `"${event.createdAt}"`,
    id: event.id,
    status: event.status,
    htmlLink: event.htmlLink,
    created: rfc3339(event.createdAt),
    updated: rfc3339(event.createdAt),
    summary: event.summary,
    ...(event.description ? { description: event.description } : {}),
    ...(event.location ? { location: event.location } : {}),
    creator: { email: FAKE_OWNER, self: true },
    organizer: { email: event.calendarId === "primary" ? FAKE_OWNER : event.calendarId, self: true },
    start: event.days ? { date: event.days.start } : { dateTime: iso(event.start), timeZone: event.timeZone },
    end: event.days ? { date: event.days.end } : { dateTime: iso(event.end), timeZone: event.timeZone },
    transparency: event.transparency,
    iCalUID: `${event.id}@google.com`,
    sequence: 0,
    ...(event.attendees.length > 0 ? { attendees: event.attendees } : {}),
    ...(event.guestsCanModify !== undefined ? { guestsCanModify: event.guestsCanModify } : {}),
    ...(event.guestsCanInviteOthers !== undefined ? { guestsCanInviteOthers: event.guestsCanInviteOthers } : {}),
    ...(event.guestsCanSeeOtherGuests !== undefined ? { guestsCanSeeOtherGuests: event.guestsCanSeeOtherGuests } : {}),
    reminders: event.reminders ?? { useDefault: true },
    ...(event.extendedProperties ? { extendedProperties: event.extendedProperties } : {}),
    eventType: "default",
  });

  // Google's free/busy: events that show as free, cancelled ones and invitations the owner declined do not count; an all-day
  // event blocks its whole days in the calendar's time zone (its start and end already are those midnights).
  const busyBlocks = (state: CalendarState, min: number, max: number): Array<{ start: number; end: number }> =>
    [...state.events.values()]
      .filter((event) => event.status !== "cancelled" && event.transparency !== "transparent" && !event.attendees.some((a) => a.self && a.responseStatus === "declined"))
      .filter((event) => event.start < max && event.end > min)
      .map((event) => ({ start: event.start, end: event.end }))
      .sort((a, b) => a.start - b.start || a.end - b.end);

  // ---------- the Apps Script services ----------

  const logs: string[] = [];
  const mails: FakeMail[] = [];
  const calls: string[] = [];
  const properties = new Map<string, string>();
  const violations: string[] = [];
  const lock: FakeAppsScript["lock"] = { acquired: 0, released: 0, held: false, waits: [] };

  const services = (realm: Realm): Json => {
    const reject = (method: string, args: unknown[]): never => {
      const types = args.map((a) => (a === null ? "null" : Array.isArray(a) ? "array" : typeof a)).join(",");
      throw realm.error("Error", `The parameters (${types}) don't match the method signature for ${method}.`);
    };
    const arity = (method: string, args: unknown[], min: number, max: number): void => {
      if (args.length < min || args.length > max) reject(method, args);
    };
    const text = (method: string, args: unknown[], index: number): string => {
      const value = args[index];
      if (typeof value !== "string") return reject(method, args);
      return value;
    };
    // A value the script passes in, copied into this realm's world. Apps Script serialises it, so what cannot be JSON is refused.
    const plain = (method: string, args: unknown[], value: unknown, path: string): unknown => {
      if (value === null || typeof value === "string" || typeof value === "boolean") return value;
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (Array.isArray(value)) return value.map((item, i) => plain(method, args, item, `${path}[${i}]`));
      if (typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]") {
        const out: Json = {};
        for (const [key, item] of Object.entries(value as object)) out[key] = plain(method, args, item, `${path}.${key}`);
        return out;
      }
      throw realm.error("Error", `Invalid argument for ${method}: ${path} (${typeof value}) is not a JSON value.`);
    };
    const options = (method: string, args: unknown[], index: number, allowed: Set<string>): Json => {
      if (args[index] === undefined) return {};
      const value = plain(method, args, args[index], "optionalArgs");
      if (!isRecord(value)) return reject(method, args);
      for (const key of Object.keys(value)) if (!allowed.has(key)) throw realm.error("Error", `Invalid argument for ${method}: "${key}" is not a parameter of this method.`);
      return value;
    };
    const googleError = (method: string, status: number, message: string, reason: string): never => {
      const details = { message, code: status, errors: [{ message, domain: "global", reason }] };
      throw realm.error("Error", `API call to ${method} failed with error: ${message}`, { name: "GoogleJsonResponseException", details });
    };
    const reasonFor = (status: number): string => ({ 400: "badRequest", 401: "authError", 403: "forbidden", 404: "notFound", 409: "duplicate", 429: "rateLimitExceeded" })[status] ?? (status >= 500 ? "backendError" : "invalid");
    // The fault planned for this call: thrown, or (when it carries an answer) returned instead of the real one.
    const fail = (rule: ServiceFault, method: string, google: boolean): never => {
      if (rule.plain !== undefined || !google) throw realm.error("Error", rule.plain ?? rule.message ?? "Exception: the fake failed on purpose");
      const status = rule.status ?? 500;
      return googleError(method, status, rule.message ?? (status >= 500 ? "Backend Error" : `Injected failure (HTTP ${status})`), rule.reason ?? reasonFor(status));
    };
    const planned = (on: ServiceName, method: string, google: boolean): { answer: unknown } | undefined => {
      const rule = take(serviceFaults, (item) => item.on === on && !item.afterStoring);
      if (!rule) return undefined;
      if (rule.answer !== undefined) return { answer: realm.json(rule.answer) };
      return fail(rule, method, google);
    };
    const needLock = (what: string): void => {
      if (!lock.held) violations.push(`${what} without holding the script lock`);
    };
    const record = (name: string): void => {
      calls.push(name);
    };
    // The files Utilities.newBlob made: MailApp only accepts those, as Apps Script only accepts a Blob.
    const blobs = new WeakMap<object, FakeAttachment>();

    const events = {
      insert: (...args: unknown[]): unknown => {
        record("Calendar.Events.insert");
        arity("Calendar.Events.insert", args, 2, 3);
        const resource = plain("Calendar.Events.insert", args, args[0], "resource");
        if (!isRecord(resource)) return reject("Calendar.Events.insert", args);
        const calendarId = text("Calendar.Events.insert", args, 1);
        const extra = options("Calendar.Events.insert", args, 2, INSERT_ARGS);
        needLock("Calendar.Events.insert");
        const answer = planned("Calendar.Events.insert", "calendar.events.insert", true);
        if (answer) return answer.answer;
        const state = calendar(calendarId);
        if (!state) return googleError("calendar.events.insert", 404, "Not Found", "notFound");
        if (extra.sendUpdates !== undefined && !["all", "externalOnly", "none"].includes(String(extra.sendUpdates))) {
          return googleError("calendar.events.insert", 400, "Invalid value for: sendUpdates (all, externalOnly or none).", "invalid");
        }
        const parsed = readEvent(resource);
        if (typeof parsed === "string") return googleError("calendar.events.insert", 400, parsed, "invalid");
        if (state.events.has(parsed.id)) return googleError("calendar.events.insert", 409, "The requested identifier already exists.", "duplicate");
        const guests = parsed.attendees;
        const event: FakeEvent = {
          ...parsed,
          calendarId: state.id,
          status: "confirmed",
          // With guests, Google adds the organizer to the list.
          attendees: guests.length > 0 ? [{ email: state.id === "primary" ? FAKE_OWNER : state.id, responseStatus: "accepted", organizer: true, self: true }, ...guests] : [],
          htmlLink: eventLink(state.id, parsed.id),
          ...(typeof extra.sendUpdates === "string" ? { sendUpdates: extra.sendUpdates } : {}),
          sent: resource,
          viaScript: true,
          createdAt: fake.clock.now,
        };
        state.events.set(event.id, event);
        const late = take(serviceFaults, (item) => item.on === "Calendar.Events.insert" && item.afterStoring === true);
        if (late) return fail(late, "calendar.events.insert", true);
        return realm.json(resourceOf(event));
      },
      get: (...args: unknown[]): unknown => {
        record("Calendar.Events.get");
        arity("Calendar.Events.get", args, 2, 4);
        const calendarId = text("Calendar.Events.get", args, 0);
        const eventId = text("Calendar.Events.get", args, 1);
        options("Calendar.Events.get", args, 2, GET_ARGS);
        const answer = planned("Calendar.Events.get", "calendar.events.get", true);
        if (answer) return answer.answer;
        const event = calendar(calendarId)?.events.get(eventId);
        if (!event) return googleError("calendar.events.get", 404, "Not Found", "notFound");
        return realm.json(resourceOf(event));
      },
      list: (...args: unknown[]): unknown => {
        record("Calendar.Events.list");
        arity("Calendar.Events.list", args, 1, 2);
        const calendarId = text("Calendar.Events.list", args, 0);
        const extra = options("Calendar.Events.list", args, 1, LIST_ARGS);
        const answer = planned("Calendar.Events.list", "calendar.events.list", true);
        if (answer) return answer.answer;
        const state = calendar(calendarId);
        if (!state) return googleError("calendar.events.list", 404, "Not Found", "notFound");
        if (extra.maxResults !== undefined && !(Number.isInteger(extra.maxResults) && (extra.maxResults as number) >= 1 && (extra.maxResults as number) <= 2500)) {
          return googleError("calendar.events.list", 400, "Invalid value for: maxResults (a whole number from 1 to 2500).", "invalid");
        }
        const after = extra.timeMin === undefined ? -Infinity : timeOf(extra.timeMin);
        if (Number.isNaN(after)) return googleError("calendar.events.list", 400, "Invalid value for: timeMin (RFC 3339 with a time zone offset).", "invalid");
        const items = [...state.events.values()]
          .filter((event) => event.status !== "cancelled" && event.end > after)
          .sort((a, b) => a.start - b.start)
          .slice(0, typeof extra.maxResults === "number" ? extra.maxResults : 250)
          .map(resourceOf);
        return realm.json({ kind: "calendar#events", etag: '"0"', summary: state.name, updated: rfc3339(fake.clock.now), timeZone: state.timeZone, accessRole: "owner", defaultReminders: [], items });
      },
    };
    const freebusy = {
      query: (...args: unknown[]): unknown => {
        record("Calendar.Freebusy.query");
        arity("Calendar.Freebusy.query", args, 1, 1);
        const resource = plain("Calendar.Freebusy.query", args, args[0], "resource");
        if (!isRecord(resource)) return reject("Calendar.Freebusy.query", args);
        const answer = planned("Calendar.Freebusy.query", "calendar.freebusy.query", true);
        if (answer) return answer.answer;
        for (const key of Object.keys(resource)) if (!FREEBUSY_FIELDS.has(key)) return googleError("calendar.freebusy.query", 400, `Invalid JSON payload received. Unknown name "${key}": Cannot find field.`, "invalid");
        const min = timeOf(resource.timeMin);
        const max = timeOf(resource.timeMax);
        if (Number.isNaN(min) || Number.isNaN(max)) return googleError("calendar.freebusy.query", 400, "Invalid value for: timeMin and timeMax must be RFC 3339 date-times with an offset.", "invalid");
        if (max <= min) return googleError("calendar.freebusy.query", 400, "The specified time range is empty.", "timeRangeEmpty");
        const items = resource.items;
        if (!Array.isArray(items) || items.length === 0 || items.length > 50 || !items.every((item) => isRecord(item) && typeof item.id === "string" && item.id !== "")) {
          return googleError("calendar.freebusy.query", 400, "Invalid value for: items (1 to 50 objects with an id).", "invalid");
        }
        const answerCalendars: Json = {};
        for (const { id } of items as Array<{ id: string }>) {
          const state = calendar(id);
          // Asked for "primary", Google answers under the calendar's own address.
          const key = id === "primary" ? FAKE_OWNER : id;
          answerCalendars[key] = state
            ? { busy: busyBlocks(state, min, max).map((block) => ({ start: rfc3339(block.start), end: rfc3339(block.end) })) }
            : { errors: [{ domain: "global", reason: "notFound" }], busy: [] };
        }
        return realm.json({ kind: "calendar#freeBusy", timeMin: resource.timeMin, timeMax: resource.timeMax, calendars: answerCalendars });
      },
    };

    const mailService = {
      sendEmail: (...args: unknown[]): void => {
        record("MailApp.sendEmail");
        arity("MailApp.sendEmail", args, 1, 1);
        // Files are not JSON, so they are looked at on their own; the rest of the message is a plain object as before.
        let given: unknown = args[0];
        const files: FakeAttachment[] = [];
        if (isRecord(given) && "attachments" in given) {
          const { attachments, ...others } = given;
          if (!Array.isArray(attachments)) throw realm.error("Error", "Invalid argument: attachments");
          if (attachments.length > MAX_ATTACHMENTS) throw realm.error("Error", "Limit exceeded: Email Attachments Per Message.");
          for (const item of attachments as unknown[]) {
            const file = typeof item === "object" && item !== null ? blobs.get(item) : undefined;
            if (!file) throw realm.error("Error", "Invalid argument: attachments");
            files.push(file);
          }
          if (files.reduce((total, file) => total + Buffer.byteLength(file.content), 0) > MAX_ATTACHMENT_BYTES) throw realm.error("Error", "Limit exceeded: Email Total Attachments Size.");
          given = others;
        }
        const message = plain("MailApp.sendEmail", args, given, "message");
        if (!isRecord(message)) return reject("MailApp.sendEmail", args);
        planned("MailApp.sendEmail", "MailApp.sendEmail", false);
        for (const [key, value] of Object.entries(message)) {
          if (!MAIL_FIELDS.has(key)) throw realm.error("Error", `Invalid argument for MailApp.sendEmail: "${key}" is not supported by this fake.`);
          if (typeof value !== "string") throw realm.error("Error", `Invalid argument: ${key}`);
        }
        const { to, subject, body, htmlBody, replyTo, name } = message as Record<string, string | undefined>;
        if (!to) throw realm.error("Error", "Invalid argument: to");
        const recipients = to.split(",").map((address) => address.trim());
        for (const address of recipients) if (!EMAIL.test(address)) throw realm.error("Error", `Invalid email: ${address}`);
        if (!subject) throw realm.error("Error", "Invalid argument: subject");
        if (!body) throw realm.error("Error", "Invalid argument: body");
        if (replyTo !== undefined && !EMAIL.test(replyTo)) throw realm.error("Error", `Invalid email: ${replyTo}`);
        if (recipients.length > 50) throw realm.error("Error", "Limit exceeded: Email Recipients Per Message.");
        if (body.length + (htmlBody?.length ?? 0) > 200_000) throw realm.error("Error", "Limit exceeded: Email Body Size.");
        if (recipients.length > fake.mailQuota) throw realm.error("Error", "Service invoked too many times for one day: email.");
        fake.mailQuota -= recipients.length;
        mails.push({ to: recipients, subject, body, ...(htmlBody !== undefined ? { htmlBody } : {}), ...(replyTo !== undefined ? { replyTo } : {}), ...(name !== undefined ? { name } : {}), ...(files.length > 0 ? { attachments: files } : {}) });
      },
      getRemainingDailyQuota: (...args: unknown[]): unknown => {
        record("MailApp.getRemainingDailyQuota");
        arity("MailApp.getRemainingDailyQuota", args, 0, 0);
        const answer = planned("MailApp.getRemainingDailyQuota", "MailApp.getRemainingDailyQuota", false);
        return answer ? answer.answer : fake.mailQuota;
      },
    };

    const user = { getEmail: (): string => FAKE_OWNER };
    const session = {
      getEffectiveUser: (...args: unknown[]): unknown => {
        record("Session.getEffectiveUser");
        arity("Session.getEffectiveUser", args, 0, 0);
        planned("Session.getEffectiveUser", "Session.getEffectiveUser", false);
        return strict("User", user, realm);
      },
    };

    const mimeTypes: Record<string, object> = {};
    for (const name of MIME_NAMES) mimeTypes[name] = Object.freeze({ name });
    const content = {
      MimeType: strict("ContentService.MimeType", mimeTypes, realm),
      createTextOutput: (...args: unknown[]): unknown => {
        arity("ContentService.createTextOutput", args, 0, 1);
        if (args.length === 1 && typeof args[0] !== "string") return reject("ContentService.createTextOutput", args);
        const output: TextOutput = { content: typeof args[0] === "string" ? args[0] : "", mime: "TEXT" };
        const facade: Json = strict(
          "TextOutput",
          {
            setMimeType: (...a: unknown[]): unknown => {
              const name = Object.entries(mimeTypes).find(([, member]) => member === a[0])?.[0];
              if (a.length !== 1 || !name) return reject("TextOutput.setMimeType", a);
              output.mime = name;
              return facade;
            },
            getContent: (): string => output.content,
            getMimeType: (): unknown => mimeTypes[output.mime],
            append: (...a: unknown[]): unknown => {
              output.content += text("TextOutput.append", a, 0);
              return facade;
            },
            clear: (): unknown => {
              output.content = "";
              return facade;
            },
          },
          realm,
        );
        outputs.set(facade, output);
        return facade;
      },
    };

    const scriptLock = strict(
      "Lock",
      {
        waitLock: (...args: unknown[]): void => {
          record("LockService.waitLock");
          arity("Lock.waitLock", args, 1, 1);
          if (typeof args[0] !== "number" || !Number.isInteger(args[0]) || args[0] < 0) reject("Lock.waitLock", args);
          lock.waits.push(args[0] as number);
          planned("LockService.waitLock", "Lock.waitLock", false);
          if (lockState.contended > 0) {
            lockState.contended -= 1;
            throw realm.error("Error", "Lock timeout: another process was holding the lock for too long.");
          }
          lock.held = true;
          lock.acquired += 1;
        },
        hasLock: (): boolean => lock.held,
        releaseLock: (): void => {
          if (lock.held) lock.released += 1;
          lock.held = false;
        },
      },
      realm,
    );
    const lockService = { getScriptLock: (): unknown => scriptLock };

    const store = {
      getProperty: (...args: unknown[]): string | null => {
        record("PropertiesService.getProperty");
        arity("Properties.getProperty", args, 1, 1);
        const key = text("Properties.getProperty", args, 0);
        needLock("the script properties (read)");
        planned("PropertiesService.getProperty", "Properties.getProperty", false);
        return properties.get(key) ?? null;
      },
      setProperty: (...args: unknown[]): unknown => {
        record("PropertiesService.setProperty");
        arity("Properties.setProperty", args, 2, 2);
        const key = text("Properties.setProperty", args, 0);
        const value = text("Properties.setProperty", args, 1);
        needLock("the script properties (write)");
        planned("PropertiesService.setProperty", "Properties.setProperty", false);
        if (value.length > 9216) throw realm.error("Error", "Limit exceeded: Property Value Size.");
        properties.set(key, value);
        return scriptProperties;
      },
    };
    const scriptProperties: unknown = strict("Properties", store, realm);
    const propertiesService = { getScriptProperties: (): unknown => scriptProperties };

    const logger = {
      log: (...args: unknown[]): void => {
        if (args.length === 0 || typeof args[0] !== "string") reject("Logger.log", args);
        logs.push(String(args[0]));
      },
    };

    const utilities = {
      sleep: (...args: unknown[]): void => {
        record("Utilities.sleep");
        arity("Utilities.sleep", args, 1, 1);
        if (typeof args[0] !== "number") reject("Utilities.sleep", args);
      },
      getUuid: (): string => randomUUID(),
      // A file for MailApp. Apps Script also takes bytes; Code.gs only has text to attach.
      newBlob: (...args: unknown[]): unknown => {
        record("Utilities.newBlob");
        arity("Utilities.newBlob", args, 1, 3);
        const content = text("Utilities.newBlob", args, 0);
        const contentType = args.length > 1 ? text("Utilities.newBlob", args, 1) : "application/octet-stream";
        const name = args.length > 2 ? text("Utilities.newBlob", args, 2) : "";
        const blob = strict("Blob", { getName: (): string => name, getContentType: (): string => contentType, getDataAsString: (): string => content }, realm);
        blobs.set(blob, { name, contentType, content });
        return blob;
      },
    };

    return {
      Calendar: strict("Calendar", { Events: strict("Calendar.Events", events, realm), Freebusy: strict("Calendar.Freebusy", freebusy, realm) }, realm),
      MailApp: strict("MailApp", mailService, realm),
      Session: strict("Session", session, realm),
      ContentService: strict("ContentService", content, realm),
      Utilities: strict("Utilities", utilities, realm),
      LockService: strict("LockService", lockService, realm),
      PropertiesService: strict("PropertiesService", propertiesService, realm),
      Logger: strict("Logger", logger, realm),
    };
  };

  // Anything that is not part of the service is an error, as in Apps Script where the method does not exist.
  function strict<T extends object>(name: string, target: T, realm: Realm): T {
    const readOnly = (what: string, prop: string | symbol): never => {
      throw realm.error("TypeError", `${name}.${String(prop)} cannot be ${what}`);
    };
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === "symbol") return Reflect.get(t, prop, receiver);
        if (!Object.prototype.hasOwnProperty.call(t, prop)) throw realm.error("TypeError", `${name}.${prop} is not available: this fake only has what Code.gs may use`);
        return Reflect.get(t, prop, receiver);
      },
      set: (_t, prop) => readOnly("changed", prop),
      defineProperty: (_t, prop) => readOnly("changed", prop),
      deleteProperty: (_t, prop) => readOnly("deleted", prop),
    });
  }

  // ---------- running the script ----------

  const compile = (config: ScriptConfig): void => {
    script = new Script(options.source === undefined ? withConfig(shipped, config) : shipped, { filename: "Code.gs" });
    fake.secret = typeof config.secret === "string" ? config.secret : SECRET_PLACEHOLDER;
  };

  // A fresh run of the script: as in Apps Script, nothing but the property store survives from one execution to the next.
  const execute = <T>(work: (run: (code: string) => unknown, realm: Realm, sandbox: Json) => T): T => {
    const sandbox: Json = {};
    const context: Context = createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const boot = runInContext(BOOTSTRAP, context) as (now: () => number) => RealmTools;
    const tools = boot(() => fake.clock.now);
    const realm: Realm = {
      error: (kind, message, props = {}) => tools.error(kind, message, tools.parse(JSON.stringify(props)) as Json),
      json: (value) => (value === undefined ? undefined : tools.parse(JSON.stringify(value))),
    };
    Object.assign(sandbox, services(realm));
    try {
      script.runInContext(context, { timeout: SCRIPT_TIMEOUT_MS });
      return work((code) => runInContext(code, context, { timeout: SCRIPT_TIMEOUT_MS }), realm, sandbox);
    } finally {
      if (lock.held) {
        violations.push("the script ended while it still held the script lock");
        lock.held = false;
      }
    }
  };

  const errorPage = (error: unknown): WebResult => ({ kind: "page", status: 200, html: page("Error", `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)} (line 1, file "Code")`) });

  const runWebApp = (entry: "doGet" | "doPost", event: Json): WebResult => {
    try {
      return execute((run, realm, sandbox) => {
        if (run(`typeof ${entry}`) !== "function") return { kind: "page", status: 200, html: page("Error", `Script function not found: ${entry}`) } as WebResult;
        sandbox.__event = realm.json(event);
        let value: unknown;
        try {
          value = run(`${entry}(__event)`);
        } finally {
          delete sandbox.__event;
        }
        const output = typeof value === "object" && value !== null ? outputs.get(value) : undefined;
        if (output) return { kind: "output", content: output.content, mime: output.mime } as WebResult;
        const problem = value === undefined ? "The script completed but did not return anything." : "The script completed but the returned value is not valid for a web app.";
        return { kind: "page", status: 200, html: page("Error", problem) } as WebResult;
      });
    } catch (error) {
      return errorPage(error);
    }
  };

  // ---------- the web app over HTTP ----------

  const requests: FakeRequest[] = [];
  const foreignRequests: FakeAppsScript["foreign"]["requests"] = [];

  const actionOf = (body: string): string => {
    try {
      const data: unknown = JSON.parse(body);
      return isRecord(data) && typeof data.action === "string" ? data.action : "";
    } catch {
      return "";
    }
  };

  const secretLeaks = (req: IncomingMessage, body: string): { inUrl: boolean; inBody: boolean } => {
    const everywhere = (text: string): boolean => text.includes(FAKE_SECRET) || text.includes(encodeURIComponent(FAKE_SECRET));
    const headers = Object.entries(req.headers).map(([key, value]) => `${key}: ${String(value)}`).join("\n");
    return { inUrl: everywhere(`${req.url ?? ""}\n${headers}`), inBody: everywhere(body) };
  };

  const randomKey = (): string => randomBytes(24).toString("base64url");
  const echoLocation = (token: string): string => `/macros/echo?user_content_key=${token}&lib=${randomKey()}`;
  const hopLocation = (remaining: number, token: string): string => `/macros/hop/${remaining}?user_content_key=${token}&lib=${randomKey()}`;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const body = await readBody(req);
    const entry: FakeRequest = { method, path: url.pathname, query: url.search, host: req.headers.host ?? "", headers: { ...req.headers }, body, status: 0 };
    requests.push(entry);
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;

    const send = (status: number, headers: Record<string, string>, text: string): void => {
      entry.status = status;
      res.writeHead(status, headers);
      res.end(text);
    };
    const html = (status: number, title: string, text: string): void => send(status, { "content-type": "text/html; charset=utf-8" }, page(title, text));
    const redirect = (location: string): void =>
      send(302, { location: fake.absoluteLocations && location.startsWith("/") ? `${origin}${location}` : location, "content-type": "text/html; charset=UTF-8" }, '<HTML><HEAD><TITLE>Moved Temporarily</TITLE></HEAD><BODY BGCOLOR="#FFFFFF" TEXT="#000000"><H1>Moved Temporarily</H1>The document has moved <A HREF="/">here</A>.</BODY></HTML>');
    const unableToOpen = (): void => html(404, "Page Not Found", "Sorry, unable to open the file at present. Please check the address and try again.");

    const leaks = secretLeaks(req, body);
    const isExec = EXEC_ROUTE.test(url.pathname) && method === "POST";
    if (isExec ? leaks.inUrl : leaks.inUrl || leaks.inBody) violations.push(`the secret was sent where it must not be: ${method} ${url.pathname}`);
    if (method === "GET" && body.length > 0) violations.push(`a GET request to ${url.pathname} carried a body`);

    const takeFault = (stage: "exec" | "echo", action: string): (FakeFault & { left: number }) | undefined =>
      take(faults, (rule) => (rule.stage ?? (rule.kind === "bad-json" ? "echo" : "exec")) === stage && (rule.action === undefined || rule.action === action));

    // The failures that look the same at both stages. Answers true when the request has been dealt with.
    const apply = async (rule: FakeFault): Promise<boolean> => {
      switch (rule.kind) {
        case "http": {
          const status = rule.status ?? 500;
          html(status, `Error ${status}`, "The server encountered a temporary error and could not complete your request.");
          return true;
        }
        case "hang":
          hung.add(res);
          return true;
        case "drop":
          req.socket.destroy();
          return true;
        case "bad-json":
          send(200, { "content-type": "text/plain; charset=utf-8" }, "this is not JSON {");
          return true;
        case "signin":
          send(302, { location: "https://accounts.google.com/ServiceLogin?service=wise&passive=true&continue=https%3A%2F%2Fscript.google.com%2Fmacros%2Fs%2FREDACTED%2Fexec" }, "");
          return true;
        case "signin-page":
          html(200, "Sign in - Google Accounts", 'Sign in to continue to Google Apps Script <a href="https://accounts.google.com/ServiceLogin">Sign in</a>');
          return true;
        case "authorization":
          html(200, "Error", "Authorization is required to perform that action.");
          return true;
        case "no-do-post":
          html(200, "Error", "Script function not found: doPost");
          return true;
        case "unable-to-open":
          unableToOpen();
          return true;
        case "html":
          html(200, "Something went wrong", "Please try again later.");
          return true;
        case "foreign-redirect":
          redirect(`${fake.foreign.origin}/macros/echo?user_content_key=${randomKey()}`);
          return true;
        case "delay":
          await sleep(rule.ms ?? 100);
          return false;
        default:
          return false;
      }
    };

    const path = url.pathname;
    const exec = EXEC_ROUTE.exec(path);
    if (exec) {
      if (exec[1] !== FAKE_DEPLOYMENT) return unableToOpen();
      if (method !== "GET" && method !== "POST") return html(405, "Error", "Sorry, the file you have requested does not exist.");
      const action = method === "POST" ? actionOf(body) : "doGet";
      const fault = takeFault("exec", action);
      let result: WebResult | undefined;
      const run = (): WebResult => {
        const type = String(req.headers["content-type"] ?? "").split(";")[0].trim();
        result ??=
          method === "POST"
            ? runWebApp("doPost", { queryString: "", parameter: {}, parameters: {}, pathInfo: "", contextPath: "", contentLength: body.length, postData: { length: body.length, type, contents: body, name: "postData" } })
            : runWebApp("doGet", { queryString: url.search.slice(1), parameter: Object.fromEntries(url.searchParams), parameters: {}, pathInfo: "", contextPath: "", contentLength: -1 });
        return result;
      };
      if (fault && fault.kind !== "chain" && fault.kind !== "broken-echo") {
        if (fault.runScript) run();
        if (await apply(fault)) return;
      }
      const outcome = run();
      if (outcome.kind === "page") return send(outcome.status, { "content-type": "text/html; charset=utf-8" }, outcome.html);
      const token = randomKey();
      tokens.set(token, { result: outcome, action, used: false, broken: fault?.kind === "broken-echo" });
      const redirects = fault?.kind === "chain" ? Math.max(1, fault.redirects ?? 1) : 1;
      return redirect(redirects === 1 ? echoLocation(token) : hopLocation(redirects - 2, token));
    }

    const hop = HOP_ROUTE.exec(path);
    if (hop && method === "GET") {
      const token = url.searchParams.get("user_content_key") ?? "";
      const remaining = Number(hop[1]);
      return redirect(remaining > 0 ? hopLocation(remaining - 1, token) : echoLocation(token));
    }

    if (path === "/macros/echo" && method === "GET") {
      const stored = tokens.get(url.searchParams.get("user_content_key") ?? "");
      const fault = takeFault("echo", stored?.action ?? "");
      if (fault && (await apply(fault))) return;
      if (!stored || stored.used || stored.broken) return unableToOpen();
      // "One-time URL": a second request for the same output finds nothing.
      stored.used = true;
      const { result } = stored;
      if (result.kind === "page") return send(result.status, { "content-type": "text/html; charset=utf-8" }, result.html);
      const type = result.mime === "JSON" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
      return send(200, { "content-type": type, "cache-control": "no-cache, no-store, max-age=0, must-revalidate" }, result.content);
    }

    return unableToOpen();
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(500, { "content-type": "text/html" });
        res.end(page("Error", "fake failure"));
      }
    });
  });
  // Where a redirect to "another host" leads: it only records what it is sent.
  const foreignServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      foreignRequests.push({ method: req.method ?? "GET", path: req.url ?? "/", headers: { ...req.headers }, body });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("foreign host");
    });
  });

  const releaseHung = (): void => {
    for (const res of hung) res.destroy();
    hung.clear();
  };

  const fake: FakeAppsScript = {
    url: "",
    workspaceUrl: "",
    secret: SECRET_PLACEHOLDER,
    owner: FAKE_OWNER,
    clock: { now: FAKE_NOW },
    foreign: { origin: "", requests: foreignRequests },
    requests,
    logs,
    mails,
    mailQuota: 100,
    properties,
    calls,
    lock,
    violations,
    absoluteLocations: false,
    script: { run: (expression) => execute((run) => JSON.parse(JSON.stringify(run(expression)) ?? "null")) },
    configure: (config) => compile({ ...DEFAULT_CONFIG, ...config }),
    addCalendar: (id, info = {}) => {
      const state = calendar(id, true)!;
      if (info.name !== undefined) state.name = info.name;
      if (info.timeZone !== undefined) state.timeZone = info.timeZone;
    },
    addBusy: (calendarId, start, end, title = "Busy") => addSeed(calendarId, { start, end, summary: title }),
    addTransparent: (calendarId, start, end) => addSeed(calendarId, { start, end, transparency: "transparent", summary: "Free" }),
    addDeclined: (calendarId, start, end) => addSeed(calendarId, { start, end, declined: true, summary: "Declined" }),
    addCancelled: (calendarId, id, start, end) => addSeed(calendarId, { id, start, end, status: "cancelled", summary: "Cancelled" }),
    addAllDay: (calendarId, firstDay, dayAfterLast) => addSeed(calendarId, { days: { start: firstDay, ...(dayAfterLast ? { end: dayAfterLast } : {}) }, summary: "All day" }),
    addEvent: addSeed,
    events: (calendarId) => [...(calendar(calendarId)?.events.values() ?? [])].map((event) => structuredClone(event)),
    created: (calendarId) => fake.events(calendarId).filter((event) => event.viaScript),
    contendLock: (times = 1) => {
      lockState.contended += times;
    },
    failService(fault) {
      const left = fault.times ?? 1;
      if (left > 0) serviceFaults.push({ ...fault, left });
    },
    fail(fault) {
      const left = fault.times ?? 1;
      if (left > 0) faults.push({ ...fault, left });
    },
    reset() {
      releaseHung();
      calendars.clear();
      calendar("primary", true);
      calendar(SHOP_CALENDAR, true);
      tokens.clear();
      faults.length = 0;
      serviceFaults.length = 0;
      lockState.contended = 0;
      logs.length = 0;
      mails.length = 0;
      calls.length = 0;
      properties.clear();
      violations.length = 0;
      requests.length = 0;
      foreignRequests.length = 0;
      lock.acquired = 0;
      lock.released = 0;
      lock.waits.length = 0;
      lock.held = false;
      fake.mailQuota = 100;
      fake.clock.now = FAKE_NOW;
      fake.absoluteLocations = false;
      compile(DEFAULT_CONFIG);
    },
    close: () =>
      new Promise<void>((resolve) => {
        releaseHung();
        server.closeAllConnections();
        foreignServer.closeAllConnections();
        server.close(() => foreignServer.close(() => resolve()));
      }),
  };
  fake.reset();

  await Promise.all([
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
    }),
    new Promise<void>((resolve, reject) => {
      foreignServer.once("error", reject);
      foreignServer.listen(0, "127.0.0.1", () => resolve());
    }),
  ]);
  const { port } = server.address() as { port: number };
  fake.url = `http://127.0.0.1:${port}/macros/s/${FAKE_DEPLOYMENT}/exec`;
  fake.workspaceUrl = `http://127.0.0.1:${port}/a/macros/shop.example/s/${FAKE_DEPLOYMENT}/exec`;
  fake.foreign.origin = `http://127.0.0.1:${(foreignServer.address() as { port: number }).port}`;
  return fake;
}
