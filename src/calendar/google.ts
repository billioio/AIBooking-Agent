// Google Calendar for the booking flow over plain HTTPS, without an SDK: free time comes from freeBusy.query and the appointment is
// written with events.insert. Signing in is a service account key (JWT bearer grant) or an OAuth refresh token.
import { createSign } from "node:crypto";
import type { Interval } from "../core/types";
import { CalendarError, type CalendarSource, type CalendarTarget, type CreatedEvent, type NewEvent } from "./source";

export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.freebusy"];

const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_API_BASE = "https://www.googleapis.com/calendar/v3";
const DEFAULT_TIMEOUT_MS = 10_000;
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
// freeBusy refuses wider windows.
const MAX_WINDOW_MS = 31 * 24 * 3_600_000;
// A token is replaced a little before Google stops accepting it, so no request leaves with one that expires on the way.
const RENEW_MARGIN_MS = 60_000;
// Reasons that mean "not now" rather than "not allowed"; Google sends some rate limits as HTTP 403.
const TRY_LATER = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded", "calendarUsageLimitsExceeded", "backendError", "internalError"]);
const NOT_FOUND_HINT = "Check the calendar id, and that the calendar is shared with the service account (or visible to the OAuth user).";
const SHARE_HINT = 'Share the calendar with the service account with "Make changes to events" permission, or check the OAuth scopes.';

export interface GoogleAuth {
  /** A valid access token: cached, and renewed shortly before it expires. Throws CalendarError. */
  token(): Promise<string>;
  /** Drops the cached token because Google rejected it. */
  invalidate(): void;
}

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface TokenOptions {
  /** Default: the key's token_uri, else Google's. */
  tokenUrl?: string;
  fetch?: typeof fetch;
  /** Epoch milliseconds; replaceable for tests. */
  now?: () => number;
  /** Per HTTP request; default 10000. */
  timeoutMs?: number;
}

export interface ServiceAccountAuthOptions extends TokenOptions {
  scopes?: readonly string[];
  /** Acts as this user (domain-wide delegation). Without it the service account acts as itself. */
  subject?: string;
}

export interface GoogleCalendarOptions {
  auth: GoogleAuth;
  /** Default https://www.googleapis.com/calendar/v3 */
  apiBase?: string;
  /** Per HTTP request; default 10000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface GoogleCalendarSetup {
  /** The key file Google gave you, as text. */
  serviceAccountJson?: string;
  oauth?: OAuthCredentials;
  apiBase?: string;
  tokenUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
// Google's reason codes are short identifiers; anything else is not worth echoing.
const identifier = (value: unknown): string | undefined => {
  const text = nonEmpty(value);
  return text !== undefined && /^[A-Za-z][\w.-]{0,63}$/.test(text) ? text : undefined;
};
const base64url = (text: string): string => Buffer.from(text).toString("base64url");
// AbortSignal.timeout wants a whole number of milliseconds.
const wholeMs = (value: number | undefined, fallback: number): number => (value !== undefined && Number.isFinite(value) && value >= 1 ? Math.min(Math.round(value), 2_147_483_647) : fallback);

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function iso(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) throw new CalendarError("a time sent to Google Calendar is not a valid date", "rejected", true);
  return date.toISOString();
}

// What went wrong on the way, without anything from the request.
function networkProblem(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return `no answer within ${timeoutMs} ms`;
    const cause: unknown = error.cause;
    if (isRecord(cause) && typeof cause.code === "string") return cause.code;
  }
  return "network error";
}

// Google's own explanation helps the operator, but it may repeat what we sent: secrets and customer text never get through.
function explain(message: string, hide: readonly string[]): string {
  let out = message;
  for (const secret of hide) {
    if (secret.length < 4) continue;
    // The same text may come back URL-encoded (a form body) or JSON-escaped.
    for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) out = out.split(form).join("…");
  }
  out = out.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  return out.length > 260 ? `${out.slice(0, 260)}…` : out;
}

// ---------- signing in ----------

export function parseServiceAccountKey(json: string): ServiceAccountKey {
  let value: unknown;
  try {
    value = JSON.parse(json.trim());
  } catch {
    // The parser's own message quotes the text, which here is a secret.
    throw new Error("the Google service account key is not valid JSON: use the complete key file that Google gave you");
  }
  if (!isRecord(value)) throw new Error("the Google service account key must be a JSON object with client_email and private_key");
  const email = nonEmpty(value.client_email);
  if (!email) throw new Error("the Google service account key has no client_email (text expected)");
  const privateKey = nonEmpty(value.private_key);
  if (!privateKey) throw new Error("the Google service account key has no private_key (text expected)");
  if (!privateKey.includes("BEGIN PRIVATE KEY")) throw new Error('the Google service account private_key is not a PEM key (the text "BEGIN PRIVATE KEY" is missing)');
  const tokenUri = nonEmpty(value.token_uri);
  return { client_email: email, private_key: privateKey, ...(tokenUri ? { token_uri: tokenUri } : {}) };
}

interface TokenRequest {
  fields: Record<string, string>;
  /** Secrets that must not appear in an error message even if Google repeats them. */
  hide: string[];
}

// Shared by both ways of signing in: one cached token, one request in flight at a time.
abstract class CachedAuth implements GoogleAuth {
  #cached?: { token: string; renewAt: number };
  #pending?: Promise<string>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  protected readonly tokenUrl: string;
  protected readonly now: () => number;

  protected constructor(
    options: TokenOptions,
    defaultUrl: string,
    private readonly refused: string,
  ) {
    this.tokenUrl = options.tokenUrl ?? defaultUrl;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = wholeMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.now = options.now ?? Date.now;
  }

  protected abstract request(): TokenRequest;

  token(): Promise<string> {
    const cached = this.#cached;
    if (cached && this.now() < cached.renewAt) return Promise.resolve(cached.token);
    this.#pending ??= this.#renew().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  invalidate(): void {
    this.#cached = undefined;
  }

  async #renew(): Promise<string> {
    const request = this.request();
    let status: number;
    let raw: string;
    try {
      const response = await this.#fetch(this.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(request.fields).toString(),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      status = response.status;
      raw = await response.text();
    } catch (error) {
      throw new CalendarError(`cannot reach Google's sign-in service (${networkProblem(error, this.#timeoutMs)})`, "unavailable", true);
    }
    const data = parseJson(raw);
    const body = isRecord(data) ? data : {};
    if (status >= 200 && status < 300) {
      const token = nonEmpty(body.access_token);
      if (!token) throw new CalendarError("Google's sign-in service answered without an access token", "unavailable", true);
      const seconds = typeof body.expires_in === "number" || typeof body.expires_in === "string" ? Number(body.expires_in) : Number.NaN;
      const lifetimeMs = (Number.isFinite(seconds) ? Math.max(seconds, 0) : 3600) * 1000;
      this.#cached = { token, renewAt: this.now() + lifetimeMs - RENEW_MARGIN_MS };
      return token;
    }
    const code = identifier(body.error);
    const description = nonEmpty(body.error_description);
    if (status === 400 || status === 401 || (status >= 400 && status < 500 && status !== 408 && status !== 429 && code !== undefined)) {
      throw new CalendarError(`Google refused the ${this.refused} (${code ?? `HTTP ${status}`})${description ? `: ${explain(description, request.hide)}` : ""}`, "auth", true);
    }
    throw new CalendarError(`Google's sign-in service is not available (HTTP ${status})`, "unavailable", true);
  }
}

export class ServiceAccountAuth extends CachedAuth {
  readonly #email: string;
  readonly #privateKey: string;
  readonly #scope: string;
  readonly #subject: string | undefined;

  constructor(key: ServiceAccountKey, options: ServiceAccountAuthOptions = {}) {
    super(options, key.token_uri ?? DEFAULT_TOKEN_URL, "service account");
    this.#email = key.client_email;
    this.#privateKey = key.private_key;
    this.#scope = (options.scopes ?? GOOGLE_SCOPES).join(" ");
    this.#subject = options.subject || undefined;
  }

  protected request(): TokenRequest {
    const iat = Math.floor(this.now() / 1000);
    const claims = { iss: this.#email, ...(this.#subject ? { sub: this.#subject } : {}), scope: this.#scope, aud: this.tokenUrl, iat, exp: iat + 3600 };
    const signingInput = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
    let signature: string;
    try {
      signature = createSign("RSA-SHA256").update(signingInput).sign(this.#privateKey, "base64url");
    } catch {
      throw new CalendarError("the service account private key cannot be used to sign in: is the key complete and unchanged?", "auth", true);
    }
    const assertion = `${signingInput}.${signature}`;
    return { fields: { grant_type: JWT_BEARER, assertion }, hide: [assertion, this.#privateKey] };
  }
}

export class OAuthRefreshAuth extends CachedAuth {
  readonly #credentials: OAuthCredentials;

  constructor(credentials: OAuthCredentials, options: TokenOptions = {}) {
    super(options, DEFAULT_TOKEN_URL, "refresh token");
    this.#credentials = { ...credentials };
  }

  protected request(): TokenRequest {
    const { clientId, clientSecret, refreshToken } = this.#credentials;
    return {
      fields: { grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken },
      hide: [clientSecret, refreshToken],
    };
  }
}

// ---------- the calendar ----------

interface Reply {
  status: number;
  data: unknown;
}

interface CallInfo {
  calendarId: string;
  /** events.insert: after an unclear failure the event may exist. */
  write: boolean;
  /** Request text (customer data) that must not come back in an error message. */
  hide: readonly string[];
  /** Statuses the caller handles itself instead of getting an error. */
  accept?: readonly number[];
}

function readGoogleError(data: unknown): { reason?: string; message?: string } {
  const error = isRecord(data) && isRecord(data.error) ? data.error : undefined;
  if (!error) return {};
  const first = Array.isArray(error.errors) && isRecord(error.errors[0]) ? error.errors[0] : undefined;
  return { reason: identifier(first?.reason) ?? identifier(error.status), message: nonEmpty(error.message) };
}

function httpFailure(status: number, data: unknown, info: CallInfo, hide: readonly string[]): CalendarError {
  const { reason, message } = readGoogleError(data);
  const where = `HTTP ${status}${reason ? `, ${reason}` : ""}`;
  const said = message ? `: ${explain(message, hide)}` : "";
  const calendar = info.calendarId;
  if (status === 404) return new CalendarError(`Google Calendar ${calendar} was not found (${where}). ${NOT_FOUND_HINT}`, "not_found", true);
  if (status === 401) return new CalendarError(`Google did not accept the credentials for calendar ${calendar} (${where}). ${SHARE_HINT}`, "auth", true);
  if (status === 403 && !TRY_LATER.has(reason ?? "")) return new CalendarError(`Google refused access to calendar ${calendar} (${where})${said}. ${SHARE_HINT}`, "auth", true);
  if (status >= 400 && status < 500 && status !== 403 && status !== 408 && status !== 429) {
    return new CalendarError(`Google Calendar rejected the ${info.write ? "event" : "request"} (${where})${said}`, "rejected", true);
  }
  const unclear = info.write ? "; the event may or may not have been created" : "";
  return new CalendarError(`Google Calendar is not available right now (${where})${unclear}`, "unavailable", !info.write);
}

// A calendar that freeBusy could not answer for. Google reports "not shared with us" the same way as "does not exist".
function calendarProblem(calendarId: string, reason: string): CalendarError {
  if (reason === "notFound") return new CalendarError(`Google Calendar ${calendarId} was not found (notFound). ${NOT_FOUND_HINT}`, "not_found", true);
  if (TRY_LATER.has(reason)) return new CalendarError(`Google Calendar could not read ${calendarId} right now (${reason})`, "unavailable", true);
  return new CalendarError(`Google refused to read calendar ${calendarId} (${reason}). ${SHARE_HINT}`, "auth", true);
}

function readBusy(data: unknown, calendarId: string): Interval[] {
  const unreadable = () => new CalendarError("Google Calendar answered the free/busy question in a way that cannot be understood", "unavailable", true);
  const calendars = isRecord(data) && isRecord(data.calendars) ? data.calendars : undefined;
  if (!calendars) throw unreadable();
  // Google may answer with the calendar's own address when "primary" was asked for.
  const keys = Object.keys(calendars);
  const key = Object.hasOwn(calendars, calendarId) ? calendarId : keys.length === 1 ? keys[0] : undefined;
  const entry = key === undefined ? undefined : calendars[key];
  if (!isRecord(entry)) throw unreadable();
  const problem = Array.isArray(entry.errors) ? entry.errors.find(isRecord) : undefined;
  if (problem) throw calendarProblem(calendarId, identifier(problem.reason) ?? "unknown");
  if (entry.busy !== undefined && !Array.isArray(entry.busy)) throw unreadable();
  const busy: Interval[] = [];
  for (const item of (entry.busy ?? []) as unknown[]) {
    if (!isRecord(item)) continue;
    const start = typeof item.start === "string" ? Date.parse(item.start) : Number.NaN;
    const end = typeof item.end === "string" ? Date.parse(item.end) : Number.NaN;
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) busy.push({ start, end });
  }
  return busy;
}

export class GoogleCalendar implements CalendarSource {
  readonly kind = "google";
  readonly invitesGuests = false;
  private readonly auth: GoogleAuth;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GoogleCalendarOptions) {
    this.auth = options.auth;
    this.apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = wholeMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.fetchImpl = options.fetch ?? fetch;
  }

  async busy(target: CalendarTarget, from: number, to: number): Promise<Interval[]> {
    // A nonsense window must fail here, not look like an empty one that needs no request.
    iso(from);
    iso(to);
    const parts: Interval[][] = [];
    for (let start = from; start < to; start += MAX_WINDOW_MS) parts.push(await this.freeBusy(target, start, Math.min(start + MAX_WINDOW_MS, to)));
    return parts.flat().sort((a, b) => a.start - b.start || a.end - b.end);
  }

  async createEvent(target: CalendarTarget, event: NewEvent): Promise<CreatedEvent> {
    const start = iso(event.start);
    const end = iso(event.end);
    if (!(event.end > event.start)) throw new CalendarError("the event must end after it starts", "rejected", true);
    const body = {
      id: event.id,
      summary: event.summary,
      description: event.description,
      ...(event.location ? { location: event.location } : {}),
      start: { dateTime: start, timeZone: event.timeZone },
      end: { dateTime: end, timeZone: event.timeZone },
      reminders: { useDefault: true },
      transparency: "opaque",
      ...(event.extra && Object.keys(event.extra).length > 0 ? { extendedProperties: { private: event.extra } } : {}),
    };
    const customerText = [event.summary, ...event.description.split(/\r?\n/), event.description, event.location ?? "", ...Object.values(event.extra ?? {})];
    const reply = await this.call(`${this.apiBase}/calendars/${encodeURIComponent(target.calendarId)}/events?sendUpdates=none`, body, {
      calendarId: target.calendarId,
      write: true,
      hide: customerText,
      accept: [409],
    });
    // 409: an earlier attempt with this id got through.
    if (reply.status === 409) return { id: event.id, existed: true };
    const link = isRecord(reply.data) ? nonEmpty(reply.data.htmlLink) : undefined;
    return { id: event.id, ...(link ? { link } : {}), existed: false };
  }

  async ping(target: CalendarTarget): Promise<{ ok: boolean; detail: string }> {
    try {
      const now = Date.now();
      await this.busy(target, now, now + 3_600_000);
      return { ok: true, detail: `Google Calendar ${target.calendarId} is readable` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  close(): void {}

  private async freeBusy(target: CalendarTarget, from: number, to: number): Promise<Interval[]> {
    const body = { timeMin: iso(from), timeMax: iso(to), timeZone: target.timezone, items: [{ id: target.calendarId }] };
    const reply = await this.call(`${this.apiBase}/freeBusy`, body, { calendarId: target.calendarId, write: false, hide: [] });
    return readBusy(reply.data, target.calendarId);
  }

  private async call(url: string, body: unknown, info: CallInfo): Promise<Reply> {
    const payload = JSON.stringify(body);
    const tokens = [await this.auth.token()];
    let reply = await this.post(url, payload, tokens[0], info);
    if (reply.status === 401) {
      // Revoked or expired earlier than announced: nothing was processed, so sign in again and send the same request once more.
      this.auth.invalidate();
      tokens.push(await this.auth.token());
      reply = await this.post(url, payload, tokens[1], info);
    }
    if ((reply.status >= 200 && reply.status < 300) || info.accept?.includes(reply.status)) return reply;
    throw httpFailure(reply.status, reply.data, info, [...tokens, ...info.hide]);
  }

  private async post(url: string, payload: string, token: string, info: CallInfo): Promise<Reply> {
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { status: response.status, data: parseJson(await response.text()) };
    } catch (error) {
      const unclear = info.write ? "; the event may or may not have been created" : "";
      throw new CalendarError(`cannot reach Google Calendar (${networkProblem(error, this.timeoutMs)})${unclear}`, "unavailable", !info.write);
    }
  }
}

export function createGoogleCalendar(options: GoogleCalendarSetup): GoogleCalendar {
  const json = options.serviceAccountJson?.trim();
  const { oauth } = options;
  const oauthGiven = oauth !== undefined && Boolean(oauth.clientId || oauth.clientSecret || oauth.refreshToken);
  if (json && oauthGiven) throw new Error("Google Calendar is configured twice: give either a service account key or OAuth credentials, not both");
  const tokenOptions: TokenOptions = { tokenUrl: options.tokenUrl, timeoutMs: options.timeoutMs, fetch: options.fetch };
  let auth: GoogleAuth;
  if (json) {
    auth = new ServiceAccountAuth(parseServiceAccountKey(json), tokenOptions);
  } else if (oauth && oauthGiven) {
    if (!oauth.clientId || !oauth.clientSecret || !oauth.refreshToken) throw new Error("the Google OAuth credentials need a client id, a client secret and a refresh token");
    auth = new OAuthRefreshAuth(oauth, tokenOptions);
  } else {
    throw new Error("no Google credentials: give a service account key or OAuth credentials (client id, client secret, refresh token)");
  }
  return new GoogleCalendar({ auth, apiBase: options.apiBase, timeoutMs: options.timeoutMs, fetch: options.fetch });
}
