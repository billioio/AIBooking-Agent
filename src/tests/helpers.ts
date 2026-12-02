// Shared test scaffolding: a fake Google Calendar, a local SMTP server standing in for Gmail, a scripted AI model, and the whole
// app on a free port with a fixed clock.
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { simpleParser, type ParsedMail } from "mailparser";
import { SMTPServer } from "smtp-server";
import { BookingService } from "../booking/service";
import { createBackends } from "../calendar/factory";
import type { CalendarSource } from "../calendar/source";
import type { AssistantMessage, ChatMessage, LlmClient, ToolSpec } from "../chat/llm";
import { ChatService } from "../chat/service";
import { loadConfig, type Config } from "../core/config";
import { Ledger } from "../core/ledger";
import { createLogger, type Logger } from "../core/log";
import { parseShops, SAMPLE_SHOPS } from "../core/shops";
import { parseHm, zonedInstant } from "../core/time";
import type { ShopInfo } from "../core/types";
import type { Mailer } from "../mail/mailer";
import { InviteService } from "../mail/service";
import { createApp } from "../server/http";
import { startFakeGoogle, type FakeGoogle } from "./fakeGoogle";
import { FAKE_SECRET, SHOP_CALENDAR, startFakeAppsScript, type FakeAppsScript } from "./fakeAppsScript";

export const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** Tuesday 1 Dec 2026, 13:13 in Taipei: the shop is open (10:00-20:00) and bookings need two hours of notice. */
export const NOW = new Date("2026-12-01T05:13:00Z");
export const TZ = "Asia/Taipei";
export const TODAY = "2026-12-01";
export const TOMORROW = "2026-12-02"; // Wednesday
export const DAY_AFTER = "2026-12-03";
export const CALENDAR_ID = "shop@group.calendar.google.com";

/** The instant a shop-local wall-clock time is. */
export const at = (date: string, hm: string): number => zonedInstant(TZ, date, parseHm(hm)!)!;

/**
 * Code.gs as an owner who has not pasted the newest one still runs it: it does not list what it can do, and it ignores an `ics` it was not
 * built for. The secret and the calendars are set the way the fake sets them for the shipped script.
 */
export function olderScript(): string {
  let source = readFileSync("google-apps-script/Code.gs", "utf8");
  const swap = (from: string | RegExp, to: string): void => {
    const next = source.replace(from, () => to);
    if (next === source) throw new Error(`Code.gs no longer contains ${String(from)}: update olderScript()`);
    source = next;
  };
  swap(/^const SECRET = .*;$/m, `const SECRET = ${JSON.stringify(FAKE_SECRET)};`);
  swap(/^const CALENDAR_IDS = .*;$/m, `const CALENDAR_IDS = ${JSON.stringify(["primary", SHOP_CALENDAR])};`);
  swap(", features: FEATURES", "");
  swap("const ics = readCalendarFile(request.ics);", 'const ics = "";');
  return source;
}

/** The sample shop, pointed at the fake Google calendar, with no demo busy blocks (tests add the busy blocks they need). */
export function makeShops(edit?: (shop: Record<string, unknown>) => void): ShopInfo[] {
  const raw = structuredClone(SAMPLE_SHOPS) as unknown as { shops: Array<Record<string, unknown>> };
  const shop = raw.shops[0]!;
  shop.calendarId = CALENDAR_ID;
  shop.notifyEmail = "owner@shop.example";
  shop.demoBusy = [];
  edit?.(shop);
  return parseShops(raw);
}

// ---------- SMTP sink ----------

export interface SmtpSink {
  port: number;
  messages: ParsedMail[];
  raw: string[];
  logins: Array<{ user: string; pass: string }>;
  /** The next n messages are refused with a temporary error. */
  failNext: number;
  close(): Promise<void>;
}

export async function startSmtpSink(): Promise<SmtpSink> {
  const sink: SmtpSink = { port: 0, messages: [], raw: [], logins: [], failNext: 0, close: async () => undefined };
  const server = new SMTPServer({
    authOptional: true,
    allowInsecureAuth: true,
    disabledCommands: ["STARTTLS"],
    onAuth(auth, _session, callback) {
      sink.logins.push({ user: auth.username ?? "", pass: auth.password ?? "" });
      callback(null, { user: auth.username });
    },
    onData(stream, _session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        void (async () => {
          if (sink.failNext > 0) {
            sink.failNext -= 1;
            return callback(Object.assign(new Error("451 4.3.0 try again later"), { responseCode: 451 }));
          }
          const raw = Buffer.concat(chunks);
          sink.raw.push(raw.toString("utf8"));
          sink.messages.push(await simpleParser(raw));
          callback();
        })();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  sink.port = (server.server.address() as AddressInfo).port;
  sink.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return sink;
}

/** The calendar part (text/calendar) of a received e-mail. */
export const calendarOf = (mail: ParsedMail): string => mail.attachments.find((a) => a.contentType === "text/calendar")?.content.toString("utf8") ?? "";

/** The addresses a received e-mail was sent to. */
export const recipientsOf = (mail: ParsedMail): string[] => {
  const to = mail.to ? (Array.isArray(mail.to) ? mail.to : [mail.to]) : [];
  return to.flatMap((group) => group.value.map((v) => v.address ?? ""));
};

/** The single address a received e-mail was sent to. */
export const toOf = (mail: ParsedMail): string => recipientsOf(mail).join(", ");

// ---------- scripted AI model ----------

export type LlmStep = (messages: ChatMessage[], tools: ToolSpec[]) => AssistantMessage;

/** Plays back one step per model call and remembers every request, so tests can inspect what the model was sent. */
export class ScriptedLlm implements LlmClient {
  readonly requests: ChatMessage[][] = [];
  private index = 0;

  constructor(private readonly steps: LlmStep[]) {}

  async complete(messages: ChatMessage[], tools: ToolSpec[]): Promise<AssistantMessage> {
    this.requests.push(structuredClone(messages));
    const step = this.steps[this.index++];
    if (!step) throw new Error("the scripted model was called more often than expected");
    return step(messages, tools);
  }
}

export const say = (content: string): LlmStep => () => ({ role: "assistant", content });
export const callTools = (...calls: Array<{ name: string; args: Record<string, unknown> }>): LlmStep => () => ({
  role: "assistant",
  content: null,
  tool_calls: calls.map((c, i) => ({ id: `call_${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
});

// ---------- the whole app ----------

export interface TestApp {
  base: string;
  config: Config;
  shops: ShopInfo[];
  shop: ShopInfo;
  chat: ChatService;
  booking: BookingService;
  calendar: CalendarSource;
  /** The fake Google service (calendar "google" only). */
  google?: FakeGoogle;
  /** The fake Apps Script web app that runs the real Code.gs (calendar "script" only). */
  bridge?: FakeAppsScript;
  sink: SmtpSink;
  ledger: Ledger;
  invites: InviteService;
  mailer: Mailer;
  logs: string[];
  log: Logger;
  clock: { now: Date };
  outboxDir: string;
  close(): Promise<void>;
}

export interface AppOptions {
  env?: Record<string, string>;
  llm?: LlmClient | null;
  /** false = no SMTP account: invites are written as .eml files (or, with the "script" calendar, go through the bridge). */
  smtp?: boolean;
  /** "google" (default) talks to the fake Google service; "script" to the fake Apps Script web app; "demo" uses the in-memory demo calendar. */
  calendar?: "google" | "script" | "demo";
  shops?: ShopInfo[];
  /** "script" calendar only: the Code.gs text to run instead of the shipped one (it must already hold the fake's secret and calendars). */
  bridgeSource?: string;
}

export async function makeApp(options: AppOptions = {}): Promise<TestApp> {
  const mode = options.calendar ?? "google";
  const google = mode === "google" ? await startFakeGoogle() : undefined;
  const bridge = mode === "script" ? await startFakeAppsScript(options.bridgeSource === undefined ? {} : { source: options.bridgeSource }) : undefined;
  const sink = await startSmtpSink();
  const port = await freePort();
  const outboxDir = mkdtempSync(join(tmpdir(), "booking-outbox-"));
  const smtp = options.smtp ?? true;
  const config = loadConfig({
    PORT: String(port),
    PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    DB_PATH: ":memory:",
    OUTBOX_DIR: outboxDir,
    SIGNING_SECRET: "test-signing-secret-0123456789",
    LOG_LEVEL: "debug",
    CALENDAR_MODE: mode,
    ...(google ? { GOOGLE_SERVICE_ACCOUNT_JSON: google.serviceAccount.json, GOOGLE_API_BASE: google.apiBase, GOOGLE_TOKEN_URL: google.tokenUrl, GOOGLE_TIMEOUT_MS: "3000" } : {}),
    ...(bridge ? { APPS_SCRIPT_URL: bridge.url, APPS_SCRIPT_SECRET: bridge.secret, APPS_SCRIPT_TIMEOUT_MS: "3000" } : {}),
    ...(smtp ? { SMTP_USER: "bot@gmail.example", SMTP_PASS: "app pass word ok", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sink.port), SMTP_SECURE: "false" } : {}),
    ...options.env,
  });
  const logs: string[] = [];
  const log = createLogger({ level: "debug", format: "json", sink: (line) => logs.push(line) });
  const clock = { now: new Date(NOW) };
  const now = (): Date => clock.now;
  const shops = options.shops ?? makeShops();
  const ledger = new Ledger(config.dbPath);
  const { calendar, mailer, ownerEmail } = createBackends(config, shops, now);
  const booking = new BookingService({ calendar, ledger, log, now, cacheMs: 0 });
  const invites = new InviteService({ config, ledger, mailer, log, now, waitMs: 150, calendarIsLive: calendar.kind !== "demo", ownerEmail });
  const signingSecret = ledger.secret(config.signingSecret);
  const chat = new ChatService({ config, shops, booking, llm: options.llm === undefined ? null : options.llm, invites, signingSecret, log, now });
  const server = createApp({ config, chat, shops, booking, mailMode: mailer.mode, signingSecret, log, webRoot: fileURLToPath(new URL("../web", import.meta.url)), now });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${port}`,
    config,
    shops,
    shop: shops[0]!,
    chat,
    booking,
    calendar,
    google,
    bridge,
    sink,
    ledger,
    invites,
    mailer,
    logs,
    log,
    clock,
    outboxDir,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      calendar.close();
      mailer.close();
      ledger.close();
      await google?.close();
      await bridge?.close();
      await sink.close();
    },
  };
}

// ---------- small HTTP helpers for tests ----------

export async function postJson<T = Record<string, unknown>>(base: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T; headers: Headers }> {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: response.status, data: (await response.json().catch(() => ({}))) as T, headers: response.headers };
}

export const waitFor = async (condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};
