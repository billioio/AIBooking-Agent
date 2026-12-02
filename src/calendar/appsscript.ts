// The shop owner's Google Apps Script as the shop's calendar and mailbox. The owner pastes google-apps-script/Code.gs into
// script.google.com and deploys it as a web app that runs as them: it reads their busy times, writes the booking into their calendar
// (Google itself e-mails the customer the invitation) and e-mails them a notice. No Google Cloud project, no service account, and
// only plain HTTPS, which keeps working where outgoing SMTP is blocked.
//
// Protocol v1: POST text/plain;charset=utf-8 with the JSON { v, secret, action, ...params }. Google answers 302 to a one-time
// script.googleusercontent.com URL, and a GET of that URL returns the script's JSON: { ok: true, owner, version, ... } or
// { ok: false, error, message }. The secret travels only in that first request's body.
import type { Interval } from "../core/types";
import { CalendarError, type CalendarErrorCode, type CalendarSource, type CalendarTarget, type CreatedEvent, type NewEvent } from "./source";

/** The protocol version of this adapter: Code.gs must answer with the same VERSION. */
export const EXPECTED_VERSION = 1;

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 3;
// The script accepts up to 62 days; shorter windows keep each call quick.
const MAX_WINDOW_MS = 31 * 24 * 3_600_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SCRIPT_HOSTS = new Set(["script.google.com", "script.googleusercontent.com"]);
const DEPLOYMENT = String.raw`(?:macros|a/macros/[A-Za-z0-9][A-Za-z0-9.-]*|a/[A-Za-z0-9][A-Za-z0-9.-]*/macros)/s/[A-Za-z0-9_-]+/exec`;
const DEPLOYMENT_URL = new RegExp(`^https://script\\.google\\.com/${DEPLOYMENT}$`);
const LOCAL_URL = new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost)(?::\\d{1,5})?/${DEPLOYMENT}$`);
// Connection trouble that happens before one byte of the request has been sent.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const POST_HEADERS = { "content-type": "text/plain;charset=utf-8", accept: "application/json" };
const GET_HEADERS = { accept: "application/json" };
const REDEPLOY = "Deploy > Manage deployments > Edit > Version: New version > Deploy";

export type BridgeAction = "ping" | "freebusy" | "createEvent" | "sendMail";

export interface AppsScriptOptions {
  /** The web app URL: https://script.google.com/macros/s/<deployment id>/exec (Google Workspace: .../a/macros/<domain>/s/<id>/exec). */
  url: string;
  /** SECRET in Code.gs. */
  secret: string;
  /** For one call, redirects included; default 25000. */
  timeoutMs?: number;
  /** Tests only: also allow http://127.0.0.1 and http://localhost URLs (and redirects to that same address). */
  allowLocalhost?: boolean;
  fetch?: typeof fetch;
}

export interface PingAnswer {
  version: number;
  /** The owner's own e-mail address: the script runs as them. */
  owner?: string;
  calendars: Array<{ id: string; name?: string; timeZone?: string; error?: string }>;
}

interface CallInfo {
  /** A call that writes: what may have happened when its outcome is unclear, for example "the event may or may not have been created". */
  unclear?: string;
  /** Request text (customer data) that must not come back in an error message. */
  hide: readonly string[];
}

interface Reply {
  status: number;
  text: string;
  /** Redirects followed before this answer: more than 0 means the script has already run. */
  followed: number;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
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
  if (Number.isNaN(date.getTime())) throw new CalendarError("a time sent to the Apps Script bridge is not a valid date", "rejected", true);
  return date.toISOString();
}

// What went wrong on the way, without anything from the request.
function networkProblem(error: unknown, timeoutMs: number): { text: string; notSent: boolean } {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return { text: `no answer within ${timeoutMs} ms`, notSent: false };
    if (error.name === "AbortError") return { text: "the request was cancelled", notSent: false };
    const cause: unknown = error.cause;
    if (isRecord(cause) && typeof cause.code === "string") return { text: cause.code, notSent: NOT_SENT.has(cause.code) };
  }
  return { text: "network error", notSent: false };
}

// The script's own explanation helps the operator, but it may repeat what we sent: secrets and customer text never get through.
function explain(message: string, hide: readonly string[]): string {
  let out = message;
  for (const secret of hide) {
    if (secret.length < 4) continue;
    // The same text may come back URL-encoded or JSON-escaped.
    for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) out = out.split(form).join("…");
  }
  out = out.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  return out.length > 260 ? `${out.slice(0, 260)}…` : out;
}

type Page =
  | { kind: "missing-function"; entry: string }
  | { kind: "authorization" }
  | { kind: "unable-to-open" }
  | { kind: "sign-in" }
  | { kind: "other"; title: string };

// Google answers with a web page, not JSON, when the deployment itself is wrong. What the page says tells the operator what to fix.
function describePage(raw: string): Page {
  const missing = /Script function not found: ?(do(?:Get|Post))/i.exec(raw);
  if (missing) return { kind: "missing-function", entry: missing[1] };
  if (/Authorization (?:is )?required|needs? (?:your )?(?:permission|authorization)|requires? (?:your )?(?:permission|authorization)|Review permissions/i.test(raw)) return { kind: "authorization" };
  if (/Sorry, unable to open the file/i.test(raw)) return { kind: "unable-to-open" };
  if (/<title>[^<]*sign[ -]?in/i.test(raw) || /accounts\.google\.com\/(?:v3\/)?(?:signin|ServiceLogin)/i.test(raw)) return { kind: "sign-in" };
  const title = /<title>([^<]{1,80})<\/title>/i.exec(raw)?.[1]?.replace(/\s+/g, " ").trim();
  return { kind: "other", title: title ?? "" };
}

export class AppsScriptClient {
  readonly timeoutMs: number;
  readonly #url: string;
  readonly #where: string;
  readonly #secret: string;
  readonly #fetch: typeof fetch;
  readonly #localOrigin: string | undefined;
  readonly #inflight = new Set<AbortController>();
  #owner: string | undefined;
  #features: ReadonlySet<string> = new Set();

  constructor(options: AppsScriptOptions) {
    const url = typeof options.url === "string" ? options.url.trim() : "";
    const local = options.allowLocalhost === true && LOCAL_URL.test(url);
    if (!local && !DEPLOYMENT_URL.test(url)) {
      throw new Error("the Apps Script web app URL must look like https://script.google.com/macros/s/<deployment id>/exec: copy it from Deploy > Manage deployments (the test URL that ends in /dev does not work)");
    }
    if (typeof options.secret !== "string" || options.secret === "") throw new Error("the Apps Script secret is empty: use the text after SECRET in Code.gs");
    this.#url = url;
    this.#where = `${new URL(url).host} …/exec`;
    this.#secret = options.secret;
    this.#fetch = options.fetch ?? fetch;
    this.#localOrigin = local ? new URL(url).origin : undefined;
    this.timeoutMs = wholeMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  }

  /** The owner's e-mail address, as the script reported it in its latest good answer. */
  ownerEmail(): string | undefined {
    return this.#owner;
  }

  /**
   * Whether the script said, in its latest good answer, that it can do this (see FEATURES in Code.gs). An older Code.gs says nothing,
   * so a new app never asks it for something it does not know: that way an app update and a script update can come in any order.
   */
  supports(feature: string): boolean {
    return this.#features.has(feature);
  }

  /** Cancels the calls that are still waiting for an answer. */
  close(): void {
    for (const controller of this.#inflight) controller.abort();
    this.#inflight.clear();
  }

  async ping(): Promise<PingAnswer> {
    const data = await this.call("ping", {}, { hide: [] });
    const owner = nonEmpty(data.owner);
    const calendars: PingAnswer["calendars"] = [];
    for (const item of Array.isArray(data.calendars) ? (data.calendars as unknown[]) : []) {
      const id = isRecord(item) ? nonEmpty(item.id) : undefined;
      if (!isRecord(item) || id === undefined) continue;
      const name = nonEmpty(item.name);
      const timeZone = nonEmpty(item.timeZone);
      const error = nonEmpty(item.error);
      calendars.push({ id, ...(name ? { name } : {}), ...(timeZone ? { timeZone } : {}), ...(error ? { error } : {}) });
    }
    return { version: EXPECTED_VERSION, ...(owner ? { owner } : {}), calendars };
  }

  /** One request to the script: the answer of an { ok: true } reply. Throws CalendarError. */
  async call(action: BridgeAction, params: Json, info: CallInfo): Promise<Json> {
    const body = JSON.stringify({ v: EXPECTED_VERSION, secret: this.#secret, action, ...params });
    const hide = [this.#secret, ...info.hide];
    const controller = new AbortController();
    this.#inflight.add(controller);
    try {
      // One deadline for the POST and every redirect after it.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);
      return this.#accept(await this.#exchange(body, signal, info), info, hide);
    } finally {
      this.#inflight.delete(controller);
    }
  }

  #problem(message: string, code: CalendarErrorCode, info: CallInfo, provenNotRun = false): CalendarError {
    const definite = provenNotRun || info.unclear === undefined;
    return new CalendarError(definite ? message : `${message}; ${info.unclear}`, code, definite);
  }

  #mayFollow(next: URL): boolean {
    if (next.username !== "" || next.password !== "") return false;
    if (this.#localOrigin !== undefined && next.origin === this.#localOrigin) return true;
    return next.protocol === "https:" && next.port === "" && SCRIPT_HOSTS.has(next.hostname);
  }

  #networkFailure(error: unknown, info: CallInfo, firstRequest: boolean): CalendarError {
    const { text, notSent } = networkProblem(error, this.timeoutMs);
    return this.#problem(`cannot reach the Apps Script web app (${this.#where}): ${text}`, "unavailable", info, firstRequest && notSent);
  }

  async #exchange(body: string, signal: AbortSignal, info: CallInfo): Promise<Reply> {
    let url = this.#url;
    for (let followed = 0; ; followed += 1) {
      const firstRequest = followed === 0;
      let response: Response;
      try {
        // Redirects are followed by hand: only to Google's own hosts, and only with a GET that has no body, so the secret goes nowhere else.
        response = await this.#fetch(url, firstRequest ? { method: "POST", headers: POST_HEADERS, body, redirect: "manual", signal } : { method: "GET", headers: GET_HEADERS, redirect: "manual", signal });
      } catch (error) {
        throw this.#networkFailure(error, info, firstRequest);
      }
      if (!REDIRECTS.has(response.status)) {
        try {
          return { status: response.status, text: await response.text(), followed };
        } catch (error) {
          throw this.#networkFailure(error, info, false);
        }
      }
      void response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      let next: URL | undefined;
      try {
        next = location ? new URL(location, url) : undefined;
      } catch {
        next = undefined;
      }
      if (!next) throw this.#problem(`Google answered HTTP ${response.status} with a redirect that cannot be followed`, "unavailable", info);
      if (next.hostname === "accounts.google.com") throw this.#signIn(info, firstRequest);
      if (!this.#mayFollow(next)) throw this.#problem(`Google redirected to ${next.host || next.protocol}: not followed (only script.google.com and script.googleusercontent.com are)`, "unavailable", info);
      if (followed >= MAX_REDIRECTS) throw this.#problem(`Google redirected more than ${MAX_REDIRECTS} times`, "unavailable", info);
      url = next.href;
    }
  }

  #signIn(info: CallInfo, provenNotRun: boolean): CalendarError {
    return this.#problem(`Google asks for a sign-in: open Deploy > Manage deployments > Edit and set "Who has access" to Anyone, then deploy a New version`, "auth", info, provenNotRun);
  }

  #accept(reply: Reply, info: CallInfo, hide: readonly string[]): Json {
    const data = parseJson(reply.text);
    if (reply.status === 200 && isRecord(data) && typeof data.ok === "boolean") {
      if (!data.ok) throw this.#scriptError(data, info, hide);
      if (data.version !== EXPECTED_VERSION) {
        const found = typeof data.version === "number" ? `version ${data.version}` : "an unknown version";
        throw this.#problem(`the Apps Script bridge runs ${found} of the protocol and this app needs version ${EXPECTED_VERSION}: redeploy the latest Code.gs as a New version (${REDEPLOY})`, "unavailable", info);
      }
      const owner = nonEmpty(data.owner);
      if (owner) this.#owner = owner;
      this.#features = new Set(Array.isArray(data.features) ? (data.features as unknown[]).filter((name): name is string => typeof name === "string") : []);
      return data;
    }
    throw this.#notTheScript(reply, info);
  }

  #scriptError(data: Json, info: CallInfo, hide: readonly string[]): CalendarError {
    const code = typeof data.error === "string" ? data.error : "";
    const said = explain(typeof data.message === "string" ? data.message : "no explanation", hide);
    const message = `the Apps Script bridge answered ${code || "an error"}: ${said}`;
    switch (code) {
      case "unauthorized":
        return new CalendarError(message, "auth", true);
      case "bad_request":
      case "calendar_not_allowed":
      case "recipient_not_allowed":
        return new CalendarError(message, "rejected", true);
      case "not_found":
        return new CalendarError(message, "not_found", true);
      // The script only says quota when it has refused before writing anything.
      case "quota":
        return new CalendarError(message, "unavailable", true);
      default:
        return this.#problem(message, "unavailable", info);
    }
  }

  // Not the script's JSON. A page that comes straight from the web app URL means the script has not run.
  #notTheScript(reply: Reply, info: CallInfo): CalendarError {
    const { status, text, followed } = reply;
    const proven = followed === 0;
    const page = describePage(text);
    switch (page.kind) {
      case "missing-function":
        return this.#problem(`the web app has no ${page.entry} function: paste the complete Code.gs into the project and deploy a New version (${REDEPLOY})`, "unavailable", info, proven);
      case "authorization":
        return this.#problem(`the script has not been given permission yet: open it in the script editor, run authorizeOnce and approve the permissions, then deploy a New version (${REDEPLOY})`, "auth", info, proven);
      case "unable-to-open":
        return this.#problem("Google cannot open the web app: check the URL, and that the deployment still exists (Deploy > Manage deployments)", "not_found", info, proven);
      case "sign-in":
        return this.#signIn(info, proven);
      default:
        break;
    }
    if (proven && (status === 401 || status === 403)) return this.#problem(`Google refused the request (HTTP ${status}): is the web app shared with "Anyone"?`, "auth", info, true);
    if (proven && (status === 404 || status === 410)) return this.#problem(`Google cannot find the web app (HTTP ${status}): check the URL, and that the deployment still exists`, "not_found", info, true);
    const title = page.title ? `, "${explain(page.title, [this.#secret])}"` : "";
    if (status >= 200 && status < 300) return this.#problem(`Google answered with something that is not the script's JSON (HTTP ${status}${title})`, "unavailable", info);
    return this.#problem(`Google Apps Script is not available right now (HTTP ${status}${title})`, "unavailable", info);
  }
}

function readBusy(data: Json): Interval[] {
  const unreadable = () => new CalendarError("the Apps Script bridge answered the free/busy question in a way that cannot be understood", "unavailable", true);
  if (!Array.isArray(data.busy)) throw unreadable();
  const busy: Interval[] = [];
  for (const item of data.busy as unknown[]) {
    const start = isRecord(item) && typeof item.start === "string" ? Date.parse(item.start) : Number.NaN;
    const end = isRecord(item) && typeof item.end === "string" ? Date.parse(item.end) : Number.NaN;
    // A block that cannot be read is an error, not a gap: dropping it would show busy time as free.
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw unreadable();
    if (end > start) busy.push({ start, end });
  }
  return busy;
}

export class AppsScriptCalendar implements CalendarSource {
  readonly kind = "script";
  /** Google Calendar e-mails the attendees its own invitation when the event is created. */
  readonly invitesGuests = true;

  constructor(private readonly client: AppsScriptClient) {}

  ownerEmail(): string | undefined {
    return this.client.ownerEmail();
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
    const attendees = (event.attendees ?? []).map((guest) => ({ email: guest.email, ...(guest.name ? { name: guest.name } : {}) }));
    const params = {
      calendarId: target.calendarId,
      id: event.id,
      summary: event.summary,
      description: event.description,
      ...(event.location ? { location: event.location } : {}),
      start,
      end,
      timeZone: event.timeZone,
      ...(event.extra && Object.keys(event.extra).length > 0 ? { extra: event.extra } : {}),
      ...(attendees.length > 0 ? { attendees } : {}),
    };
    const customerText = [event.summary, ...event.description.split(/\r?\n/), event.description, event.location ?? "", ...Object.values(event.extra ?? {}), ...attendees.flatMap((guest) => [guest.email, guest.name ?? ""])];
    const answer = await this.client.call("createEvent", params, { unclear: "the event may or may not have been created", hide: customerText });
    if (answer.id !== event.id || typeof answer.existed !== "boolean") {
      throw new CalendarError("the Apps Script bridge answered in a way that cannot be understood; the event may or may not have been created", "unavailable", false);
    }
    const link = typeof answer.link === "string" && answer.link.startsWith("https://") ? answer.link : undefined;
    return { id: event.id, ...(link ? { link } : {}), existed: answer.existed, ...(typeof answer.invited === "boolean" ? { invited: answer.invited } : {}) };
  }

  async ping(target: CalendarTarget): Promise<{ ok: boolean; detail: string }> {
    try {
      const answer = await this.client.ping();
      const entry = answer.calendars.find((calendar) => calendar.id === target.calendarId);
      if (!entry) return { ok: false, detail: `the Apps Script bridge does not serve calendar ${target.calendarId}: add it to CALENDAR_IDS in Code.gs and deploy a New version` };
      if (entry.error) return { ok: false, detail: `the Apps Script bridge cannot read calendar ${target.calendarId} (${entry.error}): check the id, and that the owner's Google account can see that calendar` };
      return { ok: true, detail: `Apps Script bridge v${answer.version} as ${answer.owner ?? "an unknown owner"}, calendar ${target.calendarId}${entry.timeZone ? ` (${entry.timeZone})` : ""}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  close(): void {
    this.client.close();
  }

  private async freeBusy(target: CalendarTarget, from: number, to: number): Promise<Interval[]> {
    const answer = await this.client.call("freebusy", { calendarId: target.calendarId, timeMin: iso(from), timeMax: iso(to) }, { hide: [] });
    return readBusy(answer);
  }
}

/** The calendar and the client behind it: the mailer (src/mail/script.ts) shares the client. */
export function createAppsScript(options: AppsScriptOptions): { client: AppsScriptClient; calendar: AppsScriptCalendar } {
  const client = new AppsScriptClient(options);
  return { client, calendar: new AppsScriptCalendar(client) };
}
