// Starts the booking server: reads .env settings and the shops file, wires the parts together and shuts down cleanly.
import { fileURLToPath } from "node:url";
import { BookingService } from "../booking/service";
import { calendarProblems, createBackends } from "../calendar/factory";
import { OpenAiCompatibleClient } from "../chat/llm";
import { ChatService } from "../chat/service";
import { ConfigError, isLoopbackHost, loadConfig, type Config } from "../core/config";
import { Ledger } from "../core/ledger";
import { createLogger } from "../core/log";
import { createOutboundFetch, describeProxy } from "../core/net";
import { loadShops, ShopsError } from "../core/shops";
import { maskEmail } from "../core/util";
import { InviteService, calendarFileNote, ownerInviteNotes } from "../mail/service";
import { createApp } from "./http";

let config: Config;
let loaded: ReturnType<typeof loadShops>;
try {
  config = loadConfig();
  loaded = loadShops(config.shopsFile, config.shopsJson);
} catch (error) {
  if (error instanceof ConfigError || error instanceof ShopsError) {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}
const { shops } = loaded;

const log = createLogger({ level: config.log.level, format: config.log.format });
const ledger = new Ledger(config.dbPath);
const signingSecret = ledger.secret(config.signingSecret);
const { calendar, mailer, ownerEmail } = createBackends(config, shops);
const booking = new BookingService({ calendar, ledger, log, cacheMs: config.calendar.cacheMs });
const invites = new InviteService({ config, ledger, mailer, log, calendarIsLive: calendar.kind !== "demo", ownerEmail });
const llm = config.llm.enabled && config.llm.model ? new OpenAiCompatibleClient({ baseUrl: config.llm.baseUrl, apiKey: config.llm.apiKey, model: config.llm.model, timeoutMs: config.llm.timeoutMs, reasoningEffort: config.llm.reasoningEffort }, createOutboundFetch(config.proxy)) : null;
const chat = new ChatService({ config, shops, booking, llm, invites, signingSecret, log });
// The web files sit next to this file (dist/server.mjs, dist/web/), wherever the server is started from.
const server = createApp({ config, chat, shops, booking, mailMode: mailer.mode, signingSecret, log, webRoot: fileURLToPath(new URL("./web", import.meta.url)) });

server.on("error", (error: NodeJS.ErrnoException) => {
  log.error(error.code === "EADDRINUSE" ? `port ${config.port} is already in use: set PORT to another number` : "server error", { error });
  process.exit(1);
});

server.listen(config.port, config.bind, () => {
  log.info("booking server started", {
    shops: loaded.source,
    links: shops.map((s) => `${config.publicOrigin}/s/${s.id}`),
    ...(config.hosted ? { host: config.hosted } : {}),
    ...(config.proxy ? { proxy: `calls to Google and the AI model go through ${describeProxy(config.proxy)}` } : {}),
    ai: llm ? `model ${config.llm.model}` : "guided mode (set LLM_API_KEY and LLM_MODEL to use an AI model)",
    calendar: calendar.kind === "script" ? "Google Calendar, through your Apps Script bridge" : calendar.kind === "google" ? "Google Calendar" : "demo calendar (set APPS_SCRIPT_URL and APPS_SCRIPT_SECRET to use your real Google Calendar)",
    mail: mailer.mode === "smtp" ? `SMTP ${config.mail.host}:${config.mail.port}` : mailer.mode === "script" ? "your Gmail, through the Apps Script bridge" : `demo: .eml files in ${config.mail.outboxDir} (set APPS_SCRIPT_URL, or SMTP_USER and SMTP_PASS, to send real e-mail)`,
  });
  if (!isLoopbackHost(config.bind) && !config.accessCode && !config.hosted) log.warn("listening on the network without ACCESS_CODE: anyone who knows a shop's link can use it (that is what a public booking link is). Put it behind https.");
  for (const problem of calendarProblems(config, shops)) log.warn(problem);
  let calendarFileTold = false;
  for (const shop of shops) {
    void booking.ping(shop).then((p) => {
      if (!p.ok) return log.warn(`the calendar of "${shop.id}" cannot be read: ${p.detail} (run: npm run doctor)`);
      // The account that runs the script, and what its script can do, are known only now that the bridge has answered.
      if (calendar.kind === "script") {
        for (const note of ownerInviteNotes([shop], config.invites.ownerEmails, ownerEmail(), maskEmail)) {
          if (note.warn) log.warn(note.text);
          else log.info(note.text);
        }
        if (!calendarFileTold && mailer.mode === "script") {
          calendarFileTold = true;
          const note = calendarFileNote(mailer.carriesCalendarFile?.() === true, config.invites.reminderMinutes);
          if (note.warn) log.warn(note.text);
          else log.info(note.text);
        }
      }
    });
  }
  if (mailer.mode === "smtp") {
    void mailer.verify().then(
      () => log.info("SMTP login works"),
      (error: unknown) => log.warn(`SMTP login failed: ${error instanceof Error ? error.message : String(error)} (run: npm run doctor)`),
    );
  }
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.closeIdleConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  calendar.close();
  mailer.close();
  ledger.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
