import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dateProblem, freeStarts, nearestSlots, spread, suggestDays } from "../core/availability";
import { ConfigError, detectHost, hostNameOf, isEmail, isLoopbackHost, loadConfig } from "../core/config";
import { Ledger } from "../core/ledger";
import { describeHours, loadShops, parseShops, sampleShops, SAMPLE_SHOPS, ShopsError } from "../core/shops";
import { addDays, addToHm, dayStart, formatClock, formatDate, isValidDate, localNow, parseHm, weekdayOf, zonedInstant } from "../core/time";
import { calendarEventId, maskEmail, maskPhone, newBookingCode, normalizePhone } from "../core/util";
import { at, makeShops, NOW, TODAY, TOMORROW, TZ } from "./helpers";

const nowMs = NOW.getTime();

// ---------- time ----------

test("time: Chinese and English date and clock labels", () => {
  assert.equal(formatDate("2026-12-04", "zh-TW"), "12/4（週五）");
  assert.equal(formatDate("2026-12-04", "zh-TW", false), "2026 年 12 月 4 日（週五）");
  assert.equal(formatDate("2026-12-04", "en"), "Fri 4 Dec");
  assert.equal(formatDate("2026-12-04", "en", false), "Friday 4 December 2026");
  assert.equal(formatClock("19:05", "zh-TW"), "19:05");
  assert.equal(formatClock("19:05", "en"), "7:05 PM");
  assert.equal(formatClock("00:00", "en"), "12:00 AM");
  assert.equal(formatClock("12:30", "en"), "12:30 PM");
});

test("time: day arithmetic, weekdays and the start of a local day", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(weekdayOf("2026-12-01"), 2); // Tuesday
  assert.equal(addToHm("17:30", 60), "18:30");
  assert.equal(addToHm("23:30", 60), "00:30");
  assert.equal(dayStart(TZ, "2026-12-02"), Date.UTC(2026, 11, 1, 16, 0)); // Taipei is UTC+8 all year
  assert.deepEqual(localNow(TZ, NOW), { date: TODAY, minutes: 13 * 60 + 13 });
  assert.equal(zonedInstant("America/Los_Angeles", "2026-03-08", 2 * 60 + 30), null, "02:30 does not exist when the clocks go forward");
  assert.ok(isValidDate("2028-02-29") && !isValidDate("2026-02-29"));
  assert.equal(parseHm("24:00"), null);
});

// ---------- shops ----------

test("shops: the built-in sample parses and matches config/shops.example.json", () => {
  const [shop] = sampleShops();
  assert.equal(shop!.id, "morning-light");
  assert.equal(shop!.timezone, "Asia/Taipei");
  assert.deepEqual(
    shop!.services.map((s) => [s.id, s.durationMinutes]),
    [
      ["cut", 60],
      ["color", 120],
      ["treatment", 45],
      ["perm", 150],
    ],
  );
  assert.ok(shop!.hours.every((ranges) => ranges.length === 1 && ranges[0]!.open === 600 && ranges[0]!.close === 1200));
  assert.deepEqual(parseShops(JSON.parse(readFileSync("config/shops.example.json", "utf8"))), sampleShops());
  assert.deepEqual(loadShops(undefined).shops, sampleShops());
});

test("shops: every problem is reported at once", () => {
  const bad = {
    shops: [
      { id: "Bad Id", name: "", timezone: "Mars/Base", services: [{ id: "a", name: "A", durationMinutes: 2 }], hours: { mon: ["19:00-10:00"], xyz: [] }, notifyEmail: "nope", slotStepMinutes: 1 },
      { id: "ok-shop", name: "OK", timezone: "Asia/Taipei", services: [{ id: "x", name: "X", durationMinutes: 30 }, { id: "x", name: "Y", durationMinutes: 30 }], hours: { default: ["09:00-12:00", "11:00-13:00"] } },
    ],
  };
  try {
    parseShops(bad, "test");
    assert.fail("should have thrown");
  } catch (error) {
    assert.ok(error instanceof ShopsError);
    const text = error.problems.join("\n");
    for (const expected of ["id", "name is required", "time zone", "durationMinutes", "invalid range", "not a day", "notifyEmail", "slotStepMinutes", "used twice", "overlapping"]) assert.ok(text.includes(expected), `missing "${expected}" in:\n${text}`);
  }
  assert.throws(() => parseShops({ shops: [] }), ShopsError);
});

test("shops: opening hours are described in both languages", () => {
  const [open] = makeShops();
  assert.equal(describeHours(open!, "zh-TW"), "週一至週日 10:00–20:00");
  assert.equal(describeHours(open!, "en"), "Mon–Sun 10:00–20:00");
  const [lunch] = makeShops((s) => (s.hours = { default: ["10:00-13:00", "14:00-19:00"], mon: [] }));
  assert.equal(describeHours(lunch!, "zh-TW"), "週二至週日 10:00–13:00, 14:00–19:00；週一公休");
  assert.equal(describeHours(lunch!, "en"), "Tue–Sun 10:00–13:00, 14:00–19:00; closed Mon");
});

test("shops: a shops file is read, a missing one is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "shops-"));
  const file = join(dir, "shops.json");
  writeFileSync(file, JSON.stringify(SAMPLE_SHOPS));
  assert.equal(loadShops(file).shops[0]!.id, "morning-light");
  assert.throws(() => loadShops(join(dir, "missing.json")), ShopsError);
  writeFileSync(file, "{ not json");
  assert.throws(() => loadShops(file), ShopsError);
});

// ---------- availability ----------

const [shop] = makeShops();
const service = (id: string) => shop!.services.find((s) => s.id === id)!;

test("availability: dates that cannot be booked say why", () => {
  assert.equal(dateProblem(shop!, TODAY, TODAY), undefined);
  assert.deepEqual(dateProblem(shop!, "2026-11-30", TODAY), { code: "past" });
  assert.deepEqual(dateProblem(shop!, "2026-02-30", TODAY), { code: "invalid" });
  assert.equal(dateProblem(shop!, "2026-12-31", TODAY), undefined, "30 days ahead is still open");
  assert.deepEqual(dateProblem(shop!, "2027-01-01", TODAY), { code: "too_far", last: "2026-12-31" });
  const [closed] = makeShops((s) => {
    s.closedDates = ["2026-12-25"];
    s.hours = { default: ["10:00-20:00"], sun: [] };
  });
  assert.deepEqual(dateProblem(closed!, "2026-12-25", TODAY), { code: "closed" });
  assert.deepEqual(dateProblem(closed!, "2026-12-06", TODAY), { code: "closed" }, "a Sunday");
});

test("availability: start times follow the opening hours, the grid and the service length", () => {
  const cut = freeStarts(shop!, service("cut"), TOMORROW, [], nowMs);
  assert.equal(cut[0], "10:00");
  assert.equal(cut.at(-1), "19:00", "a 60-minute cut must end by 20:00");
  assert.equal(cut.length, 19);
  assert.equal(freeStarts(shop!, service("perm"), TOMORROW, [], nowMs).at(-1), "17:30", "a 150-minute perm must end by 20:00");
  assert.ok(freeStarts(shop!, service("treatment"), TOMORROW, [], nowMs).includes("19:00"));
});

test("availability: busy blocks remove every start that would overlap them", () => {
  const busy = [{ start: at(TOMORROW, "14:00"), end: at(TOMORROW, "17:00") }];
  const cut = freeStarts(shop!, service("cut"), TOMORROW, busy, nowMs);
  assert.ok(cut.includes("13:00"), "ends exactly when the block starts");
  assert.ok(!cut.includes("13:30") && !cut.includes("14:00") && !cut.includes("16:30"));
  assert.ok(cut.includes("17:00"), "starts exactly when the block ends");
  const perm = freeStarts(shop!, service("perm"), TOMORROW, busy, nowMs);
  assert.ok(perm.includes("11:30"), "11:30 + 150 minutes ends exactly at 14:00");
  assert.ok(perm.includes("10:00") && !perm.includes("12:00") && !perm.includes("14:00") && perm.includes("17:00"));
});

test("availability: the shop's buffer is kept on both sides", () => {
  const [buffered] = makeShops((s) => (s.bufferMinutes = 15));
  const busy = [{ start: at(TOMORROW, "14:00"), end: at(TOMORROW, "17:00") }];
  const cut = freeStarts(buffered!, service("cut"), TOMORROW, busy, nowMs);
  assert.ok(cut.includes("12:30") && !cut.includes("13:00"), "13:00-14:00 would leave no gap before 14:00");
  assert.ok(!cut.includes("17:00") && cut.includes("17:30"));
});

test("availability: the minimum notice hides today's early slots", () => {
  assert.equal(freeStarts(shop!, service("cut"), TODAY, [], nowMs)[0], "15:30", "13:13 + 2 hours = 15:13, the next grid time is 15:30");
  const [noNotice] = makeShops((s) => (s.minNoticeMinutes = 0));
  assert.equal(freeStarts(noNotice!, service("cut"), TODAY, [], nowMs)[0], "13:30");
});

test("availability: split opening hours and a closed weekday", () => {
  const [split] = makeShops((s) => (s.hours = { default: ["10:00-13:00", "14:00-19:00"], wed: [] }));
  assert.deepEqual(freeStarts(split!, service("cut"), "2026-12-03", [], nowMs).slice(0, 6), ["10:00", "10:30", "11:00", "11:30", "12:00", "14:00"]);
  assert.deepEqual(freeStarts(split!, service("cut"), TOMORROW, [], nowMs), [], "Wednesday is closed");
});

test("availability: nearest times, spread and suggested days", () => {
  assert.deepEqual(nearestSlots(["10:00", "11:00", "12:00", "15:00", "18:00"], "14:30", 2), ["12:00", "15:00"]);
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6, 7, 8, 9], 3), [1, 5, 9]);
  const fullTomorrow = [{ start: at(TOMORROW, "10:00"), end: at(TOMORROW, "20:00") }];
  const days = suggestDays(shop!, service("cut"), TOMORROW, TODAY, fullTomorrow, nowMs, { preferred: "15:00" });
  assert.deepEqual(
    days.map((d) => d.date),
    ["2026-12-03", "2026-12-04", "2026-12-05"],
  );
  assert.deepEqual(days[0]!.slots, ["14:30", "15:00", "15:30"]);
  assert.equal(suggestDays(shop!, service("cut"), TOMORROW, TODAY, [], nowMs, { days: 1 }).length, 1);
  assert.deepEqual(suggestDays(shop!, service("cut"), TOMORROW, TODAY, [{ start: 0, end: Number.MAX_SAFE_INTEGER }], nowMs), [], "nothing free anywhere");
});

// ---------- ledger ----------

const claim = (over: Partial<Parameters<Ledger["reserve"]>[0]> = {}) => ({ code: "BK-AAAAAA", proposalId: "prp_1", shopId: "s", serviceId: "cut", startMs: at(TOMORROW, "15:00"), endMs: at(TOMORROW, "16:00"), ...over });
const opts = { nowMs, holdMs: 15 * 60_000, bufferMs: 0 };

test("ledger: a slot can be taken once; the same proposal gets its own booking back", () => {
  const ledger = new Ledger(":memory:");
  const first = ledger.reserve(claim(), opts);
  assert.equal(first.outcome, "reserved");
  assert.equal(ledger.reserve(claim(), opts).outcome, "existing", "same proposal id");
  assert.equal(ledger.reserve(claim({ code: "BK-BBBBBB", proposalId: "prp_2", startMs: at(TOMORROW, "15:30"), endMs: at(TOMORROW, "16:30") }), opts).outcome, "conflict", "overlap");
  assert.equal(ledger.reserve(claim({ code: "BK-CCCCCC", proposalId: "prp_3", startMs: at(TOMORROW, "16:00"), endMs: at(TOMORROW, "17:00") }), opts).outcome, "reserved", "back to back is fine");
  assert.equal(ledger.reserve(claim({ code: "BK-DDDDDD", proposalId: "prp_4", shopId: "other" }), opts).outcome, "reserved", "another shop");
  assert.equal(ledger.reserve(claim({ code: "BK-EEEEEE", proposalId: "prp_5", startMs: at(TOMORROW, "17:10"), endMs: at(TOMORROW, "18:00") }), { ...opts, bufferMs: 15 * 60_000 }).outcome, "conflict", "inside the buffer after 17:00");
});

test("ledger: pending holds expire, confirmed bookings and failures behave", () => {
  const ledger = new Ledger(":memory:");
  ledger.reserve(claim(), opts);
  const later = { ...opts, nowMs: nowMs + 16 * 60_000 };
  assert.deepEqual(ledger.busyFor("s", 0, Number.MAX_SAFE_INTEGER, nowMs, opts.holdMs).length, 1);
  assert.equal(ledger.busyFor("s", 0, Number.MAX_SAFE_INTEGER, later.nowMs, opts.holdMs).length, 0, "an unfinished booking lets go of its slot");
  assert.equal(ledger.reserve(claim({ code: "BK-NEWNEW", proposalId: "prp_x" }), later).outcome, "reserved");

  const confirmed = new Ledger(":memory:");
  confirmed.reserve(claim(), opts);
  confirmed.markConfirmed("BK-AAAAAA", "evt1", nowMs);
  assert.equal(confirmed.busyFor("s", 0, Number.MAX_SAFE_INTEGER, later.nowMs, opts.holdMs).length, 1, "confirmed stays");
  assert.equal(confirmed.bookingByCode("BK-AAAAAA")?.event_id, "evt1");

  const failed = new Ledger(":memory:");
  failed.reserve(claim(), opts);
  failed.markFailed("BK-AAAAAA", nowMs);
  assert.equal(failed.busyFor("s", 0, Number.MAX_SAFE_INTEGER, nowMs, opts.holdMs).length, 0);
  const retry = failed.reserve(claim({ code: "BK-ZZZZZZ" }), opts);
  assert.ok(retry.outcome === "reserved" && retry.row.code === "BK-AAAAAA" && retry.row.state === "pending", "a retry of a failed card reuses its booking");
});

test("ledger: an invite e-mail can be claimed once, retried after a failure and never overwritten", () => {
  const ledger = new Ledger(":memory:");
  assert.equal(ledger.claim("BK-1", "customer", NOW).outcome, "claimed");
  assert.equal(ledger.claim("BK-1", "customer", NOW).outcome, "busy");
  ledger.finish("BK-1", "customer", { state: "failed", error: "boom" }, NOW);
  const again = ledger.claim("BK-1", "customer", NOW);
  assert.ok(again.outcome === "claimed" && again.attempts === 2);
  ledger.finish("BK-1", "customer", { state: "sent", recipients: ["a***@x.com"] }, NOW);
  assert.equal(ledger.claim("BK-1", "customer", NOW).outcome, "done");
  assert.equal(ledger.claim("BK-1", "shop", NOW).outcome, "claimed", "the shop's notice is tracked separately");
  assert.equal(ledger.claim("BK-2", "customer", NOW, 1000).outcome, "claimed");
  assert.equal(ledger.claim("BK-2", "customer", new Date(NOW.getTime() + 5000)).outcome, "claimed", "a stuck claim expires");
  ledger.skip("BK-3", "customer", "no address", NOW);
  ledger.skip("BK-3", "customer", "other", NOW);
  assert.equal(ledger.get("BK-3", "customer")?.error, "no address");
});

test("ledger: the signing secret is kept, or taken from the configuration", () => {
  const ledger = new Ledger(":memory:");
  const generated = ledger.secret();
  assert.match(generated, /^[0-9a-f]{64}$/);
  assert.equal(ledger.secret(), generated);
  assert.equal(ledger.secret("configured-secret-1234"), "configured-secret-1234");
});

// ---------- util ----------

test("util: booking codes, event ids and phone numbers", () => {
  const codes = new Set(Array.from({ length: 500 }, newBookingCode));
  assert.equal(codes.size, 500);
  for (const code of codes) assert.match(code, /^BK-[A-HJ-KM-NP-TW-Z2-9]{6}$/);
  const id = calendarEventId("morning-light", "BK-7F3K9Q");
  assert.match(id, /^[a-v0-9]{5,1024}$/, "valid as a Google Calendar event id");
  assert.equal(id, calendarEventId("morning-light", "BK-7F3K9Q"));
  assert.notEqual(id, calendarEventId("other-shop", "BK-7F3K9Q"));
  assert.equal(normalizePhone("0912 345 678", "886"), "+886912345678");
  assert.equal(normalizePhone("+886 912-345-678"), "+886912345678");
  assert.equal(normalizePhone("912345678", "886"), "+886912345678");
  assert.equal(normalizePhone("0912345678"), null, "no country code known");
  assert.equal(normalizePhone("12", "886"), null);
  assert.equal(maskEmail("ada@example.com"), "a***@example.com");
  assert.equal(maskPhone("+886912345678"), "+88•••5678");
});

// ---------- configuration ----------

test("config: with nothing set it runs in demo mode on loopback", () => {
  const c = loadConfig({});
  assert.equal(c.calendar.mode, "demo");
  assert.equal(c.mail.transport, "file");
  assert.equal(c.llm.enabled, false);
  assert.equal(c.port, 8790);
  assert.ok(c.allowedHosts.has("127.0.0.1"));
  assert.equal(c.invites.reminderMinutes, 60);
  assert.equal(c.rateLimit.bookingsPerEmailPerDay, 3);
});

test("config: Google credentials switch the calendar to google; mixing or half-setting them is refused", () => {
  const key = JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n" });
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const file = join(dir, "sa.json");
  writeFileSync(file, key);
  assert.equal(loadConfig({ GOOGLE_SERVICE_ACCOUNT_FILE: file }).calendar.mode, "google");
  assert.equal(loadConfig({ GOOGLE_SERVICE_ACCOUNT_JSON: key }).calendar.google.serviceAccountJson, key);
  assert.equal(loadConfig({ GOOGLE_OAUTH_CLIENT_ID: "a", GOOGLE_OAUTH_CLIENT_SECRET: "b", GOOGLE_OAUTH_REFRESH_TOKEN: "c" }).calendar.google.oauth?.refreshToken, "c");
  assert.equal(loadConfig({ GOOGLE_SERVICE_ACCOUNT_JSON: key, CALENDAR_MODE: "demo" }).calendar.mode, "demo");
  const problems = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
      return "";
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      return error.problems.join("\n");
    }
  };
  assert.match(problems({ GOOGLE_OAUTH_CLIENT_ID: "a" }), /must be set together/);
  assert.match(problems({ GOOGLE_SERVICE_ACCOUNT_JSON: key, GOOGLE_OAUTH_CLIENT_ID: "a", GOOGLE_OAUTH_CLIENT_SECRET: "b", GOOGLE_OAUTH_REFRESH_TOKEN: "c" }), /either a Google service account or OAuth/);
  assert.match(problems({ CALENDAR_MODE: "google" }), /needs GOOGLE_SERVICE_ACCOUNT_FILE/);
  assert.match(problems({ GOOGLE_SERVICE_ACCOUNT_FILE: join(dir, "missing.json") }), /cannot be read/);
});

test("config: production needs the public https address, and refuses test-only settings", () => {
  const problems = (env: Record<string, string>): string => {
    try {
      loadConfig({ NODE_ENV: "production", ...env });
      return "";
    } catch (error) {
      return (error as ConfigError).problems.join("\n");
    }
  };
  assert.match(problems({}), /https/);
  assert.match(problems({ PUBLIC_BASE_URL: "http://book.example.com" }), /https/);
  assert.equal(problems({ PUBLIC_BASE_URL: "https://book.example.com" }), "");
  assert.match(problems({ PUBLIC_BASE_URL: "https://book.example.com", GOOGLE_API_BASE: "http://127.0.0.1:9" }), /tests only/);
  assert.equal(loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://book.example.com" }).allowedHosts.has("127.0.0.1"), false);
});

test("config: a hosting service's own address becomes the public address, so nothing has to be typed before the first deploy", () => {
  assert.deepEqual(detectHost({ RENDER_EXTERNAL_URL: "https://book-abc.onrender.com" }), { name: "Render", url: "https://book-abc.onrender.com" });
  assert.deepEqual(detectHost({ KOYEB_PUBLIC_DOMAIN: "book-me.koyeb.app" }), { name: "Koyeb", url: "https://book-me.koyeb.app" });
  assert.deepEqual(detectHost({ ZEABUR_WEB_URL: "https://book.zeabur.app" }), { name: "Zeabur", url: "https://book.zeabur.app" });
  assert.deepEqual(detectHost({ RAILWAY_PUBLIC_DOMAIN: "book.up.railway.app" }), { name: "Railway", url: "https://book.up.railway.app" });
  assert.deepEqual(detectHost({ SPACE_HOST: "me-book.hf.space" }), { name: "Hugging Face Spaces", url: "https://me-book.hf.space" });
  assert.equal(detectHost({ RENDER_EXTERNAL_URL: "http://plain.example.com" }), undefined, "only https addresses count");
  assert.equal(detectHost({ RENDER_EXTERNAL_URL: "https://x.example.com/path" }), undefined, "an origin only");
  assert.equal(detectHost({}), undefined);
  const c = loadConfig({ RENDER_EXTERNAL_URL: "https://book-abc.onrender.com", PORT: "10000" });
  assert.deepEqual([c.env, c.bind, c.publicOrigin, c.hosted, c.allowedHosts.has("book-abc.onrender.com"), c.allowedHosts.has("127.0.0.1"), c.trustProxyHops], ["production", "0.0.0.0", "https://book-abc.onrender.com", "Render", true, false, 1]);
  assert.equal(loadConfig({}).trustProxyHops, 0, "no proxy is trusted unless one is known to be there");
  // anything the owner sets explicitly still wins
  const own = loadConfig({ RENDER_EXTERNAL_URL: "https://book-abc.onrender.com", PUBLIC_BASE_URL: "https://book.example.com", BIND: "127.0.0.1", TRUST_PROXY_HOPS: "2" });
  assert.deepEqual([own.publicOrigin, own.bind, own.trustProxyHops], ["https://book.example.com", "127.0.0.1", 2]);
});

test("config: the usual mix-ups with the Google settings say what to do", () => {
  const problems = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
      return "";
    } catch (error) {
      return (error as ConfigError).problems.join("\n");
    }
  };
  const secret = "0123456789abcdef0123456789abcdef";
  const url = "https://script.google.com/macros/s/AKfycbxExample123/exec";
  // The Web app URL typed into the first OAuth line: the one thing that makes the OAuth lines "half set" for a bridge user.
  const pasted = problems({ GOOGLE_OAUTH_CLIENT_ID: url, APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: secret });
  assert.match(pasted, /GOOGLE_OAUTH_CLIENT_ID holds an Apps Script Web app URL: that belongs in APPS_SCRIPT_URL/);
  assert.match(pasted, /Leave the three GOOGLE_OAUTH_\.\.\. lines empty/);
  assert.match(problems({ GOOGLE_OAUTH_CLIENT_ID: "a" }), /do not need them with the Apps Script bridge: leave all three empty/);
  assert.match(problems({ APPS_SCRIPT_URL: "https://script.google.com/macros/s/AKfycbxExample123/dev", APPS_SCRIPT_SECRET: secret }), /yours ends in \/dev, the test address: use the one ending in \/exec/);
  assert.match(problems({ APPS_SCRIPT_URL: "script.google.com/macros/s/AKfycbxExample123/exec", APPS_SCRIPT_SECRET: secret }), /it must start with https:\/\//);
  assert.doesNotMatch(problems({ APPS_SCRIPT_URL: "https://evil.example.com/x", APPS_SCRIPT_SECRET: secret }), /ends in \/dev|must start with/, "no hint where none applies");
});

test("config: a company proxy comes from the usual variables, and its password never appears in a message", () => {
  assert.equal(loadConfig({}).proxy, undefined, "no proxy unless one is set");
  const c = loadConfig({ HTTPS_PROXY: "http://user:pw@proxy.corp:8080", HTTP_PROXY: "proxy.corp:3128", NO_PROXY: ".corp,10.0.0.1" });
  assert.deepEqual(c.proxy, { httpsProxy: "http://user:pw@proxy.corp:8080", httpProxy: "http://proxy.corp:3128", noProxy: ".corp,10.0.0.1" }, "an address without a scheme counts as http://, like curl");
  assert.deepEqual(loadConfig({ https_proxy: "http://p.corp:1", no_proxy: "a.corp" }).proxy, { httpsProxy: "http://p.corp:1", httpProxy: undefined, noProxy: "a.corp" }, "lower case works too");
  assert.equal(loadConfig({ HTTPS_PROXY: "http://upper.corp:1", https_proxy: "http://lower.corp:2" }).proxy?.httpsProxy, "http://upper.corp:1", "upper case wins");
  assert.throws(
    () => loadConfig({ HTTPS_PROXY: "socks5://user:secret-pw@proxy.corp:1080" }),
    (error) => error instanceof ConfigError && /HTTPS_PROXY must be the address of an http or https proxy/.test(error.message) && !/secret-pw|proxy\.corp/.test(error.message),
  );
});

test("config: shops can be written into the environment, and the AI has a daily cap", () => {
  const json = JSON.stringify({ shops: [{ id: "x-shop", name: "X", timezone: "Asia/Taipei", services: [{ id: "a", name: "A", durationMinutes: 30 }], hours: { default: ["09:00-17:00"] } }] });
  assert.equal(loadConfig({ SHOPS_JSON: json }).shopsJson, json);
  const loaded = loadShops(undefined, json);
  assert.deepEqual([loaded.shops[0]!.id, loaded.source], ["x-shop", "the SHOPS_JSON setting"]);
  assert.deepEqual(loadShops("config/does-not-matter.json", json).shops.map((s) => s.id), ["x-shop"], "inline wins over a file");
  assert.throws(() => loadShops(undefined, "{nope"), (error) => error instanceof ShopsError && /SHOPS_JSON is not valid JSON/.test(error.message));
  assert.throws(() => loadShops(undefined, '{"shops": []}'), ShopsError);
  assert.equal(loadConfig({}).llm.maxTurnsPerDay, 400);
  assert.equal(loadConfig({ LLM_MAX_TURNS_PER_DAY: "50" }).llm.maxTurnsPerDay, 50);
  assert.throws(() => loadConfig({ LLM_MAX_TURNS_PER_DAY: "0" }), /between 1 and/);
});

test("config: the Apps Script bridge selects its own calendar and mail mode, and is checked", () => {
  const url = "https://script.google.com/macros/s/AKfycbxExample123/exec";
  const secret = "0123456789abcdef0123456789abcdef";
  const c = loadConfig({ APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: secret });
  assert.deepEqual([c.calendar.mode, c.mail.transport, c.calendar.script], ["script", "script", { url, secret, timeoutMs: 25000 }]);
  assert.equal(loadConfig({ APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: secret, SMTP_USER: "bot@gmail.com", SMTP_PASS: "abcd efgh ijkl mnop" }).mail.transport, "smtp", "an SMTP account set on purpose wins for the shop's notice");
  assert.equal(loadConfig({ APPS_SCRIPT_URL: "https://script.google.com/a/macros/shop.example/macros/s/AKfycbxExample123/exec", APPS_SCRIPT_SECRET: secret }).calendar.mode, "script", "a Google Workspace address works too");
  const problems = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
      return "";
    } catch (error) {
      return (error as ConfigError).problems.join("\n");
    }
  };
  assert.match(problems({ APPS_SCRIPT_URL: url }), /must be set together/);
  assert.match(problems({ APPS_SCRIPT_SECRET: secret }), /must be set together/);
  assert.match(problems({ APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: "short" }), /at least 20 characters/);
  assert.match(problems({ APPS_SCRIPT_URL: "https://evil.example.com/macros/s/x/exec", APPS_SCRIPT_SECRET: secret }), /Web app URL that Google shows/);
  assert.match(problems({ APPS_SCRIPT_URL: "https://script.google.com/macros/s/x/dev", APPS_SCRIPT_SECRET: secret }), /Web app URL that Google shows/);
  assert.match(problems({ CALENDAR_MODE: "script" }), /needs APPS_SCRIPT_URL/);
  assert.match(problems({ APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: secret, GOOGLE_SERVICE_ACCOUNT_JSON: "{}" }), /choose one with CALENDAR_MODE/);
  assert.equal(problems({ APPS_SCRIPT_URL: url, APPS_SCRIPT_SECRET: secret, GOOGLE_SERVICE_ACCOUNT_JSON: "{}", CALENDAR_MODE: "script" }), "");
  assert.match(problems({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://book.example.com", APPS_SCRIPT_URL: "http://127.0.0.1:9/macros/s/x/exec", APPS_SCRIPT_SECRET: secret }), /Web app URL that Google shows/, "a local address is for tests, not for production");
  assert.equal(problems({ APPS_SCRIPT_URL: "http://127.0.0.1:9/macros/s/x/exec", APPS_SCRIPT_SECRET: secret }), "");
});

test("config: mail, access code and limits are validated", () => {
  assert.throws(() => loadConfig({ SMTP_USER: "bot@gmail.com" }), /must be set together/);
  assert.throws(() => loadConfig({ ACCESS_CODE: "short" }), /at least 8/);
  assert.throws(() => loadConfig({ RATE_LIMIT_BOOKINGS_PER_DAY: "0" }), /between 1 and/);
  // every number is checked, wherever it is used
  for (const env of [{ REMINDER_MINUTES: "x" }, { TRUST_PROXY_HOPS: "9" }, { SMTP_TIMEOUT_MS: "5" }, { LLM_TIMEOUT_MS: "-1" }, { RATE_LIMIT_CHAT_PER_MINUTE: "abc" }, { CALENDAR_CACHE_SECONDS: "1000" }, { GOOGLE_TIMEOUT_MS: "1" }, { LOG_LEVEL: "loud" }]) {
    assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
  }
  assert.throws(() => loadConfig({ REMINDER_MINUTES: "x", TRUST_PROXY_HOPS: "9" }), (error) => error instanceof ConfigError && error.problems.length === 2, "all problems are reported at once");
  assert.throws(() => loadConfig({ CALENDAR_COPY_TO: "nope" }), /invalid address/);
  const c = loadConfig({ SMTP_USER: "bot@gmail.com", SMTP_PASS: "abcd efgh ijkl mnop", MAIL_FROM: "Morning Light <bot@gmail.com>", LLM_API_KEY: "k", LLM_MODEL: "m" });
  assert.equal(c.mail.transport, "smtp");
  assert.equal(c.mail.pass, "abcdefghijklmnop");
  assert.equal(c.mail.fromName, "Morning Light");
  assert.equal(c.llm.enabled, true);
  assert.equal(isEmail("a@b.co"), true);
  assert.equal(isEmail("a@b"), false);
  assert.equal(hostNameOf("Example.com:8080"), "example.com");
  assert.equal(isLoopbackHost("[::1]:8790"), true);
});
