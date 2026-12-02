// A fake Google for tests and integration scripts: the OAuth token endpoint plus the slice of the Calendar API that the booking code
// uses (freeBusy.query, events.insert, events.get). It checks every request the way Google does, so a client that works against it
// really speaks Google's protocol. Plain Node only (no test framework), so scripts can use it too.
import { createVerify, generateKeyPair } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface FakeEvent {
  id: string;
  summary: string;
  description: string;
  location?: string;
  /** Epoch milliseconds. */
  start: number;
  end: number;
  timeZone: string;
  transparency: "opaque" | "transparent";
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
  reminders?: { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
  /** When the API call that created the event arrived (epoch ms). */
  receivedAt: number;
}

/** Every HTTP request the server received, in arrival order, token requests included. `path` has no query string; `status` is 0 while unanswered (or forever for a hung one). */
export interface FakeRequest {
  method: string;
  path: string;
  status: number;
}

export interface FakeFailure {
  on: "freebusy" | "insert" | "token";
  /** HTTP status of the answer (default 503). */
  status?: number;
  /** How many of the next matching requests fail (default 1). */
  times?: number;
  /** Never answer (until close or reset) instead of sending a status. */
  hang?: boolean;
  /** insert only: store the event first and then fail, like an answer that got lost on its way back. */
  afterStoring?: boolean;
}

export interface FakeGoogle {
  /** http://127.0.0.1:PORT/calendar/v3 */
  apiBase: string;
  /** http://127.0.0.1:PORT/token */
  tokenUrl: string;
  serviceAccount: { json: string; clientEmail: string };
  oauth: { clientId: string; clientSecret: string; refreshToken: string };
  /** "primary" and "shop@group.calendar.google.com" exist from the start; any other id answers "not found". */
  addCalendar(id: string): void;
  /** A busy block that was not created through the API (the shop owner's own appointment). Creates the calendar when needed. */
  addBusy(calendarId: string, start: number, end: number, title?: string): void;
  /** The events created through the API. */
  events(calendarId: string): FakeEvent[];
  requests: FakeRequest[];
  /** Requests that reached the token endpoint, failed ones included. */
  tokenRequests: number;
  /** Every token issued so far stops working (401). */
  revokeTokens(): void;
  fail(next: FakeFailure): void;
  /** Back to the state after start: default calendars only, no events, requests or failures; issued tokens revoked. */
  reset(): void;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;
type Route = FakeFailure["on"];

interface CalendarState {
  busy: Array<{ start: number; end: number; title: string }>;
  events: Map<string, FakeEvent>;
}

const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const SCOPE_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const SCOPE_FREEBUSY = "https://www.googleapis.com/auth/calendar.freebusy";
const DEFAULT_CALENDARS = ["primary", "shop@group.calendar.google.com"];
const MAX_RANGE_MS = 31 * 86_400_000;
const TOKEN_LIFETIME_S = 3600;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const INSERT_ROUTE = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/;
const EVENT_ROUTE = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/;
// Every property of Google's Event resource: a typo is refused like Google does ("Unknown name"), a real property is not.
const EVENT_FIELDS = new Set([
  ...["kind", "etag", "id", "status", "htmlLink", "created", "updated", "summary", "description", "location", "colorId", "creator", "organizer", "start", "end"],
  ...["endTimeUnspecified", "recurrence", "recurringEventId", "originalStartTime", "transparency", "visibility", "iCalUID", "sequence", "attendees", "attendeesOmitted"],
  ...["extendedProperties", "hangoutLink", "conferenceData", "gadget", "anyoneCanAddSelf", "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests"],
  ...["privateCopy", "locked", "reminders", "source", "attachments", "eventType", "birthdayProperties", "focusTimeProperties", "outOfOfficeProperties", "workingLocationProperties"],
]);
const BEARER_CHALLENGE = 'Bearer realm="https://accounts.google.com/"';

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringMap = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every((v) => typeof v === "string");
const rfc3339 = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
const timeOf = (value: unknown): number => (typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : NaN);

function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const googleError = (code: number, message: string, reason: string) => ({ error: { code, message, errors: [{ message, domain: "global", reason }] } });

const FAILURE_REASONS: Record<number, string> = { 400: "badRequest", 401: "authError", 403: "forbidden", 404: "notFound", 409: "duplicate", 429: "rateLimitExceeded" };

function failureBody(on: Route, status: number): unknown {
  if (on === "token") {
    if (status === 400) return { error: "invalid_grant", error_description: "Bad Request" };
    if (status === 401) return { error: "invalid_client", error_description: "Unauthorized" };
    if (status === 429 || status >= 500) return { error: "server_error", error_description: "The service is temporarily unavailable." };
    return { error: "invalid_request", error_description: "Bad Request" };
  }
  return googleError(status, `Injected failure (HTTP ${status})`, FAILURE_REASONS[status] ?? (status >= 500 ? "backendError" : "invalid"));
}

// The key pair is generated once per process: RSA-2048 takes a moment and every fake can share it.
interface KeyPair {
  privateKey: string;
  publicKey: string;
}
let keyPair: Promise<KeyPair> | undefined;
const rsaKeys = (): Promise<KeyPair> =>
  (keyPair ??= new Promise((resolve, reject) =>
    generateKeyPair(
      "rsa",
      { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } },
      (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })),
    ),
  ));

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function jsonBody(req: IncomingMessage, raw: string): Json | undefined {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return undefined;
  try {
    const data: unknown = JSON.parse(raw);
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function decodeSegment(segment: string): Json | undefined {
  try {
    const data: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

// One time of an event ({dateTime, timeZone}): the instant in epoch ms, or the complaint.
function readWhen(value: unknown, name: string, zoneRequired: boolean): { ms: number; timeZone?: string } | string {
  if (!isRecord(value)) return `Missing ${name} time.`;
  const ms = timeOf(value.dateTime);
  if (Number.isNaN(ms)) return `Invalid value for: ${name}.dateTime (an RFC 3339 date-time with an offset is expected).`;
  if (value.timeZone === undefined && !zoneRequired) return { ms };
  if (!validZone(value.timeZone)) return `Invalid value for: ${name}.timeZone (an IANA time zone name is expected${zoneRequired ? ", and it is required" : ""}).`;
  return { ms, timeZone: value.timeZone };
}

function readEvent(data: Json): Omit<FakeEvent, "receivedAt"> | string {
  for (const key of Object.keys(data)) if (!EVENT_FIELDS.has(key)) return `Invalid JSON payload received. Unknown name "${key}": Cannot find field.`;
  if (typeof data.id !== "string" || !/^[a-v0-9]{5,1024}$/.test(data.id)) return "Invalid resource id value (5 to 1024 characters from a-v and 0-9).";
  if (typeof data.summary !== "string") return "Invalid value for: summary (text expected).";
  if (data.description !== undefined && typeof data.description !== "string") return "Invalid value for: description (text expected).";
  if (data.location !== undefined && typeof data.location !== "string") return "Invalid value for: location (text expected).";
  const start = readWhen(data.start, "start", true);
  if (typeof start === "string") return start;
  const end = readWhen(data.end, "end", false);
  if (typeof end === "string") return end;
  if (end.ms <= start.ms) return "The specified time range is empty.";
  if (data.transparency !== undefined && data.transparency !== "opaque" && data.transparency !== "transparent") return "Invalid value for: transparency.";

  let extendedProperties: FakeEvent["extendedProperties"];
  if (data.extendedProperties !== undefined) {
    const props = data.extendedProperties;
    if (!isRecord(props) || (props.private !== undefined && !isStringMap(props.private)) || (props.shared !== undefined && !isStringMap(props.shared))) {
      return "Invalid value for: extendedProperties (private and shared are maps of text).";
    }
    extendedProperties = props as FakeEvent["extendedProperties"];
  }
  let reminders: FakeEvent["reminders"];
  if (data.reminders !== undefined) {
    const value = data.reminders;
    if (!isRecord(value) || (value.useDefault !== undefined && typeof value.useDefault !== "boolean")) return "Invalid value for: reminders.";
    reminders = value as FakeEvent["reminders"];
  }
  return {
    id: data.id,
    summary: data.summary,
    description: typeof data.description === "string" ? data.description : "",
    ...(typeof data.location === "string" ? { location: data.location } : {}),
    start: start.ms,
    end: end.ms,
    timeZone: start.timeZone ?? "",
    transparency: data.transparency === "transparent" ? "transparent" : "opaque",
    ...(extendedProperties ? { extendedProperties } : {}),
    ...(reminders ? { reminders } : {}),
  };
}

const eventResource = (event: FakeEvent, calendarId: string) => ({
  kind: "calendar#event",
  etag: `"${event.receivedAt}"`,
  id: event.id,
  status: "confirmed",
  htmlLink: `https://calendar.google.com/event?eid=${event.id}`,
  created: rfc3339(event.receivedAt),
  updated: rfc3339(event.receivedAt),
  summary: event.summary,
  ...(event.description ? { description: event.description } : {}),
  ...(event.location ? { location: event.location } : {}),
  creator: { email: calendarId },
  organizer: { email: calendarId, self: true },
  start: { dateTime: new Date(event.start).toISOString(), timeZone: event.timeZone },
  end: { dateTime: new Date(event.end).toISOString(), timeZone: event.timeZone },
  transparency: event.transparency,
  iCalUID: `${event.id}@google.com`,
  sequence: 0,
  reminders: event.reminders ?? { useDefault: true },
  ...(event.extendedProperties ? { extendedProperties: event.extendedProperties } : {}),
  eventType: "default",
});

export async function startFakeGoogle(options: { port?: number } = {}): Promise<FakeGoogle> {
  const { privateKey, publicKey } = await rsaKeys();
  const clientEmail = "booking-bot@fake-booking.iam.gserviceaccount.com";
  const oauth = { clientId: "fake-client-id.apps.googleusercontent.com", clientSecret: "fake-client-secret", refreshToken: "1//fake-refresh-token" };

  const calendars = new Map<string, CalendarState>();
  const tokens = new Map<string, number>();
  const failures: Array<FakeFailure & { left: number }> = [];
  const hung = new Set<ServerResponse>();
  let issued = 0;
  let tokenUrl = "";

  const calendar = (id: string, create = false): CalendarState | undefined => {
    let state = calendars.get(id);
    if (!state && create) calendars.set(id, (state = { busy: [], events: new Map() }));
    return state;
  };

  const takeFailure = (on: Route): FakeFailure | undefined => {
    const index = failures.findIndex((rule) => rule.on === on && rule.left > 0);
    if (index < 0) return undefined;
    const rule = failures[index];
    rule.left -= 1;
    if (rule.left === 0) failures.splice(index, 1);
    return rule;
  };

  // The way Google checks a client assertion; the reply is Google's complaint, or undefined when the assertion is fine.
  const assertionProblem = (assertion: string): string | undefined => {
    const parts = assertion.split(".");
    if (parts.length !== 3 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) return "Invalid JWT: the assertion must be three base64url segments.";
    const header = decodeSegment(parts[0]);
    const claims = decodeSegment(parts[1]);
    if (!header || !claims) return "Invalid JWT: header and claims must be base64url encoded JSON objects.";
    if (header.alg !== "RS256" || header.typ !== "JWT") return 'Invalid JWT: the header must be {"alg":"RS256","typ":"JWT"}.';
    const signed = createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(publicKey, Buffer.from(parts[2], "base64url"));
    if (!signed) return "Invalid JWT Signature.";
    if (claims.iss !== clientEmail) return "Invalid JWT: iss is not the service account.";
    if (claims.sub !== undefined && typeof claims.sub !== "string") return "Invalid JWT: sub must be text.";
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    if (!scopes.includes(SCOPE_FREEBUSY) || !scopes.includes(SCOPE_EVENTS)) return "Invalid JWT: scope must include the calendar.events and calendar.freebusy scopes.";
    if (claims.aud !== tokenUrl) return "Invalid JWT: aud must be the token URL.";
    const { iat, exp } = claims;
    if (typeof iat !== "number" || typeof exp !== "number" || !Number.isInteger(iat) || !Number.isInteger(exp)) return "Invalid JWT: iat and exp must be whole seconds.";
    if (exp * 1000 <= Date.now()) return "Invalid JWT: Token has expired.";
    if (exp > iat + 3600) return "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.";
    return undefined;
  };

  const isAuthorised = (req: IncomingMessage): boolean => {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const expires = match ? tokens.get(match[1]) : undefined;
    return expires !== undefined && expires > Date.now();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const entry: FakeRequest = { method, path: url.pathname, status: 0 };
    fake.requests.push(entry);
    const raw = await readBody(req);

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
      entry.status = status;
      res.writeHead(status, { "content-type": "application/json; charset=UTF-8", ...headers });
      res.end(JSON.stringify(payload));
    };
    const reject = (status: number, message: string, reason = "invalid"): void => send(status, googleError(status, message, reason));
    const unauthorised = (): void =>
      send(
        401,
        googleError(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.", "authError"),
        { "www-authenticate": BEARER_CHALLENGE },
      );
    const failWith = (rule: FakeFailure): void => {
      if (rule.hang) {
        hung.add(res);
        return;
      }
      const status = rule.status ?? 503;
      send(status, failureBody(rule.on, status), status === 401 && rule.on !== "token" ? { "www-authenticate": BEARER_CHALLENGE } : {});
    };

    const path = url.pathname;
    const insert = INSERT_ROUTE.exec(path);
    const lookup = EVENT_ROUTE.exec(path);
    const route: Route | undefined = method !== "POST" ? undefined : path === "/token" ? "token" : path === "/calendar/v3/freeBusy" ? "freebusy" : insert ? "insert" : undefined;
    if (route === "token") fake.tokenRequests += 1;
    const injected = route ? takeFailure(route) : undefined;
    if (injected && !(route === "insert" && injected.afterStoring)) return failWith(injected);

    if (route === "token") {
      if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) {
        return send(400, { error: "invalid_request", error_description: "The body must be application/x-www-form-urlencoded." });
      }
      const form = new URLSearchParams(raw);
      const grant = form.get("grant_type");
      if (grant === "refresh_token") {
        const known = form.get("client_id") === oauth.clientId && form.get("client_secret") === oauth.clientSecret && form.get("refresh_token") === oauth.refreshToken;
        if (!known) return send(400, { error: "invalid_grant", error_description: "Bad Request" });
      } else if (grant === JWT_BEARER) {
        const problem = assertionProblem(form.get("assertion") ?? "");
        if (problem) return send(400, { error: "invalid_grant", error_description: problem });
      } else {
        return send(400, { error: "unsupported_grant_type", error_description: "Invalid grant_type." });
      }
      issued += 1;
      const token = `ya29.fake-${issued}`;
      tokens.set(token, Date.now() + TOKEN_LIFETIME_S * 1000);
      return send(200, { access_token: token, expires_in: TOKEN_LIFETIME_S, token_type: "Bearer" });
    }

    if (route === "freebusy") {
      if (!isAuthorised(req)) return unauthorised();
      const data = jsonBody(req, raw);
      if (!data) return reject(400, "Parse Error: the body must be a JSON object sent as application/json.", "parseError");
      const min = timeOf(data.timeMin);
      const max = timeOf(data.timeMax);
      if (Number.isNaN(min) || Number.isNaN(max)) return reject(400, "Invalid value for: timeMin and timeMax must be RFC 3339 date-times with an offset.");
      if (max <= min) return reject(400, "The specified time range is empty.", "timeRangeEmpty");
      if (max - min > MAX_RANGE_MS) return reject(400, "The requested time range is too long (31 days at most).", "timeRangeTooLong");
      if (data.timeZone !== undefined && !validZone(data.timeZone)) return reject(400, "Invalid value for: timeZone.");
      const items = data.items;
      if (!Array.isArray(items) || items.length === 0 || items.length > 50 || !items.every((item) => isRecord(item) && typeof item.id === "string" && item.id !== "")) {
        return reject(400, "Invalid value for: items (1 to 50 objects with an id).");
      }
      const answer: Record<string, unknown> = {};
      for (const { id } of items as Array<{ id: string }>) {
        const state = calendar(id);
        if (!state) {
          answer[id] = { errors: [{ domain: "global", reason: "notFound" }], busy: [] };
          continue;
        }
        const blocks = [...state.busy, ...[...state.events.values()].filter((event) => event.transparency !== "transparent")]
          .filter((block) => block.start < max && block.end > min)
          .sort((a, b) => a.start - b.start || a.end - b.end);
        answer[id] = { busy: blocks.map((block) => ({ start: rfc3339(block.start), end: rfc3339(block.end) })) };
      }
      return send(200, { kind: "calendar#freeBusy", timeMin: data.timeMin, timeMax: data.timeMax, calendars: answer });
    }

    if (route === "insert" && insert) {
      if (!isAuthorised(req)) return unauthorised();
      let calendarId: string;
      try {
        calendarId = decodeURIComponent(insert[1]);
      } catch {
        return reject(400, "Invalid calendar id.");
      }
      const state = calendar(calendarId);
      if (!state) return reject(404, "Not Found", "notFound");
      const sendUpdates = url.searchParams.get("sendUpdates");
      if (sendUpdates !== "none") return reject(400, `This fake expects sendUpdates=none (the shop's calendar must never e-mail anybody), got ${sendUpdates ?? "nothing"}.`);
      const data = jsonBody(req, raw);
      if (!data) return reject(400, "Parse Error: the body must be a JSON object sent as application/json.", "parseError");
      const parsed = readEvent(data);
      if (typeof parsed === "string") return reject(400, parsed);
      if (state.events.has(parsed.id)) return reject(409, "The requested identifier already exists.", "duplicate");
      const event: FakeEvent = { ...parsed, receivedAt: Date.now() };
      state.events.set(event.id, event);
      if (injected) return failWith(injected);
      return send(200, eventResource(event, calendarId));
    }

    if (method === "GET" && lookup) {
      if (!isAuthorised(req)) return unauthorised();
      let ids: [string, string];
      try {
        ids = [decodeURIComponent(lookup[1]), decodeURIComponent(lookup[2])];
      } catch {
        return reject(400, "Invalid id.");
      }
      const event = calendar(ids[0])?.events.get(ids[1]);
      return event ? send(200, eventResource(event, ids[0])) : reject(404, "Not Found", "notFound");
    }

    return reject(404, "Not Found", "notFound");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify(googleError(500, "Internal error", "backendError")));
      }
    });
  });

  const releaseHung = (): void => {
    for (const res of hung) res.destroy();
    hung.clear();
  };

  const fake: FakeGoogle = {
    apiBase: "",
    tokenUrl: "",
    serviceAccount: { json: "", clientEmail },
    oauth,
    addCalendar: (id) => void calendar(id, true),
    addBusy(calendarId, start, end, title = "Busy") {
      if (!(end > start)) throw new Error("addBusy: end must be after start");
      calendar(calendarId, true)!.busy.push({ start, end, title });
    },
    events: (calendarId) => [...(calendars.get(calendarId)?.events.values() ?? [])].map((event) => structuredClone(event)),
    requests: [],
    tokenRequests: 0,
    revokeTokens: () => tokens.clear(),
    fail(next) {
      const left = next.times ?? 1;
      if (left > 0) failures.push({ ...next, left });
    },
    reset() {
      calendars.clear();
      for (const id of DEFAULT_CALENDARS) calendar(id, true);
      tokens.clear();
      failures.length = 0;
      fake.requests.length = 0;
      fake.tokenRequests = 0;
      releaseHung();
    },
    close: () =>
      new Promise<void>((resolve) => {
        releaseHung();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  fake.reset();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as { port: number };
  tokenUrl = `http://127.0.0.1:${port}/token`;
  fake.tokenUrl = tokenUrl;
  fake.apiBase = `http://127.0.0.1:${port}/calendar/v3`;
  fake.serviceAccount.json = JSON.stringify({
    type: "service_account",
    project_id: "fake-booking",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: privateKey,
    client_email: clientEmail,
    client_id: "123456789012345678901",
    token_uri: tokenUrl,
  });
  return fake;
}
