// Operator command line:
//   npm run doctor [-- --send-test you@gmail.com] [--create-test-event]   check the shops file, the Google Calendar, the AI model and the mail login
//   npm run links                                                        print each shop's booking link and a ready-to-paste LINE message
//   npm run secret                                                       print a fresh random secret for APPS_SCRIPT_SECRET
import { randomBytes } from "node:crypto";
import { calendarProblems, createBackends } from "../calendar/factory";
import { buildIcs } from "../calendar/ics";
import type { NewEvent } from "../calendar/source";
import { ConfigError, isEmail, loadConfig, type Config } from "../core/config";
import { createOutboundFetch, describeProxy } from "../core/net";
import { loadShops, serviceName, servicePrice, shopName, ShopsError } from "../core/shops";
import { addDays, localNow, zonedInstant } from "../core/time";
import type { BookingDetails, ShopInfo } from "../core/types";
import { calendarEventId } from "../core/util";
import { composeCustomerInvite } from "../mail/invite";
import { explainMailError } from "../mail/mailer";
import { calendarFileNote, ownerInviteNotes } from "../mail/service";

const ok = (message: string): void => console.log(`  \x1b[32m✓\x1b[0m ${message}`);
const warn = (message: string): void => console.log(`  \x1b[33m!\x1b[0m ${message}`);
const bad = (message: string): void => console.log(`  \x1b[31m✗\x1b[0m ${message}`);

function load(): { config: Config; shops: ShopInfo[]; source: string } | undefined {
  try {
    const config = loadConfig();
    const { shops, source } = loadShops(config.shopsFile, config.shopsJson);
    return { config, shops, source };
  } catch (error) {
    if (!(error instanceof ConfigError || error instanceof ShopsError)) throw error;
    console.log("Configuration\n");
    for (const problem of error.problems) bad(problem);
    return undefined;
  }
}

async function doctor(argv: string[]): Promise<number> {
  const loaded = load();
  if (!loaded) return 1;
  const { config, shops, source } = loaded;
  let failures = 0;

  console.log("\nShops");
  ok(`${shops.length} shop${shops.length === 1 ? "" : "s"} from ${source}`);
  for (const shop of shops) ok(`${shop.name}: ${config.publicOrigin}/s/${shop.id} (${shop.services.length} services, calendar ${shop.calendarId})`);

  console.log("\nGoogle Calendar");
  if (config.proxy) ok(`calls to Google and the AI model go through the proxy ${describeProxy(config.proxy)} (from HTTPS_PROXY / HTTP_PROXY)`);
  const outbound = createOutboundFetch(config.proxy);
  const { calendar, mailer, ownerEmail } = createBackends(config, shops);
  if (calendar.kind === "demo") warn("demo calendar: bookings are NOT written to Google Calendar. Set APPS_SCRIPT_URL and APPS_SCRIPT_SECRET (see README) to use your real calendar.");
  for (const shop of shops) {
    const target = { shopId: shop.id, calendarId: shop.calendarId, timezone: shop.timezone };
    const ping = await calendar.ping(target);
    if (ping.ok) ok(`${shop.id}: ${ping.detail}`);
    else {
      failures += 1;
      bad(`${shop.id}: ${ping.detail}`);
      if (/cannot reach/i.test(ping.detail)) {
        warn(
          config.proxy
            ? `check that the proxy ${describeProxy(config.proxy)} lets script.google.com and script.googleusercontent.com through (ask whoever runs the network if it does not)`
            : "if this computer reaches the internet through a company proxy, put its address in .env as HTTPS_PROXY=http://host:port and run this again",
        );
      }
    }
  }
  for (const problem of calendarProblems(config, shops)) {
    failures += 1;
    bad(problem);
  }

  // Two days ahead at 03:00 in the first shop's time zone: out of the way of real bookings, and easy to find and delete.
  const testStart = (): { date: string; start: number } | undefined => {
    const shop = shops[0]!;
    const date = addDays(localNow(shop.timezone).date, 2);
    const start = zonedInstant(shop.timezone, date, 180);
    return start === null ? undefined : { date, start };
  };

  // A 15-minute event at that time, to look at in the calendar. With a guest, Google Calendar e-mails that address its invitation.
  const writeTestEvent = async (guest?: string): Promise<void> => {
    const shop = shops[0]!;
    const when = testStart();
    if (!when) return bad("could not work out a test time");
    const { date, start } = when;
    const event: NewEvent = {
      id: calendarEventId(shop.id, `TEST-${randomBytes(3).toString("hex")}`),
      summary: "[測試] AI 預約助理連線測試 / connection test (safe to delete)",
      description: "Created by `npm run doctor`. You can delete this event.",
      start,
      end: start + 15 * 60_000,
      timeZone: shop.timezone,
      ...(guest ? { attendees: [{ email: guest, name: "Test Customer" }] } : {}),
    };
    try {
      const created = await calendar.createEvent({ shopId: shop.id, calendarId: shop.calendarId, timezone: shop.timezone }, event);
      ok(`created a test event on ${date} 03:00 in ${shop.id}'s calendar${guest ? `, with ${guest} as the guest: Google Calendar e-mails that address an invitation (look in the inbox and the spam folder)` : ""}${created.link ? `: ${created.link}` : ""} (delete it when you have seen it)`);
    } catch (error) {
      failures += 1;
      bad(`could not write to ${shop.id}'s calendar: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (argv.includes("--create-test-event")) await writeTestEvent();
  console.log("\nAI model");
  if (!config.llm.enabled) warn("not configured: the chat runs in guided mode. Set LLM_API_KEY and LLM_MODEL to use an AI model.");
  else {
    try {
      const response = await outbound(`${config.llm.baseUrl}/models`, {
        headers: config.llm.apiKey ? { authorization: `Bearer ${config.llm.apiKey}`, "api-key": config.llm.apiKey } : {},
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401 || response.status === 403) {
        failures += 1;
        bad(`${config.llm.baseUrl} rejected the API key (HTTP ${response.status})`);
      } else if (!response.ok) warn(`${config.llm.baseUrl}/models answered HTTP ${response.status}; this is normal for some providers. The first chat message will tell.`);
      else ok(`${config.llm.baseUrl} reachable, model "${config.llm.model}" configured`);
    } catch (error) {
      failures += 1;
      bad(`cannot reach ${config.llm.baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log("\nE-mail");
  try {
    await mailer.verify();
    if (mailer.mode === "smtp") ok(`logged in to ${config.mail.host}:${config.mail.port} as ${config.mail.user}: calendar invites are sent from that Gmail account`);
    else if (mailer.mode === "script") {
      ok(`the shop's notice goes to ${ownerEmail() ?? "your Gmail"} through the Apps Script bridge; each customer gets Google Calendar's own invitation`);
      if (config.invites.ownerEmails.length === 0) ok(`every booking is written to the calendar of ${ownerEmail() ?? "your Google account"}: a phone signed in to that account shows it by itself. If your phone's Calendar app uses another Google account, set OWNER_CALENDAR_EMAIL to it`);
      for (const note of ownerInviteNotes(shops, config.invites.ownerEmails, ownerEmail())) (note.warn ? warn : ok)(note.text);
      const file = calendarFileNote(mailer.carriesCalendarFile?.() === true, config.invites.reminderMinutes);
      (file.warn ? warn : ok)(file.text);
    }
    else warn(`demo mode: invites are saved as .eml files in ${config.mail.outboxDir}. Set APPS_SCRIPT_URL (recommended), or SMTP_USER and SMTP_PASS (a Gmail app password), to send real e-mail.`);
  } catch (error) {
    failures += 1;
    bad(explainMailError(error));
  }

  const testIndex = argv.indexOf("--send-test");
  if (testIndex >= 0) {
    const to = argv[testIndex + 1] ?? "";
    console.log("\nTest invite");
    if (!isEmail(to)) {
      failures += 1;
      bad("usage: npm run doctor -- --send-test you@gmail.com");
    } else if (calendar.kind === "script") {
      // The customer's invitation is Google Calendar's own: a test event with this address as the guest shows it end to end.
      await writeTestEvent(to);
      const owner = ownerEmail();
      if (owner) {
        try {
          // With a script that can attach it, the test notice carries a sample booking.ics: the phone side can be tried without a customer.
          const when = mailer.carriesCalendarFile?.() ? testStart() : undefined;
          const sample = when
            ? buildIcs({
                method: "PUBLISH",
                uid: `TEST-${randomBytes(3).toString("hex")}@${config.invites.uidDomain}`,
                sequence: 0,
                start: new Date(when.start),
                end: new Date(when.start + 15 * 60_000),
                stamp: new Date(),
                summary: "[測試] AI 預約助理 / test booking (safe to delete)",
                description: "Created by `npm run doctor`. You can delete this event.",
                reminderMinutes: config.invites.reminderMinutes,
              })
            : undefined;
          await mailer.send({
            fromName: "AI 預約助理",
            fromEmail: owner,
            to: owner,
            subject: "[測試] AI 預約助理通知 / test notice",
            text: `This is a test of the notice you receive for every booking.${sample ? " The attached booking.ics is a sample booking (a test event two days from now at 03:00): open it on your phone and choose Add to calendar to see how the file of every booking works, then delete the test event." : ""}`,
            html: `<p>This is a test of the notice you receive for every booking. 這是每筆預約通知信的測試。</p>${sample ? "<p>The attached booking.ics is a sample booking (a test event two days from now at 03:00): open it on your phone and choose <b>Add to calendar</b>, then delete the test event. 附件 booking.ics 是範例預約：用手機開啟並選「加入行事曆」，確認後請刪除這個測試行程。</p>" : ""}`,
            ...(sample ? { ics: { method: "PUBLISH" as const, content: sample } } : {}),
          });
          ok(`sent a test notice to ${owner}${sample ? ", with a sample booking.ics: open it on your phone and add it to the calendar to see how every booking's file works" : ""}`);
        } catch (error) {
          failures += 1;
          bad(explainMailError(error));
        }
      }
    } else {
      const shop = shops[0]!;
      const service = shop.services[0]!;
      const lang = shop.language;
      const booking: BookingDetails = {
        code: `TEST-${randomBytes(3).toString("hex").toUpperCase()}`,
        shopId: shop.id,
        shopName: shopName(shop, lang),
        shopPhone: shop.phone,
        address: shop.address,
        timezone: shop.timezone,
        serviceId: service.id,
        serviceName: serviceName(service, lang),
        durationMinutes: service.durationMinutes,
        price: servicePrice(service, lang),
        date: addDays(localNow(shop.timezone).date, 1),
        time: "15:00",
        lang,
      };
      try {
        const receipt = await mailer.send(composeCustomerInvite(booking, { email: to, name: "Test Customer" }, { config, now: new Date() }));
        ok(receipt.file ? `saved ${receipt.file}` : `sent to ${to}: open it on your phone and check that tomorrow 15:00 appears in your calendar`);
      } catch (error) {
        failures += 1;
        bad(explainMailError(error));
      }
    }
  }
  calendar.close();
  mailer.close();
  console.log(failures ? `\n${failures} problem${failures === 1 ? "" : "s"} found.\n` : "\nAll good.\n");
  return failures ? 1 : 0;
}

function links(): number {
  const loaded = load();
  if (!loaded) return 1;
  const { config, shops } = loaded;
  for (const shop of shops) {
    const link = `${config.publicOrigin}/s/${shop.id}`;
    console.log(`\n${shop.name}  (${shop.id})`);
    console.log(`  Booking link:  ${link}`);
    console.log(`  Opens in the phone's own browser when tapped in LINE:  ${link}?openExternalBrowser=1`);
    console.log("  Paste this into a LINE message, greeting or auto-reply:\n");
    const lines =
      shop.language === "zh-TW"
        ? [`歡迎預約「${shop.name}」！`, "點下方連結，用 AI 預約助理選擇服務與時間，依店家行事曆即時查詢空檔：", link]
        : [`Welcome to ${shopName(shop, "en")}!`, "Tap the link to book with our AI assistant: it checks our calendar for free times.", link];
    for (const line of lines) console.log(`    ${line}`);
  }
  if (isLocal(config.publicOrigin)) console.log("\n  Note: PUBLIC_BASE_URL is a local address. Customers can only open the link once the server is reachable on a public https address (see the README).");
  console.log();
  return 0;
}

const isLocal = (origin: string): boolean => /^https?:\/\/(localhost|127\.|\[::1\])/.test(origin);

const [command, ...rest] = process.argv.slice(2);
if (command === "doctor") process.exit(await doctor(rest));
if (command === "links") process.exit(links());
if (command === "secret") {
  console.log(randomBytes(24).toString("base64url"));
  process.exit(0);
}
console.log("usage: npm run doctor [-- --send-test you@gmail.com] [--create-test-event]\n       npm run links\n       npm run secret");
process.exit(command ? 2 : 0);
