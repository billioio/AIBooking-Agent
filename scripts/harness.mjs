// Shared by `npm run integration` and `npm run e2e`: starts the built booking server for real, together with a fake Google Calendar
// (it speaks Google's OAuth and Calendar protocol), a local SMTP sink standing in for Gmail and, when asked, a scripted fake AI model.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { SMTPServer } from "smtp-server";

export const nodeArgs = ["--disable-warning=ExperimentalWarning"];
export const CALENDAR_ID = "shop@group.calendar.google.com";
export const SHOP = "morning-light";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

/** YYYY-MM-DD in Taipei, `days` from today (Taipei is UTC+8 all year). */
export const taipeiDate = (days = 0) => new Date(Date.now() + 8 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
/** The instant a Taipei wall-clock time is. */
export const taipeiMs = (date, hm) => Date.parse(`${date}T${hm}:00+08:00`);

export const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
export async function waitFor(check, what, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Prints "✓ name (ms)" or "✗ name" with the reason, and rethrows. */
export function stepRunner() {
  const results = [];
  const step = async (name, fn) => {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`  \x1b[32m✓\x1b[0m ${name} \x1b[90m(${Date.now() - started} ms)\x1b[0m`);
    } catch (error) {
      results.push({ name, ok: false });
      console.log(`  \x1b[31m✗\x1b[0m ${name}\n    ${String(error.message ?? error).split("\n").join("\n    ")}`);
      throw error;
    }
  };
  return { step, results };
}

export const calendarOf = (mail) => mail.parsed.attachments.find((a) => a.contentType === "text/calendar")?.content.toString("utf8") ?? "";
export const unfold = (ics) => ics.replace(/\r\n /g, "");
export const toOf = (mail) => (Array.isArray(mail.parsed.to) ? mail.parsed.to : [mail.parsed.to]).flatMap((g) => g?.value.map((v) => v.address) ?? []).join(", ");

/**
 * options.decide(messages) -> assistant message: starts a fake OpenAI-compatible model that answers with it.
 * options.env: extra environment for the booking server.
 * options.editShop(shop): changes the example shop before the server reads it (for instance, to give it one service).
 * options.calendar: "google" (default, the fake Google service), "script" (the fake Apps Script web app running the real
 * Code.gs: bookings go to the owner's calendar, Google invites the customer, the notice goes through the script) or "demo".
 */
export async function startStack(options = {}) {
  const out = process.env.BUILD_OUT || "dist";
  if (!existsSync(`${out}/server.mjs`) || !existsSync(`${out}/tests/fakeGoogle.mjs`)) {
    console.error('Run "npm run build" first.');
    process.exit(2);
  }
  const { startFakeGoogle } = await import(new URL(`../${out}/tests/fakeGoogle.mjs`, import.meta.url).href);
  const mode = options.calendar ?? "google";
  const work = mkdtempSync(join(tmpdir(), "booking-stack-"));
  const [appPort, sinkPort, llmPort] = [await freePort(), await freePort(), await freePort()];
  const appBase = `http://127.0.0.1:${appPort}`;

  // The example shop, pointed at the fake Google calendar and with a notification address (through the bridge the owner is told anyway).
  const shops = JSON.parse(readFileSync("config/shops.example.json", "utf8"));
  Object.assign(shops.shops[0], { calendarId: CALENDAR_ID, notifyEmail: "owner@shop.example", ...(options.demoBusy ? {} : { demoBusy: [] }) });
  if (mode === "script") delete shops.shops[0].notifyEmail;
  options.editShop?.(shops.shops[0]);
  const shopsFile = join(work, "shops.json");
  writeFileSync(shopsFile, JSON.stringify(shops));

  const google = mode === "google" ? await startFakeGoogle() : undefined;
  const bridge = mode === "script" ? await (await import(new URL(`../${out}/tests/fakeAppsScript.mjs`, import.meta.url).href)).startFakeAppsScript() : undefined;
  if (bridge) bridge.clock.now = Date.now();

  const mails = [];
  const smtp = new SMTPServer({
    authOptional: true,
    allowInsecureAuth: true,
    disabledCommands: ["STARTTLS"],
    onAuth: (auth, _session, done) => done(null, { user: auth.username }),
    onData(stream, _session, done) {
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => {
        const raw = Buffer.concat(chunks);
        simpleParser(raw).then((parsed) => {
          mails.push({ parsed, raw: raw.toString("utf8") });
          done();
        }, done);
      });
    },
  });
  await new Promise((done) => smtp.listen(sinkPort, "127.0.0.1", done));

  let llm;
  if (options.decide) {
    llm = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: options.decide(body.messages) }] }));
      });
    });
    await new Promise((done) => llm.listen(llmPort, "127.0.0.1", done));
  }

  const log = { chat: "" };
  const child = spawn("node", [...nodeArgs, `${out}/server.mjs`], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "development",
      LOG_LEVEL: "warn",
      PORT: String(appPort),
      PUBLIC_BASE_URL: appBase,
      SHOPS_FILE: shopsFile,
      DB_PATH: join(work, "bookings.db"),
      OUTBOX_DIR: join(work, "outbox"),
      CALENDAR_MODE: mode,
      CALENDAR_CACHE_SECONDS: "0",
      ...(google ? { GOOGLE_SERVICE_ACCOUNT_JSON: google.serviceAccount.json, GOOGLE_API_BASE: google.apiBase, GOOGLE_TOKEN_URL: google.tokenUrl } : {}),
      ...(bridge ? { APPS_SCRIPT_URL: bridge.url, APPS_SCRIPT_SECRET: bridge.secret } : {}),
      ...(mode === "script" ? {} : { SMTP_USER: "bot@gmail.example", SMTP_PASS: "app-password-0000", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sinkPort), SMTP_SECURE: "false" }),
      ...(options.decide ? { LLM_BASE_URL: `http://127.0.0.1:${llmPort}/v1`, LLM_API_KEY: "test-key", LLM_MODEL: "scripted" } : {}),
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (log.chat += d));
  child.stderr.on("data", (d) => (log.chat += d));
  await waitFor(() => fetch(`${appBase}/healthz`).then((r) => r.ok, () => false), "the booking server to start");

  return {
    work,
    appBase,
    google,
    bridge,
    mails,
    logs: log,
    /** Busy time the shop owner entered in Google Calendar by hand. */
    busy: (date, from, to, title = "walk-in") => (bridge ?? google)?.addBusy(CALENDAR_ID, taipeiMs(date, from), taipeiMs(date, to), title),
    events: () => (bridge ? bridge.created(CALENDAR_ID) : (google?.events(CALENDAR_ID) ?? [])),
    post: async (path, body) => {
      const response = await fetch(`${appBase}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    },
    printLogs: () => console.log(`\n--- booking server log ---\n${log.chat.slice(-3000)}`),
    stop: async () => {
      child.kill("SIGTERM");
      await sleep(300);
      llm?.close();
      smtp.close();
      await google?.close();
      await bridge?.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}
