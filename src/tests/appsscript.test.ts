import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { transformSync } from "esbuild";
import { AppsScriptCalendar, AppsScriptClient, EXPECTED_VERSION, createAppsScript, type AppsScriptOptions } from "../calendar/appsscript";
import { CalendarError, type CalendarErrorCode, type CalendarTarget, type NewEvent } from "../calendar/source";
import { explainMailError, type OutgoingMail } from "../mail/mailer";
import { ScriptMailer } from "../mail/script";
import { FAKE_DEPLOYMENT, FAKE_NOW, FAKE_OWNER, FAKE_SECRET, SECRET_PLACEHOLDER, SHOP_CALENDAR, startFakeAppsScript, type FakeAppsScript, type FakeFault } from "./fakeAppsScript";

let fake: FakeAppsScript;
before(async () => {
  fake = await startFakeAppsScript();
});
after(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.reset();
});
afterEach(() => {
  assert.deepEqual(fake.violations, [], "the script or the client broke a rule of the model");
});

type Json = Record<string, unknown>;
/** Code.gs exactly as the owner gets it: the placeholder secret, the calendar "primary". */
const SHIPPED = { secret: null, calendarIds: null } as const;
const SECRET = FAKE_SECRET;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = FAKE_NOW;
const at = (text: string): number => Date.parse(text);
const iso = (ms: number): string => new Date(ms).toISOString();
const primary: CalendarTarget = { shopId: "shop1", calendarId: "primary", timezone: "Asia/Taipei" };
const shopCalendar: CalendarTarget = { shopId: "shop1", calendarId: SHOP_CALENDAR, timezone: "Asia/Taipei" };
const DEC2 = { from: at("2026-12-02T00:00:00+08:00"), to: at("2026-12-03T00:00:00+08:00") };
const ADA = "ada@example.com";
const PRIVATE_TEXT = ["王小明", "BK-1234", "松高路", ADA, "Ada"];

// ---------- talking to the script directly, the way any HTTP client does ----------

/** POST, follow Google's redirect, read the JSON. */
async function bridge(body: unknown, headers: Record<string, string> = { "content-type": "text/plain;charset=utf-8" }): Promise<Json> {
  const response = await fetch(fake.url, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  return (await response.json()) as Json;
}
const call = (action: string, params: Json = {}): Promise<Json> => bridge({ v: 1, secret: fake.secret, action, ...params });

function ok(answer: Json): Json {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.owner, FAKE_OWNER);
  assert.equal(answer.version, 1);
  return answer;
}

function refused(answer: Json, error: string, message?: RegExp): Json {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.equal(answer.error, error, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["error", "message", "ok"], "a refusal is exactly { ok, error, message }");
  assert.equal(typeof answer.message, "string");
  if (message) assert.match(answer.message as string, message);
  assert.ok(!(answer.message as string).includes(fake.secret), "the message shows the secret");
  return answer;
}

const eventParams = (override: Json = {}): Json => ({
  calendarId: "primary",
  id: "bk7q3m2c9d4e8f1a",
  summary: "標準服務｜王小明",
  description: "預約編號：BK-1234\n服務：標準服務（60 分鐘）",
  location: "台北市信義區松高路 1 號",
  start: "2026-12-02T02:00:00.000Z",
  end: "2026-12-02T03:00:00.000Z",
  timeZone: "Asia/Taipei",
  extra: { bookingCode: "BK-1234", shopId: "shop1" },
  ...override,
});

const mailParams = (override: Json = {}): Json => ({ subject: "新預約：王小明", text: "標準服務 12/2 10:00", ...override });
const busyIn = (answer: Json): Array<{ start: string; end: string }> => ok(answer).busy as Array<{ start: string; end: string }>;
const WINDOW = { timeMin: "2026-12-01T00:00:00.000Z", timeMax: "2026-12-31T00:00:00.000Z" };
const freebusy = (override: Json = {}): Promise<Json> => call("freebusy", { calendarId: "primary", ...WINDOW, ...override });
const created = (calendarId = "primary") => fake.created(calendarId);
const usage = (): unknown => (fake.properties.get("usage") === undefined ? undefined : JSON.parse(fake.properties.get("usage") as string));

// ---------- the front door: doGet, the secret, the shape of a request ----------

test("script: doGet says the deployment works and reveals nothing else", async () => {
  const response = await fetch(fake.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  const text = await response.text();
  assert.equal(text, '{"ok":true,"service":"ai-booking-bridge","version":1}');
  for (const secret of [FAKE_OWNER, "primary", SHOP_CALENDAR, SECRET, "calendars", "owner"]) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(fake.calls, [], "doGet touches no calendar, mail or user service");
  assert.deepEqual(fake.logs, ["doGet ok"]);

  // The owner can open the URL before the secret is set.
  fake.configure(SHIPPED);
  assert.equal(await (await fetch(fake.url)).text(), text);
});

test("script: the shipped settings are the documented ones", () => {
  fake.configure(SHIPPED);
  assert.equal(fake.secret, SECRET_PLACEHOLDER);
  assert.deepEqual(fake.script.run("[SECRET, CALENDAR_IDS, EXTRA_RECIPIENTS, MAX_INVITES_PER_DAY, MAX_EVENTS_PER_DAY, VERSION]"), [SECRET_PLACEHOLDER, ["primary"], [], 60, 200, 1]);
  assert.equal(EXPECTED_VERSION, 1);
});

test("script: while SECRET is the placeholder or under 20 characters every action says it is not set", async () => {
  fake.configure(SHIPPED);
  const actions = ["ping", "freebusy", "createEvent", "sendMail", "nonsense"];
  for (const secret of [SECRET_PLACEHOLDER, "another long enough secret text", ""]) {
    for (const action of actions) refused(await bridge({ v: 1, secret, action, ...eventParams() }), "unauthorized", /the secret is not set: replace the text after SECRET/);
  }
  for (const body of ["not json {", "", "[]", JSON.stringify({ v: 1 })]) refused(await bridge(body), "unauthorized", /secret is not set/);
  assert.deepEqual(fake.calls, [], "nothing is touched");

  fake.configure({ secret: "s".repeat(19) });
  const short = refused(await call("ping"), "unauthorized", /secret is not set/);
  assert.ok(!(short.message as string).includes("s".repeat(19)));
  fake.configure({ secret: "s".repeat(20) });
  ok(await call("ping"));
  assert.ok(fake.calls.length > 0);
});

test("script: a wrong secret is unauthorized, and nothing else gets looked at", async () => {
  const wrong: unknown[] = ["wrong", "", `${SECRET}x`, SECRET.slice(0, -1), `X${SECRET.slice(1)}`, `${SECRET.slice(0, -1)}X`, SECRET.toUpperCase(), 12345, null, true, [SECRET], { secret: SECRET }, undefined];
  for (const secret of wrong) {
    for (const action of ["ping", "freebusy", "createEvent", "sendMail", "nonsense"]) {
      refused(await bridge({ v: 99, secret, action, ...eventParams(), ...mailParams() }), "unauthorized", /the secret does not match/);
    }
  }
  assert.deepEqual(fake.calls, [], "no calendar, mail or user service was touched");
  assert.deepEqual([created(), fake.mails], [[], []]);
  assert.ok(fake.logs.every((line) => line === "doPost unauthorized"), "what an unauthenticated caller asks for is never logged");
});

test("script: the secret is compared in full, and without stopping at the first difference", () => {
  const pairs = [["abcdef", "abcdef"], ["Xbcdef", "abcdef"], ["abXdef", "abcdef"], ["abcdeX", "abcdef"], ["abc", "abcdef"], ["abcdef", "abc"], ["", "abcdef"], ["abcdef", ""], ["abcdef", "abcdef\u0000"], ["abc\u0000\u0000\u0000", "abc"]];
  const results = fake.script.run(`(function () {
    const original = String.prototype.charCodeAt;
    let reads = 0;
    String.prototype.charCodeAt = function (index) { reads += 1; return original.call(this, index); };
    const out = ${JSON.stringify(pairs)}.map(function (pair) { reads = 0; const equal = safeEqual(pair[0], pair[1]); return { equal: equal, reads: reads }; });
    String.prototype.charCodeAt = original;
    return out;
  })()`) as Array<{ equal: boolean; reads: number }>;
  assert.deepEqual(results.map((r) => r.equal), [true, false, false, false, false, false, false, false, false, false]);
  const sixLong = results.slice(0, 8).map((r) => r.reads);
  assert.ok(sixLong[0] > 0);
  assert.deepEqual([...new Set(sixLong)], [sixLong[0]], "the same number of characters is read wherever, and whether, the texts differ");
  assert.deepEqual(fake.script.run("[safeEqual('é', 'é'), safeEqual('é', 'e'), safeEqual('你好嗎', '你好嗎'), safeEqual('你好嗎', '你好嘛'), safeEqual(12, '12'), safeEqual(undefined, 'undefined')]"), [true, false, true, false, true, true]);
});

test("script: a request that is not a JSON object is a bad_request that never echoes the body", async () => {
  const secretInside = `{"secret":"${SECRET}", this is not valid`;
  const cases: Array<[string, string]> = [
    ["not json {", "not valid JSON"],
    [secretInside, "not valid JSON"],
    ["", "empty or too large"],
    ["[]", "must be a JSON object"],
    ['"text"', "must be a JSON object"],
    ["123", "must be a JSON object"],
    ["null", "must be a JSON object"],
  ];
  for (const [body, message] of cases) {
    const answer = refused(await bridge(body), "bad_request", new RegExp(message));
    assert.ok(!(answer.message as string).includes("this is not valid"), "the parser's own message quotes the text, which holds the secret");
  }
  // A POST that has no body at all.
  const empty = await fetch(fake.url, { method: "POST" });
  refused((await empty.json()) as Json, "bad_request");
});

test("script: the size limit of a request is 200000 characters", async () => {
  const shell = { v: 1, secret: SECRET, action: "ping", pad: "" };
  const base = JSON.stringify(shell).length;
  ok(await bridge(JSON.stringify({ ...shell, pad: "x".repeat(200_000 - base) })));
  refused(await bridge(JSON.stringify({ ...shell, pad: "x".repeat(200_001 - base) })), "bad_request", /empty or too large/);
});

test("script: the protocol version and the action must be right", async () => {
  for (const v of [0, 2, "1", null, true, [1], undefined]) refused(await bridge({ v, secret: SECRET, action: "ping" }), "bad_request", /protocol version 1/);
  for (const action of [undefined, null, 1, ["ping"], { ping: true }, "PING", "ping ", "", "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "doPost", "authorizeOnce", "delete"]) {
    refused(await bridge({ v: 1, secret: SECRET, action }), "bad_request", /unknown action/);
  }
  assert.deepEqual(fake.calls, []);
  assert.ok(fake.logs.every((line) => line === "doPost bad_request"), "an action the script does not know is not logged");
});

// ---------- ping ----------

test("script ping: lists the calendars of CALENDAR_IDS with their names and time zones", async () => {
  const answer = ok(await call("ping"));
  assert.deepEqual(Object.keys(answer).sort(), ["calendars", "features", "ok", "owner", "version"]);
  assert.deepEqual(answer.features, ["ics"], "what this script can do on top of the protocol: the app only asks for what is listed");
  assert.deepEqual(answer.calendars, [
    { id: "primary", name: FAKE_OWNER, timeZone: "Asia/Taipei" },
    { id: SHOP_CALENDAR, name: "Shop bookings", timeZone: "Asia/Taipei" },
  ]);
  fake.addCalendar(SHOP_CALENDAR, { name: "店面行事曆", timeZone: "Asia/Singapore" });
  assert.deepEqual(ok(await call("ping")).calendars, [
    { id: "primary", name: FAKE_OWNER, timeZone: "Asia/Taipei" },
    { id: SHOP_CALENDAR, name: "店面行事曆", timeZone: "Asia/Singapore" },
  ]);
  fake.addCalendar("primary", { name: "x".repeat(300) });
  const names = (ok(await call("ping")).calendars as Array<{ name: string }>).map((c) => c.name);
  assert.equal(names[0].length, 203, "a long name is cut to 200 characters and an ellipsis");
  fake.configure({ calendarIds: ["primary"] });
  assert.equal((ok(await call("ping")).calendars as unknown[]).length, 1, "only the calendars of CALENDAR_IDS");
});

test("script ping: a calendar that fails is reported by itself, and the others are still listed", async () => {
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com", SHOP_CALENDAR] });
  const answer = ok(await call("ping"));
  assert.deepEqual(answer.calendars, [
    { id: "primary", name: FAKE_OWNER, timeZone: "Asia/Taipei" },
    { id: "ghost@group.calendar.google.com", error: "not_found" },
    { id: SHOP_CALENDAR, name: "Shop bookings", timeZone: "Asia/Taipei" },
  ]);
  fake.configure({ calendarIds: ["primary"] });
  const reasons: Array<[Parameters<FakeAppsScript["failService"]>[0], string]> = [
    [{ on: "Calendar.Events.list", status: 403 }, "unauthorized"],
    [{ on: "Calendar.Events.list", status: 401 }, "unauthorized"],
    [{ on: "Calendar.Events.list", status: 404 }, "not_found"],
    [{ on: "Calendar.Events.list", status: 400 }, "bad_request"],
    [{ on: "Calendar.Events.list", status: 429 }, "quota"],
    [{ on: "Calendar.Events.list", status: 403, reason: "rateLimitExceeded" }, "quota"],
    [{ on: "Calendar.Events.list", plain: "Service invoked too many times: Calendar." }, "quota"],
    [{ on: "Calendar.Events.list", status: 500 }, "internal"],
    [{ on: "Calendar.Events.list", plain: "something odd" }, "internal"],
  ];
  for (const [fault, error] of reasons) {
    fake.failService(fault);
    assert.deepEqual(ok(await call("ping")).calendars, [{ id: "primary", error }], JSON.stringify(fault));
  }
  fake.failService({ on: "Calendar.Events.list", answer: {} });
  assert.deepEqual(ok(await call("ping")).calendars, [{ id: "primary", name: "primary", timeZone: "" }], "no title: the id");
});

// ---------- free/busy ----------

test("script freebusy: only real busy time is listed, in UTC, in order", async () => {
  fake.addBusy("primary", at("2026-12-02T10:00:00Z"), at("2026-12-02T11:00:00Z"));
  fake.addBusy("primary", at("2026-12-02T02:00:00Z"), at("2026-12-02T03:00:00Z"));
  fake.addTransparent("primary", at("2026-12-02T04:00:00Z"), at("2026-12-02T05:00:00Z"));
  fake.addDeclined("primary", at("2026-12-02T06:00:00Z"), at("2026-12-02T07:00:00Z"));
  fake.addCancelled("primary", "cancelled01", at("2026-12-02T08:00:00Z"), at("2026-12-02T09:00:00Z"));
  fake.addEvent("primary", { start: at("2026-12-03T10:00:00Z"), end: at("2026-12-03T11:00:00Z"), status: "tentative" });
  fake.addAllDay("primary", "2026-12-05");
  fake.addAllDay("primary", "2026-12-10", "2026-12-12");
  fake.addBusy("primary", at("2027-01-05T10:00:00Z"), at("2027-01-05T11:00:00Z"));
  fake.addBusy(SHOP_CALENDAR, at("2026-12-02T12:00:00Z"), at("2026-12-02T13:00:00Z"));
  assert.deepEqual(busyIn(await freebusy()), [
    { start: "2026-12-02T02:00:00.000Z", end: "2026-12-02T03:00:00.000Z" },
    { start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z" },
    { start: "2026-12-03T10:00:00.000Z", end: "2026-12-03T11:00:00.000Z" },
    { start: "2026-12-04T16:00:00.000Z", end: "2026-12-05T16:00:00.000Z" },
    { start: "2026-12-09T16:00:00.000Z", end: "2026-12-11T16:00:00.000Z" },
  ]);
  assert.deepEqual(busyIn(await freebusy({ calendarId: SHOP_CALENDAR })), [{ start: "2026-12-02T12:00:00.000Z", end: "2026-12-02T13:00:00.000Z" }]);
  assert.deepEqual(busyIn(await freebusy({ timeMin: "2026-12-02T02:30:00Z", timeMax: "2026-12-02T10:30:00.000Z" })).length, 2, "events that overlap the window count");
  assert.deepEqual(Object.keys(await freebusy()).sort(), ["busy", "features", "ok", "owner", "version"]);
  assert.deepEqual(busyIn(await freebusy({ timeMin: "2026-12-20T00:00:00Z", timeMax: "2026-12-21T00:00:00Z" })), []);
});

test("script freebusy: the calendar must be one of CALENDAR_IDS", async () => {
  for (const calendarId of [FAKE_OWNER, "PRIMARY", "primary ", "other@group.calendar.google.com", ""]) {
    refused(await freebusy({ calendarId }), calendarId === "" ? "bad_request" : "calendar_not_allowed", calendarId === "" ? /calendarId is required/ : /CALENDAR_IDS/);
  }
  for (const calendarId of [undefined, null, 5, ["primary"], { id: "primary" }, "x".repeat(255)]) refused(await freebusy({ calendarId }), "bad_request", /calendarId is required/);
  fake.configure({ calendarIds: [FAKE_OWNER] });
  assert.deepEqual(busyIn(await freebusy({ calendarId: FAKE_OWNER })), [], "the owner's own address works when it is listed");
  refused(await freebusy({ calendarId: "primary" }), "calendar_not_allowed");
  assert.deepEqual(fake.calls.filter((c) => c.startsWith("Calendar")).length, 1, "a calendar that is not allowed is never asked about");
});

test("script freebusy: a listed calendar that Google does not know is not_found", async () => {
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com"] });
  refused(await freebusy({ calendarId: "ghost@group.calendar.google.com" }), "not_found", /does not know this calendar/);
});

test("script freebusy: the window must be real, and at most 62 days", async () => {
  const good = ["2026-12-02T00:00:00Z", "2026-12-02T00:00:00.5Z", "2026-12-02T00:00:00.12Z", "2026-12-02T00:00:00.123Z"];
  for (const timeMin of good) ok(await freebusy({ timeMin, timeMax: "2026-12-03T00:00:00Z" }));
  const bad: unknown[] = [
    "2026-12-02T08:00:00+08:00", "2026-12-02t00:00:00z", "2026-12-02", "2026-12-02T00:00Z", "2026-02-30T00:00:00Z", "2026-12-01T24:00:00Z", "2026-12-01T09:30:60Z", "2026-13-01T00:00:00Z", "2026-12-32T00:00:00Z",
    "2026-12-02T00:00:00.1234Z", "0050-12-02T00:00:00Z", "yesterday", "", 1796169600000, null, undefined, ["2026-12-02T00:00:00Z"],
  ];
  for (const timeMin of bad) refused(await freebusy({ timeMin, timeMax: "2026-12-03T00:00:00Z" }), "bad_request", /timeMin must be a UTC time/);
  for (const timeMax of bad) refused(await freebusy({ timeMin: "2026-12-02T00:00:00Z", timeMax }), "bad_request", /timeMax must be a UTC time/);
  refused(await freebusy({ timeMin: "2026-12-02T00:00:00Z", timeMax: "2026-12-02T00:00:00Z" }), "bad_request", /timeMax must be after timeMin/);
  refused(await freebusy({ timeMin: "2026-12-03T00:00:00Z", timeMax: "2026-12-02T00:00:00Z" }), "bad_request", /timeMax must be after timeMin/);
  ok(await freebusy({ timeMin: "2026-12-01T00:00:00.000Z", timeMax: "2026-12-01T00:00:00.001Z" }));
  ok(await freebusy({ timeMin: "2026-12-01T00:00:00.000Z", timeMax: "2027-02-01T00:00:00.000Z" }));
  refused(await freebusy({ timeMin: "2026-12-01T00:00:00.000Z", timeMax: "2027-02-01T00:00:00.001Z" }), "bad_request", /62 days/);
});

test("script freebusy: what Google cannot say is an error, never an empty answer", async () => {
  const unreadable: unknown[] = [
    {},
    { calendars: [] },
    { calendars: {} },
    { calendars: { "a@x.com": { busy: [] }, "b@x.com": { busy: [] } } },
    { calendars: { primary: "busy" } },
    { calendars: { primary: { busy: "yes" } } },
    { calendars: { primary: { busy: [null] } } },
    { calendars: { primary: { busy: [{ start: "garbage", end: "2026-12-02T08:00:00Z" }] } } },
    { calendars: { primary: { busy: [{ start: "2026-12-02T09:00:00Z" }] } } },
    { calendars: { primary: { busy: [{ start: "2026-12-02T09:00:00Z", end: "2026-12-02T08:00:00Z" }] } } },
  ];
  for (const answer of unreadable) {
    fake.failService({ on: "Calendar.Freebusy.query", answer });
    refused(await freebusy(), "internal", /cannot be understood/);
  }
  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { primary: { errors: [{ domain: "global", reason: "internalError" }], busy: [] } } } });
  refused(await freebusy(), "internal", /could not work out free\/busy.*\(internalError\)/);
  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { primary: { errors: [{ reason: "not an identifier <script>" }], busy: [] } } } });
  assert.doesNotMatch(refused(await freebusy(), "internal").message as string, /script/);
  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { primary: { errors: [{ reason: "notFound" }], busy: [] } } } });
  refused(await freebusy(), "not_found");

  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { primary: { errors: [], busy: [] } } } });
  assert.deepEqual(busyIn(await freebusy()), []);
  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { primary: {} } } });
  assert.deepEqual(busyIn(await freebusy()), [], "Google may leave out an empty list");
  fake.failService({
    on: "Calendar.Freebusy.query",
    answer: { calendars: { "someone@x.com": { busy: [{ start: "2026-12-02T10:00:00+08:00", end: "2026-12-02T11:00:00+08:00" }, { start: "2026-12-02T03:00:00Z", end: "2026-12-02T03:00:00Z" }] } } },
  });
  assert.deepEqual(busyIn(await freebusy()), [{ start: "2026-12-02T02:00:00.000Z", end: "2026-12-02T03:00:00.000Z" }], "a single answer under another name is ours; empty blocks go; times come back in UTC");
  fake.failService({ on: "Calendar.Freebusy.query", answer: { calendars: { "someone@x.com": { busy: [{ start: "2026-12-02T01:00:00Z", end: "2026-12-02T02:00:00Z" }] }, primary: { busy: [] } } } });
  assert.deepEqual(busyIn(await freebusy()), [], "the entry with our id wins");
});

test("script freebusy: Google's failures are told apart", async () => {
  const table: Array<[Parameters<FakeAppsScript["failService"]>[0], string, RegExp]> = [
    [{ on: "Calendar.Freebusy.query", status: 500 }, "internal", /Google Calendar failed \(reading free\/busy, HTTP 500\)/],
    [{ on: "Calendar.Freebusy.query", status: 503 }, "internal", /HTTP 503/],
    [{ on: "Calendar.Freebusy.query", plain: "Exception: something odd" }, "internal", /Google Calendar failed \(reading free\/busy\)/],
    [{ on: "Calendar.Freebusy.query", status: 403 }, "unauthorized", /refused the owner's account access.*HTTP 403/],
    [{ on: "Calendar.Freebusy.query", status: 401 }, "unauthorized", /HTTP 401/],
    [{ on: "Calendar.Freebusy.query", status: 404 }, "not_found", /not found.*HTTP 404/],
    [{ on: "Calendar.Freebusy.query", status: 400, message: "Bad window here" }, "bad_request", /rejected the request.*HTTP 400\): Bad window here/],
    [{ on: "Calendar.Freebusy.query", status: 429 }, "quota", /limiting this account/],
    [{ on: "Calendar.Freebusy.query", status: 403, reason: "userRateLimitExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", status: 403, reason: "quotaExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", status: 403, reason: "dailyLimitExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", status: 403, reason: "calendarUsageLimitsExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", status: 403, reason: "rateLimitExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", plain: "Service invoked too many times in a short time: Calendar. Try Utilities.sleep(1000) between calls." }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", plain: "Limit exceeded: Calendar Events Created." }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", plain: "Service using too much computer time for one day." }, "quota", /limiting/],
    [{ on: "Calendar.Freebusy.query", status: 408 }, "internal", /HTTP 408/],
  ];
  for (const [fault, error, message] of table) {
    fake.failService(fault);
    refused(await freebusy(), error, message);
  }
  assert.deepEqual(busyIn(await freebusy()), [], "the failures were one-offs");
});

// ---------- createEvent ----------

test("script createEvent: writes the event the way Google's API expects and answers with the link", async () => {
  const answer = ok(await call("createEvent", eventParams()));
  assert.deepEqual(Object.keys(answer).sort(), ["existed", "features", "id", "invited", "link", "ok", "owner", "version"]);
  assert.equal(answer.id, "bk7q3m2c9d4e8f1a");
  assert.equal(answer.existed, false);
  assert.equal(answer.invited, false);
  assert.match(answer.link as string, /^https:\/\/www\.google\.com\/calendar\/event\?eid=/);

  assert.deepEqual(fake.events("primary").length, 1);
  assert.deepEqual(created(SHOP_CALENDAR), []);
  const [stored] = created();
  assert.equal(stored.id, "bk7q3m2c9d4e8f1a");
  assert.equal(stored.summary, "標準服務｜王小明");
  assert.equal(stored.description, "預約編號：BK-1234\n服務：標準服務（60 分鐘）");
  assert.equal(stored.location, "台北市信義區松高路 1 號");
  assert.equal(stored.start, at("2026-12-02T10:00:00+08:00"));
  assert.equal(stored.end, at("2026-12-02T11:00:00+08:00"));
  assert.equal(stored.timeZone, "Asia/Taipei");
  assert.equal(stored.transparency, "opaque");
  assert.deepEqual(stored.extendedProperties, { private: { bookingCode: "BK-1234", shopId: "shop1" } });
  assert.deepEqual([stored.guestsCanModify, stored.guestsCanInviteOthers, stored.guestsCanSeeOtherGuests], [false, false, false]);
  assert.deepEqual(stored.reminders, { useDefault: true });
  assert.deepEqual(stored.attendees, []);
  assert.equal(stored.sendUpdates, "none", "nobody is invited, so Google sends no e-mail");
  assert.equal(stored.viaScript, true);
  assert.deepEqual(fake.lock.waits, [20_000], "the script lock is awaited for 20 seconds");
  assert.deepEqual([fake.lock.acquired, fake.lock.released, fake.lock.held], [1, 1, false]);

  // The booking is busy time at once.
  assert.deepEqual(busyIn(await freebusy()), [{ start: "2026-12-02T02:00:00.000Z", end: "2026-12-02T03:00:00.000Z" }]);
  const other = ok(await call("createEvent", eventParams({ id: "other00001", calendarId: SHOP_CALENDAR, start: "2026-12-03T02:00:00Z", end: "2026-12-03T03:00:00Z" })));
  assert.equal(other.existed, false);
  assert.equal(created(SHOP_CALENDAR).length, 1);
});

test("script createEvent: without location or extra properties neither is sent to Google", async () => {
  ok(await call("createEvent", eventParams({ id: "plain00001", location: undefined, extra: undefined, description: undefined })));
  ok(await call("createEvent", eventParams({ id: "plain00002", location: "", extra: {}, description: null })));
  ok(await call("createEvent", eventParams({ id: "plain00003", extra: null, location: null, description: undefined })));
  for (const event of created()) {
    assert.equal(event.location, undefined);
    assert.equal(event.extendedProperties, undefined);
    assert.equal(event.description, "");
  }
  assert.equal(created().length, 3);
});

test("script createEvent: guests are invited by Google, with their names tidied, and no more than three", async () => {
  const answer = ok(
    await call("createEvent", eventParams({ attendees: [{ email: ADA, name: '  Ada\t"The" <Countess>\n Lovelace  ' }, { email: "grace@example.com" }, { email: "alan@example.com", name: '<>"' }] })),
  );
  assert.equal(answer.invited, true);
  assert.equal(answer.existed, false);
  const [stored] = created();
  assert.equal(stored.sendUpdates, "all", "Google e-mails the invitation");
  assert.deepEqual(stored.attendees, [
    { email: FAKE_OWNER, responseStatus: "accepted", organizer: true, self: true },
    { email: ADA, displayName: "Ada The Countess Lovelace", responseStatus: "needsAction" },
    { email: "grace@example.com", responseStatus: "needsAction" },
    { email: "alan@example.com", responseStatus: "needsAction" },
  ]);
  assert.deepEqual([stored.guestsCanModify, stored.guestsCanInviteOthers, stored.guestsCanSeeOtherGuests], [false, false, false], "guests can neither change the event, nor invite others, nor see each other");
  assert.deepEqual(
    await call("createEvent", eventParams({ id: "toomuch001", attendees: [1, 2, 3, 4].map((n) => ({ email: `g${n}@example.com` })) })),
    { ok: false, error: "bad_request", message: "at most 3 people can be invited" },
  );
  assert.equal(created().length, 1);
});

type Boundary = [label: string, params: Json, error?: string, message?: RegExp];

test("script createEvent: every limit of a request holds, to the character", async () => {
  const long = (n: number): string => "a".repeat(n);
  const mail = (n: number, suffix = ".example"): string => `${long(64)}@${"b".repeat(n - 64 - 1 - suffix.length)}${suffix}`;
  const times = (start: number, end: number): Json => ({ start: iso(start), end: iso(end) });
  const cases: Boundary[] = [
    ["id: 5 characters", { id: "abcde" }],
    ["id: 4 characters", { id: "abcd" }, "bad_request", /id must be 5 to 64 characters/],
    ["id: 64 characters", { id: "0123456789abcdefghijklmnopqrstuv0123456789abcdefghijklmnopqrstuv" }],
    ["id: 65 characters", { id: "0123456789abcdefghijklmnopqrstuv0123456789abcdefghijklmnopqrstuv0" }, "bad_request", /id must be/],
    ["id: a capital", { id: "Abcdefgh" }, "bad_request", /id must be/],
    ["id: a letter after v", { id: "abcdefgw" }, "bad_request", /id must be/],
    ["id: a dash", { id: "abcd-efgh" }, "bad_request", /id must be/],
    ["id: not text", { id: 12345678 }, "bad_request", /id must be/],
    ["id: missing", { id: undefined }, "bad_request", /id must be/],
    ["summary: 300 characters", { summary: long(300) }],
    ["summary: 301 characters", { summary: long(301) }, "bad_request", /summary may have 300 characters at most/],
    ["summary: empty", { summary: "" }, "bad_request", /summary is required/],
    ["summary: missing", { summary: undefined }, "bad_request", /summary is required/],
    ["summary: not text", { summary: ["x"] }, "bad_request", /summary must be text/],
    ["description: 8000 characters", { description: long(8000) }],
    ["description: 8001 characters", { description: long(8001) }, "bad_request", /description may have 8000 characters at most/],
    ["description: not text", { description: 5 }, "bad_request", /description must be text/],
    ["location: 500 characters", { location: long(500) }],
    ["location: 501 characters", { location: long(501) }, "bad_request", /location may have 500 characters at most/],
    ["location: not text", { location: {} }, "bad_request", /location must be text/],
    ["end: not after the start", times(NOW + DAY, NOW + DAY), "bad_request", /end must be after start/],
    ["end: before the start", times(NOW + DAY, NOW + DAY - HOUR), "bad_request", /end must be after start/],
    ["duration: 12 hours", times(NOW + DAY, NOW + DAY + 12 * HOUR)],
    ["duration: 12 hours and a millisecond", times(NOW + DAY, NOW + DAY + 12 * HOUR + 1), "bad_request", /12 hours at most/],
    ["start: 1 day ago", times(NOW - DAY, NOW - DAY + HOUR)],
    ["start: 1 day and a millisecond ago", times(NOW - DAY - 1, NOW - DAY + HOUR), "bad_request", /between yesterday and 400 days/],
    ["start: 400 days ahead", times(NOW + 400 * DAY, NOW + 400 * DAY + HOUR)],
    ["start: 400 days and a millisecond ahead", times(NOW + 400 * DAY + 1, NOW + 400 * DAY + HOUR), "bad_request", /between yesterday and 400 days/],
    ["start: with an offset", { start: "2026-12-02T10:00:00+08:00" }, "bad_request", /start must be a UTC time/],
    ["start: 30 February", { start: "2026-02-30T02:00:00Z" }, "bad_request", /start must be a UTC time/],
    ["start: missing", { start: undefined }, "bad_request", /start must be a UTC time/],
    ["end: with an offset", { end: "2026-12-02T11:00:00+08:00" }, "bad_request", /end must be a UTC time/],
    ["timeZone: UTC", { timeZone: "UTC" }],
    ["timeZone: three parts", { timeZone: "America/Argentina/Buenos_Aires" }],
    ["timeZone: Etc/GMT+8", { timeZone: "Etc/GMT+8" }],
    ["timeZone: missing", { timeZone: undefined }, "bad_request", /timeZone must be a time zone name/],
    ["timeZone: empty", { timeZone: "" }, "bad_request", /timeZone must be/],
    ["timeZone: not text", { timeZone: 8 }, "bad_request", /timeZone must be/],
    ["timeZone: 65 characters", { timeZone: `A${"b".repeat(64)}` }, "bad_request", /timeZone must be/],
    ["timeZone: a blank", { timeZone: "Asia Taipei" }, "bad_request", /timeZone must be/],
    ["timeZone: code after it", { timeZone: "Asia/Taipei; drop" }, "bad_request", /timeZone must be/],
    ["timeZone: a path", { timeZone: "../etc/passwd" }, "bad_request", /timeZone must be/],
    ["timeZone: four parts", { timeZone: "A/B/C/D" }, "bad_request", /timeZone must be/],
    ["timeZone: starting with a digit", { timeZone: "1Asia/Taipei" }, "bad_request", /timeZone must be/],
    ["attendees: three", { attendees: ["a", "b", "c"].map((n) => ({ email: `${n}@example.com` })) }],
    ["attendees: four", { attendees: ["a", "b", "c", "d"].map((n) => ({ email: `${n}@example.com` })) }, "bad_request", /at most 3 people/],
    ["attendees: not a list", { attendees: { email: ADA } }, "bad_request", /attendees must be a list/],
    ["attendees: not objects", { attendees: [ADA] }, "bad_request", /valid e-mail address/],
    ["attendees: no address", { attendees: [{ name: "Ada" }] }, "bad_request", /valid e-mail address/],
    ["attendees: address with 254 characters", { attendees: [{ email: mail(254) }] }],
    ["attendees: address with 255 characters", { attendees: [{ email: mail(255) }] }, "bad_request", /valid e-mail address/],
    ["attendees: no @", { attendees: [{ email: "ada.example.com" }] }, "bad_request", /valid e-mail address/],
    ["attendees: no dot in the domain", { attendees: [{ email: "ada@example" }] }, "bad_request", /valid e-mail address/],
    ["attendees: a blank", { attendees: [{ email: "a da@example.com" }] }, "bad_request", /valid e-mail address/],
    ["attendees: two addresses", { attendees: [{ email: "a@example.com, b@example.com" }] }, "bad_request", /valid e-mail address/],
    ["attendees: angle brackets", { attendees: [{ email: "<a@example.com>" }] }, "bad_request", /valid e-mail address/],
    ["attendees: a line break", { attendees: [{ email: "a@example.com\nbcc: b@example.com" }] }, "bad_request", /valid e-mail address/],
    ["attendees: a name of 100 characters", { attendees: [{ email: ADA, name: long(100) }] }],
    ["attendees: a name of 101 characters", { attendees: [{ email: ADA, name: long(101) }] }, "bad_request", /name must be text of 100 characters/],
    ["attendees: a name that is not text", { attendees: [{ email: ADA, name: 7 }] }, "bad_request", /name must be text/],
    ["extra: ten keys", { extra: Object.fromEntries([...Array(10).keys()].map((n) => [`key${n}`, "v"])) }],
    ["extra: eleven keys", { extra: Object.fromEntries([...Array(11).keys()].map((n) => [`key${n}`, "v"])) }, "bad_request", /at most|10 keys at most/],
    ["extra: a value of 200 characters", { extra: { note: long(200) } }],
    ["extra: a value of 201 characters", { extra: { note: long(201) } }, "bad_request", /extra keys must be short names/],
    ["extra: a value that is not text", { extra: { count: 3 } }, "bad_request", /extra keys must be short names/],
    ["extra: a key of 40 characters", { extra: { [`k${long(39)}`]: "v" } }],
    ["extra: a key of 41 characters", { extra: { [`k${long(40)}`]: "v" } }, "bad_request", /extra keys must be short names/],
    ["extra: a key with a blank", { extra: { "a b": "v" } }, "bad_request", /extra keys must be short names/],
    ["extra: a key that starts with a digit", { extra: { "1a": "v" } }, "bad_request", /extra keys must be short names/],
    ["extra: a key that starts with an underscore", { extra: { _a: "v" } }, "bad_request", /extra keys must be short names/],
    ["extra: a list", { extra: ["a"] }, "bad_request", /extra must be an object/],
    ["extra: text", { extra: "a=b" }, "bad_request", /extra must be an object/],
  ];
  let written = 0;
  for (const [label, override, error, message] of cases) {
    const answer = await call("createEvent", eventParams({ id: `bound${String(written).padStart(3, "0")}`, ...override }));
    if (error) {
      refused(answer, error, message);
    } else {
      assert.equal(ok(answer).existed, false, label);
      written += 1;
    }
    assert.equal(created().length, written, `${label}: a refused request writes nothing`);
  }
  assert.equal(written, cases.filter(([, , error]) => !error).length);
});

test("script createEvent: the calendar must be allowed, and nothing is written when it is not", async () => {
  refused(await call("createEvent", eventParams({ calendarId: "other@group.calendar.google.com" })), "calendar_not_allowed", /CALENDAR_IDS/);
  refused(await call("createEvent", eventParams({ calendarId: undefined })), "bad_request", /calendarId is required/);
  assert.deepEqual([fake.events("primary"), fake.lock.acquired], [[], 0]);
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com"] });
  refused(await call("createEvent", eventParams({ calendarId: "ghost@group.calendar.google.com" })), "not_found", /not found.*HTTP 404/);
});

test("script createEvent: Google's refusal of the data is a bad_request", async () => {
  const answer = refused(await call("createEvent", eventParams({ timeZone: "Mars/Olympus_Mons" })), "bad_request", /rejected the request \(adding the booking, HTTP 400\): Invalid value for: start\.timeZone/);
  assert.deepEqual(created(), []);
  assert.ok(!PRIVATE_TEXT.some((text) => (answer.message as string).includes(text)));
});

// ---------- the same booking twice, and a failed insert ----------

test("script createEvent: the same id twice is one event, and the second answer says it existed", async () => {
  ok(await call("createEvent", eventParams({ attendees: [{ email: ADA }] })));
  const again = ok(await call("createEvent", eventParams({ attendees: [{ email: ADA }] })));
  assert.deepEqual([again.existed, again.invited, again.id], [true, true, "bk7q3m2c9d4e8f1a"]);
  assert.match(again.link as string, /^https:\/\/www\.google\.com\/calendar\/event/);
  assert.equal(created().length, 1);
  assert.deepEqual(usage(), { day: "2026-12-01", events: 1, invites: 1 }, "the retry is not counted again");

  ok(await call("createEvent", eventParams({ id: "second0001", start: "2026-12-03T02:00:00Z", end: "2026-12-03T03:00:00Z" })));
  const noGuests = ok(await call("createEvent", eventParams({ id: "second0001", start: "2026-12-03T02:00:00Z", end: "2026-12-03T03:00:00Z" })));
  assert.deepEqual([noGuests.existed, noGuests.invited], [true, false], "an event without guests was never invited");
  const organizerOnly = fake.addEvent("primary", { id: "mine000001", start: at("2026-12-04T02:00:00Z"), end: at("2026-12-04T03:00:00Z") });
  assert.equal((ok(await call("createEvent", eventParams({ id: organizerOnly.id }))).existed), true, "an event the owner made by hand also counts");
});

test("script createEvent: an insert that fails after Google stored the event is answered as 'existed'", async () => {
  for (const [index, fault] of [{ status: 500 }, { status: 503 }, { plain: "Exception: Service error: Calendar" }, { status: 400 }, { status: 403 }, { plain: "Service invoked too many times: Calendar." }].entries()) {
    fake.failService({ on: "Calendar.Events.insert", afterStoring: true, ...fault });
    const id = `late${index}00000`;
    const answer = ok(await call("createEvent", eventParams({ id, attendees: [{ email: ADA }] })));
    assert.deepEqual([answer.existed, answer.invited], [true, true], JSON.stringify(fault));
    assert.equal(created().filter((e) => e.id === id).length, 1);
  }
});

test("script createEvent: after a failed insert Google is asked, and its answer, not the error text, decides", async () => {
  // The error text says "duplicate", but there is no such event: not 'existed'.
  fake.failService({ on: "Calendar.Events.insert", status: 500, message: "The requested identifier already exists." });
  refused(await call("createEvent", eventParams()), "internal", /Google Calendar failed \(adding the booking, HTTP 500\)/);
  // The error text says quota, but the event is there: 'existed'.
  fake.failService({ on: "Calendar.Events.insert", afterStoring: true, plain: "Service invoked too many times for one day: calendar." });
  assert.equal(ok(await call("createEvent", eventParams({ id: "late2000000" }))).existed, true);
  assert.ok(fake.calls.filter((c) => c === "Calendar.Events.get").length >= 2, "every failed insert is followed by a get");
  assert.equal(created().length, 1);
});

test("script createEvent: when the event is not there the insert error is told apart", async () => {
  const table: Array<[Parameters<FakeAppsScript["failService"]>[0], string, RegExp]> = [
    [{ on: "Calendar.Events.insert", status: 500 }, "internal", /Google Calendar failed \(adding the booking, HTTP 500\)/],
    [{ on: "Calendar.Events.insert", status: 408 }, "internal", /HTTP 408/],
    [{ on: "Calendar.Events.insert", plain: "Exception: Service error: Calendar" }, "internal", /Google Calendar failed \(adding the booking\)/],
    [{ on: "Calendar.Events.insert", status: 400, message: "Invalid value here" }, "bad_request", /rejected the request \(adding the booking, HTTP 400\): Invalid value here/],
    [{ on: "Calendar.Events.insert", status: 409 }, "bad_request", /HTTP 409/],
    [{ on: "Calendar.Events.insert", status: 422 }, "bad_request", /HTTP 422/],
    [{ on: "Calendar.Events.insert", status: 404 }, "not_found", /not found.*HTTP 404/],
    [{ on: "Calendar.Events.insert", status: 401 }, "unauthorized", /HTTP 401/],
    [{ on: "Calendar.Events.insert", status: 403 }, "unauthorized", /refused the owner's account access.*HTTP 403/],
    [{ on: "Calendar.Events.insert", status: 429 }, "quota", /limiting this account/],
    [{ on: "Calendar.Events.insert", status: 403, reason: "rateLimitExceeded" }, "quota", /limiting/],
    [{ on: "Calendar.Events.insert", plain: "Service invoked too many times: Calendar." }, "quota", /limiting/],
  ];
  for (const [fault, error, message] of table) {
    fake.failService(fault);
    refused(await call("createEvent", eventParams()), error, message);
    assert.deepEqual(created(), [], JSON.stringify(fault));
  }
  assert.equal(ok(await call("createEvent", eventParams())).existed, false, "the failures were one-offs, and the same id then works");
  assert.equal(fake.lock.acquired, fake.lock.released);
});

test("script createEvent: when Google cannot even say whether the event is there, the outcome is unknown", async () => {
  fake.failService({ on: "Calendar.Events.insert", status: 400 });
  fake.failService({ on: "Calendar.Events.get", status: 500 });
  refused(await call("createEvent", eventParams()), "internal", /could not tell whether the booking was written/);
  fake.failService({ on: "Calendar.Events.insert", status: 429 });
  fake.failService({ on: "Calendar.Events.get", plain: "Service invoked too many times: Calendar." });
  refused(await call("createEvent", eventParams()), "internal", /could not tell/);
  fake.failService({ on: "Calendar.Events.insert", status: 500 });
  fake.failService({ on: "Calendar.Events.get", answer: "not an event" });
  refused(await call("createEvent", eventParams()), "internal", /could not tell/);
  fake.failService({ on: "Calendar.Events.insert", status: 500 });
  fake.failService({ on: "Calendar.Events.get", status: 410 });
  refused(await call("createEvent", eventParams()), "internal", /HTTP 500/);
  assert.deepEqual(created(), []);
});

test("script createEvent: a cancelled event still holds its id, and that is an error, not 'existed'", async () => {
  fake.addCancelled("primary", "bk7q3m2c9d4e8f1a", at("2026-12-02T02:00:00Z"), at("2026-12-02T03:00:00Z"));
  refused(await call("createEvent", eventParams({ attendees: [{ email: ADA }] })), "bad_request", /still belongs to a cancelled event/);
  assert.deepEqual(created(), []);
  assert.deepEqual(busyIn(await freebusy()), []);
  assert.equal(usage(), undefined, "nothing was counted");
});

// ---------- the lock and the daily limits ----------

test("script createEvent: when the script lock cannot be had nothing is written and the answer is a quota", async () => {
  fake.contendLock();
  refused(await call("createEvent", eventParams()), "quota", /busy with another booking/);
  assert.deepEqual([created(), fake.lock.acquired, fake.lock.waits], [[], 0, [20_000]]);
  fake.failService({ on: "LockService.waitLock", plain: "Exception: something with the lock" });
  refused(await call("createEvent", eventParams()), "quota", /busy/);
  assert.equal(ok(await call("createEvent", eventParams())).existed, false, "the next request gets through");
  assert.deepEqual([fake.lock.acquired, fake.lock.released], [1, 1]);
});

test("script createEvent: the lock is let go again however the write ends", async () => {
  for (const fault of [{ status: 500 }, { status: 400 }, { plain: "Service invoked too many times: Calendar." }]) {
    fake.failService({ on: "Calendar.Events.insert", ...fault });
    await call("createEvent", eventParams());
  }
  fake.failService({ on: "Calendar.Events.insert", afterStoring: true, status: 500 });
  await call("createEvent", eventParams({ id: "after000001" }));
  fake.failService({ on: "PropertiesService.getProperty", plain: "Exception: properties are down" });
  refused(await call("createEvent", eventParams({ id: "after000002" })), "internal", /unexpected error/);
  assert.equal(fake.lock.acquired, 5);
  assert.equal(fake.lock.released, 5, "released each time, in the script and not just when it ends");
});

test("script createEvent: at most MAX_INVITES_PER_DAY customers a day are invited", async () => {
  fake.configure({ calendarIds: ["primary"], maxInvitesPerDay: 5 });
  const guests = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `guest${i}@example.com` }));
  const book = (id: string, n: number): Promise<Json> => call("createEvent", eventParams({ id, attendees: guests(n), start: "2026-12-03T02:00:00Z", end: "2026-12-03T03:00:00Z" }));
  ok(await book("cap0000001", 2));
  ok(await book("cap0000002", 2));
  refused(await book("cap0000003", 2), "quota", /daily limit/);
  assert.equal(created().length, 2, "nothing is written once the limit would be passed");
  ok(await book("cap0000004", 1));
  refused(await book("cap0000005", 1), "quota", /daily limit/);
  assert.equal(ok(await call("createEvent", eventParams({ id: "cap0000006", start: "2026-12-03T02:00:00Z", end: "2026-12-03T03:00:00Z" }))).existed, false, "a booking that invites nobody is not affected");
  assert.equal(created().length, 4);
  refused(await book("cap0000007", 4), "bad_request", /at most 3/);

  // The limit is per UTC day.
  fake.clock.now = at("2026-12-01T23:59:59.999Z");
  refused(await book("cap0000008", 1), "quota");
  fake.clock.now = at("2026-12-02T00:00:00.000Z");
  ok(await book("cap0000009", 3));
  ok(await book("cap0000010", 2));
  refused(await book("cap0000011", 1), "quota");
  fake.clock.now = at("2026-12-03T10:00:00Z");
  ok(await book("cap0000012", 3));
});

test("script createEvent: at most MAX_EVENTS_PER_DAY bookings a day are written, invited or not", async () => {
  fake.configure({ calendarIds: ["primary"], maxEventsPerDay: 3 });
  for (const n of [1, 2, 3]) ok(await call("createEvent", eventParams({ id: `evt000000${n}` })));
  refused(await call("createEvent", eventParams({ id: "evt0000004" })), "quota", /daily limit/);
  refused(await call("createEvent", eventParams({ id: "evt0000005", attendees: [{ email: ADA }] })), "quota", /daily limit/);
  assert.equal(created().length, 3);
  fake.clock.now = at("2026-12-02T00:00:00Z");
  ok(await call("createEvent", eventParams({ id: "evt0000006" })));
});

test("script createEvent: at the limit a booking that already went through is still answered", async () => {
  fake.configure({ calendarIds: ["primary"], maxInvitesPerDay: 2, maxEventsPerDay: 2 });
  ok(await call("createEvent", eventParams({ id: "lim0000001", attendees: [{ email: ADA }] })));
  ok(await call("createEvent", eventParams({ id: "lim0000002", attendees: [{ email: ADA }] })));
  const retry = ok(await call("createEvent", eventParams({ id: "lim0000002", attendees: [{ email: ADA }] })));
  assert.deepEqual([retry.existed, retry.invited], [true, true]);
  refused(await call("createEvent", eventParams({ id: "lim0000003", attendees: [{ email: ADA }] })), "quota");
  fake.addCancelled("primary", "lim0000004", at("2026-12-04T02:00:00Z"), at("2026-12-04T03:00:00Z"));
  // A cancelled event does not count as a booking that went through.
  refused(await call("createEvent", eventParams({ id: "lim0000004" })), "quota");
  fake.failService({ on: "Calendar.Events.get", status: 500 });
  // When Google cannot say, the limit decides.
  refused(await call("createEvent", eventParams({ id: "lim0000002" })), "quota");
  assert.equal(created().length, 2);
});

test("script createEvent: failed writes are not counted, and a counter that cannot be kept does not fail a booking", async () => {
  fake.configure({ calendarIds: ["primary"], maxEventsPerDay: 1 });
  fake.failService({ on: "Calendar.Events.insert", status: 500 });
  refused(await call("createEvent", eventParams()), "internal");
  fake.failService({ on: "Calendar.Events.insert", status: 400 });
  refused(await call("createEvent", eventParams()), "bad_request");
  assert.equal(ok(await call("createEvent", eventParams())).existed, false, "still within the limit of one");
  refused(await call("createEvent", eventParams({ id: "after00002" })), "quota");

  fake.reset();
  fake.failService({ on: "PropertiesService.setProperty", plain: "Service invoked too many times for one day: properties." });
  const answer = ok(await call("createEvent", eventParams()));
  assert.deepEqual([answer.existed, created().length], [false, 1], "the booking is written, so the answer is a success, not a quota");
  assert.deepEqual(fake.logs.at(-2), "createEvent usage_not_saved");

  fake.reset();
  fake.failService({ on: "PropertiesService.getProperty", plain: "Service invoked too many times for one day: properties." });
  refused(await call("createEvent", eventParams()), "quota");
  assert.deepEqual(created(), [], "a counter that cannot be read stops the write");
});

test("script createEvent: a damaged counter starts again from zero, and an old day does not count", async () => {
  fake.configure({ calendarIds: ["primary"], maxEventsPerDay: 1 });
  for (const damaged of ["not json", "[]", "null", "42", '{"day":"2026-12-01","events":"1","invites":0}', '{"day":"2026-12-01","events":-1,"invites":0}', '{"day":"2026-12-01","events":1}']) {
    fake.reset();
    fake.configure({ calendarIds: ["primary"], maxEventsPerDay: 1 });
    fake.properties.set("usage", damaged);
    assert.equal(ok(await call("createEvent", eventParams())).existed, false, damaged);
  }
  fake.reset();
  fake.configure({ calendarIds: ["primary"], maxEventsPerDay: 1 });
  fake.properties.set("usage", JSON.stringify({ day: "2026-11-30", events: 1, invites: 60 }));
  ok(await call("createEvent", eventParams()));
  assert.deepEqual(usage(), { day: "2026-12-01", events: 1, invites: 0 });
});

// ---------- sendMail ----------

test("script sendMail: goes to the owner, from the owner, and says how much quota is left", async () => {
  const answer = ok(await call("sendMail", mailParams({ html: "<p><b>標準服務</b></p>", replyTo: ADA, name: "晨光小舖" })));
  assert.deepEqual(Object.keys(answer).sort(), ["features", "ok", "owner", "quotaRemaining", "version"]);
  assert.equal(answer.quotaRemaining, 99);
  assert.deepEqual(fake.mails, [{ to: [FAKE_OWNER], subject: "新預約：王小明", body: "標準服務 12/2 10:00", htmlBody: "<p><b>標準服務</b></p>", replyTo: ADA, name: "晨光小舖" }]);
  for (const to of [undefined, null, []]) {
    fake.mails.length = 0;
    ok(await call("sendMail", mailParams({ to })));
    assert.deepEqual(fake.mails.map((m) => m.to), [[FAKE_OWNER]]);
  }
  assert.deepEqual(Object.keys(fake.mails[0]).sort(), ["body", "subject", "to"], "optional parts that were not given are not passed on");
  ok(await call("sendMail", mailParams({ to: [FAKE_OWNER.toUpperCase()], html: "", replyTo: "", name: "  " })));
  assert.deepEqual(fake.mails.at(-1), { to: [FAKE_OWNER.toUpperCase()], subject: "新預約：王小明", body: "標準服務 12/2 10:00" });
  fake.mailQuota = 0;
  refused(await call("sendMail", mailParams()), "quota", /daily e-mail limit/);
  fake.mailQuota = 1;
  assert.equal(ok(await call("sendMail", mailParams())).quotaRemaining, 0);
  assert.equal(fake.mails.length, 3);
});

test("script sendMail: only the owner's address and EXTRA_RECIPIENTS may receive e-mail", async () => {
  fake.configure({ extraRecipients: ["partner@shop.example", "Front.Desk@Shop.Example"] });
  ok(await call("sendMail", mailParams({ to: ["partner@SHOP.example", FAKE_OWNER, "front.desk@shop.example", FAKE_OWNER.toUpperCase()] })));
  assert.deepEqual(fake.mails.map((m) => m.to), [["partner@SHOP.example", FAKE_OWNER, "front.desk@shop.example"]], "each address once, as given");
  fake.mails.length = 0;
  for (const to of [[ADA], [FAKE_OWNER, ADA], [ADA, FAKE_OWNER], ["owner@gmail.example.evil.com"], ["xowner@gmail.example"], [`${FAKE_OWNER}.`]]) {
    refused(await call("sendMail", mailParams({ to })), "recipient_not_allowed", /only go to the owner's own address or to the addresses in EXTRA_RECIPIENTS/);
  }
  assert.equal(fake.mails.length, 0, "nothing is sent when any one address is not allowed");
  fake.configure({ extraRecipients: [] });
  refused(await call("sendMail", mailParams({ to: ["partner@shop.example"] })), "recipient_not_allowed");
  for (const to of ["owner@gmail.example", {}, 5, [5], [null], ["owner"], [FAKE_OWNER, "<a@b.c>"], ["a@b.c, d@e.f"], [`${FAKE_OWNER}\nbcc: x@y.z`]]) {
    refused(await call("sendMail", mailParams({ to })), "bad_request", /to must be a list|valid e-mail address/);
  }
  const extra = Array.from({ length: 6 }, (_, i) => `extra${i}@shop.example`);
  fake.configure({ extraRecipients: extra });
  ok(await call("sendMail", mailParams({ to: extra.slice(0, 5) })));
  refused(await call("sendMail", mailParams({ to: extra })), "bad_request", /at most 5 recipients/);
  // The limit counts the addresses that were asked for, duplicates included.
  refused(await call("sendMail", mailParams({ to: [FAKE_OWNER, ...extra.slice(0, 4), FAKE_OWNER.toUpperCase()] })), "bad_request", /at most 5 recipients/);
  assert.equal(fake.mails.length, 1);
});

test("script sendMail: the booking can travel as a calendar file, attached as booking.ics, and only a calendar file", async () => {
  const calendar = (summary = "SUMMARY:標準服務｜王小明", lineBreak = "\r\n"): string => ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", summary, "END:VEVENT", "END:VCALENDAR", ""].join(lineBreak);
  const file = calendar();
  ok(await call("sendMail", mailParams({ ics: file })));
  assert.deepEqual(fake.mails.at(-1)!.attachments, [{ name: "booking.ics", contentType: "text/calendar", content: file }], "attached as it was sent, with the Chinese text intact");
  assert.deepEqual(fake.calls.filter((c) => c === "Utilities.newBlob"), ["Utilities.newBlob"]);

  for (const ics of [undefined, null, ""]) {
    fake.mails.length = 0;
    ok(await call("sendMail", mailParams({ ics })));
    assert.equal("attachments" in fake.mails[0]!, false, `${JSON.stringify(ics)}: nothing is attached`);
  }

  // A calendar file written with plain line breaks, and one without the last line break, are calendar files too.
  fake.mails.length = 0;
  ok(await call("sendMail", mailParams({ ics: calendar("SUMMARY:x", "\n") })));
  ok(await call("sendMail", mailParams({ ics: file.trimEnd() })));
  assert.equal(fake.mails.length, 2);

  // To the character: 20000 characters are fine, one more is not. A refused file sends no e-mail at all.
  const sized = (length: number): string => calendar(`SUMMARY:${"a".repeat(length - calendar("SUMMARY:").length)}`);
  assert.equal(sized(20_000).length, 20_000);
  const sent = fake.mails.length;
  ok(await call("sendMail", mailParams({ ics: sized(20_000) })));
  refused(await call("sendMail", mailParams({ ics: sized(20_001) })), "bad_request", /ics may have 20000 characters at most/);
  for (const ics of [5, {}, ["BEGIN:VCALENDAR"], true]) refused(await call("sendMail", mailParams({ ics })), "bad_request", /ics must be text/);
  for (const ics of ["hello", "BEGIN:VCALENDAR\r\nEND:VCALENDAR extra", " BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n", "VERSION:2.0\r\nEND:VCALENDAR\r\n", "<html>BEGIN:VCALENDAR\r\nEND:VCALENDAR</html>"]) {
    refused(await call("sendMail", mailParams({ ics })), "bad_request", /ics must be an iCalendar file/);
  }
  assert.equal(fake.mails.length, sent + 1, "only the file of exactly 20000 characters was sent");

  // The file changes nothing about who may receive the notice.
  refused(await call("sendMail", mailParams({ ics: file, to: [ADA] })), "recipient_not_allowed", /only go to the owner's own address/);
  assert.equal(fake.mails.length, sent + 1);
});

test("script sendMail: a calendar file the mail service refuses is told apart like any other mail failure", async () => {
  const file = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n";
  fake.failService({ on: "MailApp.sendEmail", plain: "Exception: Limit exceeded: Email Attachments Per Message." });
  refused(await call("sendMail", mailParams({ ics: file })), "quota");
  fake.failService({ on: "MailApp.sendEmail", plain: "Exception: the mail service has a problem" });
  refused(await call("sendMail", mailParams({ ics: file })), "internal", /Google could not send the e-mail/);
  assert.equal(fake.mails.length, 0);
});

test("script sendMail: every limit of a message holds, to the character", async () => {
  const long = (n: number): string => "a".repeat(n);
  const cases: Boundary[] = [
    ["subject: 200 characters", { subject: long(200) }],
    ["subject: 201 characters", { subject: long(201) }, "bad_request", /subject may have 200 characters at most/],
    ["subject: empty", { subject: "" }, "bad_request", /subject is required/],
    ["subject: blanks and line breaks only", { subject: " \r\n " }, "bad_request", /subject is required/],
    ["subject: missing", { subject: undefined }, "bad_request", /subject is required/],
    ["subject: not text", { subject: 5 }, "bad_request", /subject must be text/],
    ["text: 20000 characters", { text: long(20_000) }],
    ["text: 20001 characters", { text: long(20_001) }, "bad_request", /text may have 20000 characters at most/],
    ["text: empty", { text: "" }, "bad_request", /text is required/],
    ["text: missing", { text: undefined }, "bad_request", /text is required/],
    ["html: 60000 characters", { html: long(60_000) }],
    ["html: 60001 characters", { html: long(60_001) }, "bad_request", /html may have 60000 characters at most/],
    ["html: not text", { html: ["<b>"] }, "bad_request", /html must be text/],
    ["replyTo: an address", { replyTo: ADA }],
    ["replyTo: not an address", { replyTo: "ada" }, "bad_request", /replyTo must be an e-mail address/],
    ["replyTo: not text", { replyTo: 4 }, "bad_request", /replyTo must be an e-mail address/],
    ["replyTo: two addresses", { replyTo: "a@b.c, d@e.f" }, "bad_request", /replyTo must be an e-mail address/],
    ["name: 100 characters", { name: long(100) }],
    ["name: 101 characters", { name: long(101) }, "bad_request", /name must be text of 100 characters at most/],
    ["name: not text", { name: {} }, "bad_request", /name must be text/],
  ];
  let sent = 0;
  for (const [label, override, error, message] of cases) {
    const answer = await call("sendMail", mailParams(override));
    if (error) refused(answer, error, message);
    else {
      ok(answer);
      sent += 1;
    }
    assert.equal(fake.mails.length, sent, `${label}: a refused message is not sent`);
  }
  fake.mails.length = 0;
  ok(await call("sendMail", mailParams({ subject: "Line one\r\nBcc: attacker@example.com\nLine two", name: 'Ada "The" <Countess>\nLovelace' })));
  assert.equal(fake.mails[0].subject, "Line one Bcc: attacker@example.com Line two", "line breaks cannot add headers");
  assert.equal(fake.mails[0].name, "Ada The Countess Lovelace");
});

test("script sendMail: a failure of MailApp is told apart, and a quota that cannot be read is not a failure", async () => {
  fake.failService({ on: "MailApp.sendEmail", plain: "Service invoked too many times for one day: email." });
  refused(await call("sendMail", mailParams()), "quota", /daily e-mail limit/);
  fake.failService({ on: "MailApp.sendEmail", plain: "Exception: Limit exceeded: Email Recipients Per Message." });
  refused(await call("sendMail", mailParams()), "quota");
  fake.failService({ on: "MailApp.sendEmail", plain: "Exception: the mail service has a problem" });
  refused(await call("sendMail", mailParams()), "internal", /Google could not send the e-mail: Exception: the mail service has a problem/);
  assert.equal(fake.mails.length, 0);
  fake.failService({ on: "MailApp.getRemainingDailyQuota", plain: "Exception: no idea" });
  const answer = ok(await call("sendMail", mailParams()));
  assert.deepEqual([answer.quotaRemaining, fake.mails.length], [-1, 1], "the mail is sent: this is a success");
});

// ---------- internal errors, secrets, logs ----------

test("script: an unexpected failure is an internal error, and no message ever shows the secret", async () => {
  const fancy = 'sec"ret\\with-quote-and-backslash-0123456789';
  fake.configure({ secret: fancy });
  const forms = [fancy, JSON.stringify(fancy).slice(1, -1)];
  fake.failService({ on: "MailApp.sendEmail", plain: `Exception: boom ${forms[0]} and ${forms[1]}` });
  const mail = refused(await call("sendMail", mailParams()), "internal", /Google could not send the e-mail: Exception: boom \.\.\. and \.\.\./);
  assert.ok(forms.every((form) => !(mail.message as string).includes(form)));
  fake.failService({ on: "Session.getEffectiveUser", plain: `kaboom ${forms[0]}` });
  const session = refused(await call("ping"), "internal", /^unexpected error: kaboom \.\.\./);
  assert.ok(forms.every((form) => !(session.message as string).includes(form)));
  fake.failService({ on: "Session.getEffectiveUser", plain: "x".repeat(500) });
  assert.ok(((await call("ping")).message as string).length <= 220, "a long explanation is cut");
  fake.failService({ on: "Session.getEffectiveUser", plain: "Service invoked too many times for one day: session." });
  refused(await call("ping"), "quota", /limiting this script/);
  fake.failService({ on: "Session.getEffectiveUser", plain: "Exception: not signed in" });
  refused(await call("createEvent", eventParams()), "internal", /unexpected error: Exception: not signed in/);
  assert.deepEqual(created(), [], "the owner is known before anything is written");
});

test("script: the log has the action and the result, and no personal data", async () => {
  await call("ping");
  await freebusy();
  await call("createEvent", eventParams({ attendees: [{ email: ADA, name: "Ada" }] }));
  await call("createEvent", eventParams({ summary: undefined }));
  await call("sendMail", mailParams({ to: [ADA] }));
  await call("sendMail", mailParams());
  await bridge({ v: 1, secret: "wrong", action: "createEvent", ...eventParams() });
  await bridge({ v: 1, secret: SECRET, action: `evil ${ADA}\nforged line` });
  await bridge("{ broken");
  assert.deepEqual(fake.logs, ["ping ok", "freebusy ok", "createEvent ok", "createEvent bad_request", "sendMail recipient_not_allowed", "sendMail ok", "doPost unauthorized", "doPost bad_request", "doPost bad_request"]);
  assert.ok(fake.logs.every((line) => /^(ping|freebusy|createEvent|sendMail|doPost) [a-z_]+$/.test(line)));
  const everything = fake.logs.join("\n");
  for (const text of [...PRIVATE_TEXT, SECRET, FAKE_OWNER, "primary", "evil", "forged", "Asia/Taipei"]) assert.ok(!everything.includes(text), text);
});

test("script authorizeOnce: touches every service so that Google asks for the permissions now", () => {
  assert.equal(fake.script.run("authorizeOnce()"), null);
  assert.deepEqual(fake.calls, ["Calendar.Events.list", "Calendar.Events.list", "Session.getEffectiveUser", "MailApp.getRemainingDailyQuota"]);
  assert.deepEqual(fake.logs, ["authorizeOnce ok"]);
  fake.logs.length = 0;
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com", "ghost2@group.calendar.google.com"] });
  assert.throws(() => fake.script.run("authorizeOnce()"), /Cannot read calendar number 2, 3 of CALENDAR_IDS/);
  assert.deepEqual(fake.logs, ["authorizeOnce not_found"]);
});

// ---------- what the owner pastes ----------

test("script files: the manifest turns on V8, the Calendar service and an anonymous web app that runs as the owner", () => {
  const manifest: unknown = JSON.parse(readFileSync("google-apps-script/appsscript.json", "utf8"));
  assert.deepEqual(manifest, {
    timeZone: "Etc/UTC",
    dependencies: { enabledAdvancedServices: [{ userSymbol: "Calendar", version: "v3", serviceId: "calendar" }] },
    exceptionLogging: "STACKDRIVER",
    runtimeVersion: "V8",
    webapp: { executeAs: "USER_DEPLOYING", access: "ANYONE_ANONYMOUS" },
  });
});

test("script files: Code.gs is plain ES2019 that survives being pasted, and has the six setup steps", () => {
  const source = readFileSync("google-apps-script/Code.gs", "utf8");
  assert.equal(transformSync(source, { target: "es2019", loader: "js" }).code, transformSync(source, { target: "esnext", loader: "js" }).code, "syntax newer than ES2019");
  assert.ok(!/[^\x00-\x7F]/.test(source), "only ASCII characters");
  assert.doesNotMatch(source, /\b(import|export|require|await)\b|\bconsole\.|UrlFetchApp|GmailApp|\bsetTimeout\b/);
  const header = source.slice(0, source.indexOf("// ---- Settings ----"));
  for (const step of [1, 2, 3, 4, 5, 6]) assert.match(header, new RegExp(`^ \\* +${step}\\. `, "m"), `step ${step}`);
  assert.match(header, /PASTE-A-LONG-RANDOM-STRING-HERE/);
  assert.equal(fake.script.run("[typeof doGet, typeof doPost, typeof authorizeOnce].join()"), "function,function,function");
  assert.deepEqual(source.match(/^const [A-Z_]+ = .*;$/gm)?.slice(0, 6), [
    'const SECRET = "PASTE-A-LONG-RANDOM-STRING-HERE";',
    'const CALENDAR_IDS = ["primary"];',
    "const EXTRA_RECIPIENTS = [];",
    "const MAX_INVITES_PER_DAY = 60;",
    "const MAX_EVENTS_PER_DAY = 200;",
    "const VERSION = 1;",
  ]);
});

// ---------- the adapter: talking to the web app ----------

const bridgeOptions = (options: Partial<AppsScriptOptions> = {}): AppsScriptOptions => ({ url: fake.url, secret: fake.secret, allowLocalhost: true, timeoutMs: 5000, ...options });
const live = (options: Partial<AppsScriptOptions> = {}) => createAppsScript(bridgeOptions(options));

const newEvent = (override: Partial<NewEvent> = {}): NewEvent => ({
  id: "bk7q3m2c9d4e8f1a",
  summary: "標準服務｜王小明",
  description: "預約編號：BK-1234\n服務：標準服務（60 分鐘）",
  location: "台北市信義區松高路 1 號",
  start: at("2026-12-02T10:00:00+08:00"),
  end: at("2026-12-02T11:00:00+08:00"),
  timeZone: "Asia/Taipei",
  extra: { bookingCode: "BK-1234", shopId: "shop1" },
  ...override,
});

// Nothing an error message says may lead to the secret, the deployment, the one-time URL, or the customer.
function assertClean(text: string): void {
  for (const secret of [fake.secret, SECRET, FAKE_DEPLOYMENT, "AKfycb", "user_content_key", "lib=", "http://", "https://", ...PRIVATE_TEXT]) assert.ok(!text.includes(secret), `"${text}" shows ${secret}`);
}

async function expectError(work: Promise<unknown>, expected: { code: CalendarErrorCode; definite: boolean; message?: RegExp }): Promise<CalendarError> {
  let caught: unknown;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CalendarError, `expected a CalendarError, got ${String(caught)}`);
  assert.equal(caught.code, expected.code, caught.message);
  assert.equal(caught.definite, expected.definite, caught.message);
  if (expected.message) assert.match(caught.message, expected.message);
  assertClean(caught.message);
  return caught;
}

// A fetch that never touches the network: the handler decides every answer (or throws).
const PROD_URL = "https://script.google.com/macros/s/AKfycbSTUB0123456789/exec";
const ECHO_URL = "https://script.googleusercontent.com/macros/echo?user_content_key=KEYSTUB0123&lib=LIBSTUB0123";

interface StubCall {
  url: string;
  init: RequestInit;
}

function stubFetch(handler: (call: StubCall, index: number) => Response | Promise<Response>): { fetch: typeof fetch; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const stub = async (input: string, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return handler({ url: String(input), init }, calls.length - 1);
  };
  return { fetch: stub as unknown as typeof fetch, calls };
}

const webPage = (status: number, body: string, type = "text/html; charset=utf-8") => new Response(body, { status, headers: { "content-type": type } });
const scriptSays = (value: unknown, status = 200) => webPage(status, JSON.stringify(value), "application/json; charset=utf-8");
const moved = (status: number, location?: string) => new Response(null, { status, headers: location === undefined ? {} : { location } });
/** The first request gets Google's 302 to the one-time URL, the second the script's output. */
const viaEcho = (reply: () => Response) => (call: StubCall) => (call.init.method === "POST" ? moved(302, ECHO_URL) : reply());
const GOOD = { ok: true, owner: FAKE_OWNER, version: 1 };

function stubbed(handler: (call: StubCall, index: number) => Response | Promise<Response>, options: Partial<AppsScriptOptions> = {}) {
  const stub = stubFetch(handler);
  return { ...createAppsScript({ url: PROD_URL, secret: SECRET, fetch: stub.fetch, timeoutMs: 2000, ...options }), calls: stub.calls };
}

const mail = (override: Partial<OutgoingMail> = {}): OutgoingMail => ({ fromName: "晨光小舖", fromEmail: "bot@gmail.example", to: FAKE_OWNER, subject: "新預約：王小明", text: "標準服務 12/2 10:00", html: "<p>標準服務</p>", ...override });

test("adapter: only a script.google.com web app URL is accepted, and the error never shows what was given", () => {
  const id = "AKfycbzExample_id-1234567890";
  for (const url of [`https://script.google.com/macros/s/${id}/exec`, `https://script.google.com/a/macros/shop.example/s/${id}/exec`, `https://script.google.com/a/shop.example/macros/s/${id}/exec`, `  https://script.google.com/macros/s/${id}/exec\n`]) {
    assert.ok(new AppsScriptClient({ url, secret: SECRET }) instanceof AppsScriptClient, url);
  }
  const hidden = "AKfycbSECRETDEPLOYMENT";
  const bad = [
    "", "   ", `script.google.com/macros/s/${hidden}/exec`, `http://script.google.com/macros/s/${hidden}/exec`, `https://script.google.com/macros/s/${hidden}/dev`, `https://script.google.com/macros/s/${hidden}/exec/`,
    `https://script.google.com/macros/s/${hidden}/exec?x=1`, `https://script.google.com/macros/s/${hidden}/exec#top`, "https://script.google.com/macros/s//exec", `https://script.google.com/macros/${hidden}/exec`,
    `https://script.google.com/macros/s/${hidden} x/exec`, `https://script.google.com:8443/macros/s/${hidden}/exec`, `https://script.google.com.evil.example/macros/s/${hidden}/exec`,
    `https://script.google.com@evil.example/macros/s/${hidden}/exec`, `https://evil.example/macros/s/${hidden}/exec`, `https://script.googleusercontent.com/macros/s/${hidden}/exec`,
    `https://docs.google.com/macros/s/${hidden}/exec`, `https://SCRIPT.GOOGLE.COM/macros/s/${hidden}/exec`, `https://script.google.com/a/macros/-bad/s/${hidden}/exec`,
    `https://script.google.com/macros/s/${hidden}/exec/extra`, `http://127.0.0.1:8080/macros/s/${hidden}/exec`, `http://localhost/macros/s/${hidden}/exec`,
  ];
  for (const url of bad) {
    assert.throws(
      () => new AppsScriptClient({ url, secret: SECRET }),
      (error: unknown) => error instanceof Error && /must look like https:\/\/script\.google\.com\/macros\/s\/<deployment id>\/exec/.test(error.message) && !error.message.includes(hidden),
      url,
    );
  }
  assert.throws(() => createAppsScript({ url: "nonsense", secret: SECRET }), /must look like/);
  assert.throws(() => new AppsScriptClient({ url: undefined as unknown as string, secret: SECRET }), /must look like/);
  for (const secret of ["", undefined as unknown as string]) assert.throws(() => new AppsScriptClient({ url: PROD_URL, secret }), /secret is empty/);
});

test("adapter: localhost URLs need allowLocalhost, and nothing else is let through by it", () => {
  const local = ["http://127.0.0.1:8080/macros/s/AKfycbLOCAL/exec", "http://localhost/macros/s/AKfycbLOCAL/exec", "https://localhost:9443/a/macros/shop.example/s/AKfycbLOCAL/exec", "http://127.0.0.1/macros/s/AKfycbLOCAL/exec"];
  for (const url of local) {
    assert.throws(() => new AppsScriptClient({ url, secret: SECRET }), /must look like/, url);
    assert.ok(new AppsScriptClient({ url, secret: SECRET, allowLocalhost: true }) instanceof AppsScriptClient, url);
  }
  const elsewhere = ["http://evil.example/macros/s/AKfycbLOCAL/exec", "http://127.0.0.1.evil.example/macros/s/AKfycbLOCAL/exec", "http://127.0.0.1@evil.example/macros/s/AKfycbLOCAL/exec", "http://0.0.0.0:80/macros/s/AKfycbLOCAL/exec", "http://[::1]:80/macros/s/AKfycbLOCAL/exec", "ftp://127.0.0.1/macros/s/AKfycbLOCAL/exec", "http://127.0.0.1:8080/other/s/AKfycbLOCAL/exec", "http://127.0.0.1:8080/macros/s/AKfycbLOCAL/dev"];
  for (const url of elsewhere) assert.throws(() => new AppsScriptClient({ url, secret: SECRET, allowLocalhost: true }), /must look like/, url);
  assert.ok(new AppsScriptClient({ url: PROD_URL, secret: SECRET, allowLocalhost: true }) instanceof AppsScriptClient, "the real URL still works");
});

test("adapter: the timeout is 25 seconds unless a sensible number is given", () => {
  const timeout = (timeoutMs: number | undefined) => new AppsScriptClient({ url: PROD_URL, secret: SECRET, timeoutMs }).timeoutMs;
  assert.equal(timeout(undefined), 25_000);
  for (const bad of [Number.NaN, 0, -5, 0.4, Number.POSITIVE_INFINITY]) assert.equal(timeout(bad), 25_000, String(bad));
  assert.equal(timeout(150), 150);
  assert.equal(timeout(150.4), 150);
  assert.equal(timeout(1), 1);
  assert.equal(timeout(1e12), 2_147_483_647);
});

test("adapter: a request is a POST of JSON sent as text/plain, the secret is in its body only, and Google's redirect is followed with a bare GET", async () => {
  const seen: Array<{ url: string; method?: string; headers: Headers; body: string; redirect?: string }> = [];
  const recording = ((input: string, init: RequestInit = {}) => {
    seen.push({ url: String(input), method: init.method, headers: new Headers(init.headers), body: String(init.body ?? ""), redirect: init.redirect });
    return fetch(input, init);
  }) as unknown as typeof fetch;
  const { calendar } = live({ fetch: recording });
  assert.equal((await calendar.ping(primary)).ok, true);
  assert.equal(seen.length, 2);
  const [first, second] = seen;
  assert.equal(first.url, fake.url);
  assert.equal(first.method, "POST");
  assert.equal(first.redirect, "manual");
  assert.deepEqual([...first.headers.keys()].sort(), ["accept", "content-type"], "no cookies, no authorization");
  assert.equal(first.headers.get("content-type"), "text/plain;charset=utf-8");
  assert.deepEqual(JSON.parse(first.body), { v: 1, secret: SECRET, action: "ping" });
  assert.match(second.url, /^http:\/\/127\.0\.0\.1:\d+\/macros\/echo\?user_content_key=[\w-]+&lib=[\w-]+$/);
  assert.equal(second.method, "GET");
  assert.equal(second.redirect, "manual");
  assert.equal(second.body, "");
  assert.deepEqual([...second.headers.keys()], ["accept"]);
  assert.ok(!seen.slice(1).some((s) => JSON.stringify(s).includes(SECRET)));
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path} ${r.status}`), [`POST /macros/s/${FAKE_DEPLOYMENT}/exec 302`, "GET /macros/echo 200"]);
  assert.ok(!fake.requests[0].query);
});

test("adapter: every call sends exactly the parameters of the protocol", async () => {
  const bodies: Json[] = [];
  const recording = ((input: string, init: RequestInit = {}) => {
    if (init.method === "POST") bodies.push(JSON.parse(String(init.body)) as Json);
    return fetch(input, init);
  }) as unknown as typeof fetch;
  const { calendar, client } = live({ fetch: recording });
  const event = newEvent({ attendees: [{ email: ADA, name: "Ada Lovelace" }, { email: "grace@example.com" }, { email: "alan@example.com", name: "" }] });
  await calendar.busy(shopCalendar, DEC2.from, DEC2.to);
  await calendar.createEvent(shopCalendar, event);
  await calendar.createEvent(primary, newEvent({ id: "plain00001", location: undefined, extra: {}, attendees: [] }));
  await calendar.createEvent(primary, newEvent({ id: "plain00002", location: "", extra: undefined, attendees: undefined }));
  await calendar.ping(primary);
  await client.ping();
  const head = { v: 1, secret: SECRET };
  const plain = { summary: event.summary, description: event.description, start: "2026-12-02T02:00:00.000Z", end: "2026-12-02T03:00:00.000Z", timeZone: "Asia/Taipei" };
  assert.deepEqual(bodies, [
    { ...head, action: "freebusy", calendarId: SHOP_CALENDAR, timeMin: "2026-12-01T16:00:00.000Z", timeMax: "2026-12-02T16:00:00.000Z" },
    {
      ...head,
      action: "createEvent",
      calendarId: SHOP_CALENDAR,
      id: "bk7q3m2c9d4e8f1a",
      ...plain,
      location: "台北市信義區松高路 1 號",
      extra: { bookingCode: "BK-1234", shopId: "shop1" },
      attendees: [{ email: ADA, name: "Ada Lovelace" }, { email: "grace@example.com" }, { email: "alan@example.com" }],
    },
    { ...head, action: "createEvent", calendarId: "primary", id: "plain00001", ...plain },
    { ...head, action: "createEvent", calendarId: "primary", id: "plain00002", ...plain },
    { ...head, action: "ping" },
    { ...head, action: "ping" },
  ]);
});

test("adapter: Google's redirect is followed with a bare GET, whatever its status", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { client, calls } = stubbed((call) => (call.init.method === "POST" ? moved(status, ECHO_URL) : scriptSays({ ...GOOD, calendars: [] })));
    await client.ping();
    assert.equal(calls.length, 2, String(status));
    assert.equal(calls[1].url, ECHO_URL);
    assert.equal(calls[1].init.method, "GET");
    assert.equal(calls[1].init.body, undefined);
    assert.deepEqual(Object.keys(calls[1].init.headers as object), ["accept"]);
    assert.equal(calls[1].init.redirect, "manual");
    assert.equal(calls.filter((c) => JSON.stringify(c).includes(SECRET)).length, 1, "the secret is in the first request only");
  }
});

test("adapter: it follows a redirect to script.google.com or script.googleusercontent.com, absolute or relative", async () => {
  const targets: Array<[string, string]> = [
    [ECHO_URL, ECHO_URL],
    ["/macros/echo?user_content_key=k&lib=l", "https://script.google.com/macros/echo?user_content_key=k&lib=l"],
    ["https://script.google.com/a/macros/shop.example/echo?x=1", "https://script.google.com/a/macros/shop.example/echo?x=1"],
    ["https://script.googleusercontent.com:443/macros/echo", "https://script.googleusercontent.com/macros/echo"],
    ["echo?x=1", "https://script.google.com/macros/s/AKfycbSTUB0123456789/echo?x=1"],
  ];
  for (const [location, followed] of targets) {
    const { client, calls } = stubbed((call) => (call.init.method === "POST" ? moved(302, location) : scriptSays({ ...GOOD, calendars: [] })));
    await client.ping();
    assert.deepEqual(calls.map((c) => c.url), [PROD_URL, followed], location);
  }
});

test("adapter: a redirect to any other address is not followed, and nothing is sent there", async () => {
  const refusals = [
    "https://evil.example/macros/echo?user_content_key=k", "http://script.google.com/macros/echo?x=1", "http://script.googleusercontent.com/macros/echo", "https://script.google.com:8443/macros/echo",
    "https://script.google.com.evil.example/macros/echo", "https://evilscript.googleusercontent.com/macros/echo", "https://script.google.com@evil.example/macros/echo", "https://user:pw@script.google.com/macros/echo",
    "//evil.example/macros/echo", "https://docs.google.com/macros/echo", "https://script.google.com./macros/echo", "ftp://script.google.com/macros/echo", "javascript:alert(1)", "data:text/plain,hi",
    "https://127.0.0.1/macros/echo", "http://127.0.0.1:1234/macros/echo", "http://localhost/macros/echo",
  ];
  for (const location of refusals) {
    const { calendar, client, calls } = stubbed(() => moved(302, location));
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /^Google redirected to [^ ]+: not followed \(only script\.google\.com and script\.googleusercontent\.com are\)$/ });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /not followed \(only script\.google\.com and script\.googleusercontent\.com are\); the event may or may not have been created$/ });
    await expectError(client.call("sendMail", {}, { unclear: "the e-mail may or may not have been sent", hide: [] }), { code: "unavailable", definite: false });
    assert.equal(calls.length, 3, `${location}: one POST per call and no second request`);
    assert.ok(calls.every((c) => c.url === PROD_URL && c.init.method === "POST"), location);
  }
  const noWhere = [moved(302), moved(302, "http://[broken")];
  for (const reply of noWhere) {
    const { calendar, calls } = stubbed(() => reply.clone());
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /HTTP 302 with a redirect that cannot be followed/ });
    assert.equal(calls.length, 1);
  }
});

test("adapter: a redirect to the sign-in page means nothing ran, and says what to change", async () => {
  const location = "https://accounts.google.com/ServiceLogin?service=wise&continue=https%3A%2F%2Fscript.google.com%2Fmacros%2Fs%2FREDACTED%2Fexec";
  const { calendar, client, calls } = stubbed(() => moved(302, location));
  const message = /Google asks for a sign-in: open Deploy > Manage deployments > Edit and set "Who has access" to Anyone, then deploy a New version/;
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message });
  await expectError(calendar.createEvent(primary, newEvent()), { code: "auth", definite: true, message });
  await expectError(client.call("sendMail", {}, { unclear: "the e-mail may or may not have been sent", hide: [] }), { code: "auth", definite: true, message });
  assert.equal(calls.length, 3);
  const later = stubbed((call) => (call.init.method === "POST" ? moved(302, ECHO_URL) : moved(302, location)));
  await expectError(later.calendar.createEvent(primary, newEvent()), { code: "auth", definite: false, message: /sign-in.*the event may or may not have been created/ });
  assert.equal(later.calls.length, 2, "the sign-in page after the script ran is no proof that nothing was written");
});

test("adapter: no more than three redirects are followed", async () => {
  for (const redirects of [3, 4]) {
    let hop = 0;
    const { calendar, calls } = stubbed((call) => {
      hop = call.init.method === "POST" ? 1 : hop + 1;
      return hop <= redirects ? moved(302, `${ECHO_URL}&hop=${hop}`) : scriptSays({ ...GOOD, busy: [], id: "bk7q3m2c9d4e8f1a", existed: false });
    });
    if (redirects === 3) {
      assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), []);
      assert.equal(calls.length, 4);
      assert.deepEqual(calls.slice(1).map((c) => c.init.method), ["GET", "GET", "GET"]);
    } else {
      await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /redirected more than 3 times/ });
      await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /redirected more than 3 times; the event may or may not/ });
      assert.equal(calls.length, 8, "the fourth redirect is not followed");
    }
  }
});

test("adapter: against the fake, a redirect to another host is not followed and nothing is sent there", async () => {
  const { calendar } = live();
  fake.fail({ kind: "foreign-redirect" });
  const ping = await calendar.ping(primary);
  assert.equal(ping.ok, false);
  assert.match(ping.detail, /not followed \(only script\.google\.com and script\.googleusercontent\.com are\)/);
  fake.fail({ kind: "foreign-redirect", runScript: true });
  await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /not followed \(only .*\); the event may or may not have been created$/ });
  assert.deepEqual(fake.foreign.requests, [], "the other host received nothing: no request, no secret");
  assert.equal(created().length, 1, "the script had run");
  const retry = await calendar.createEvent(primary, newEvent());
  assert.deepEqual([retry.existed, retry.invited], [true, false]);
});

test("adapter: redirects through the fake, in every form, end in the script's answer", async () => {
  for (const redirects of [1, 2, 3]) {
    fake.fail({ kind: "chain", redirects });
    assert.deepEqual(await live().calendar.busy(primary, DEC2.from, DEC2.to), [], `${redirects} redirects`);
  }
  fake.fail({ kind: "chain", redirects: 4 });
  const { calendar } = live();
  await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /redirected more than 3 times/ });
  assert.equal(created().length, 1);
  fake.absoluteLocations = true;
  assert.equal((await calendar.ping(primary)).ok, true, "an absolute Location works as well as a path");
  fake.absoluteLocations = false;
  assert.equal((await live({ url: fake.workspaceUrl }).calendar.ping(primary)).ok, true, "the Google Workspace form of the URL works");
});

// ---------- ADAPTER_TESTS_B ----------

test("adapter: Google's own error pages say what to fix, and only a page that came before the script ran is called definite", async () => {
  const page = (kind: FakeFault["kind"], extra: Partial<FakeFault> = {}): FakeFault => ({ kind, ...extra });
  const rows: Array<[string, FakeFault, CalendarErrorCode, boolean, RegExp]> = [
    ["a redirect to the sign-in page", page("signin"), "auth", true, /^Google asks for a sign-in: open Deploy > Manage deployments > Edit and set "Who has access" to Anyone, then deploy a New version/],
    ["the sign-in page", page("signin-page"), "auth", true, /^Google asks for a sign-in: open Deploy/],
    ["authorization required", page("authorization"), "auth", true, /^the script has not been given permission yet: open it in the script editor, run authorizeOnce and approve the permissions, then deploy a New version/],
    ["no doPost function", page("no-do-post"), "unavailable", true, /^the web app has no doPost function: paste the complete Code\.gs into the project and deploy a New version/],
    ["unable to open the file", page("unable-to-open"), "not_found", true, /^Google cannot open the web app: check the URL, and that the deployment still exists/],
    ["some other page", page("html"), "unavailable", false, /^Google answered with something that is not the script's JSON \(HTTP 200, "Something went wrong"\)/],
    ["text that is not JSON", page("bad-json", { stage: "exec" }), "unavailable", false, /^Google answered with something that is not the script's JSON \(HTTP 200\)/],
    ["HTTP 500", page("http", { status: 500 }), "unavailable", false, /^Google Apps Script is not available right now \(HTTP 500, "Error 500"\)/],
    ["HTTP 503", page("http", { status: 503 }), "unavailable", false, /\(HTTP 503/],
    ["HTTP 429", page("http", { status: 429 }), "unavailable", false, /\(HTTP 429/],
    ["HTTP 408", page("http", { status: 408 }), "unavailable", false, /\(HTTP 408/],
    ["HTTP 400", page("http", { status: 400 }), "unavailable", false, /\(HTTP 400/],
    ["HTTP 405", page("http", { status: 405 }), "unavailable", false, /\(HTTP 405/],
    ["HTTP 401", page("http", { status: 401 }), "auth", true, /^Google refused the request \(HTTP 401\): is the web app shared with "Anyone"\?/],
    ["HTTP 403", page("http", { status: 403 }), "auth", true, /^Google refused the request \(HTTP 403\)/],
    ["HTTP 404", page("http", { status: 404 }), "not_found", true, /^Google cannot find the web app \(HTTP 404\): check the URL, and that the deployment still exists/],
    ["HTTP 410", page("http", { status: 410 }), "not_found", true, /^Google cannot find the web app \(HTTP 410\)/],
  ];
  const { calendar, client } = live();
  const mailer = new ScriptMailer(client);
  for (const [index, [label, fault, code, writeDefinite, message]] of rows.entries()) {
    fake.fail(fault);
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code, definite: true, message });
    fake.fail(fault);
    await expectError(calendar.createEvent(primary, newEvent({ id: `page${String(index).padStart(4, "0")}` })), { code, definite: writeDefinite, message });
    assert.equal(created().length, 0, `${label}: the script did not run`);
    fake.fail(fault);
    const ping = await calendar.ping(primary);
    assert.equal(ping.ok, false, label);
    assert.match(ping.detail, message, label);
    fake.fail(fault);
    await assert.rejects(mailer.send(mail()), (error: unknown) => error instanceof Error && message.test(error.message) && (writeDefinite || /; the e-mail may or may not have been sent$/.test(error.message)), label);
    assert.equal(fake.mails.length, 0, label);
  }
  assert.equal(fake.requests.filter((r) => r.path.endsWith("/exec")).length, rows.length * 4);
});

test("adapter: Google's own error pages are recognised by what they say, in their usual wordings", async () => {
  const wordings: Array<[string, string, CalendarErrorCode, RegExp]> = [
    ["<html><body><div>Authorization required</div></body></html>", "authorization", "auth", /given permission/],
    ["<div>Authorization is required to perform that action.</div>", "authorization", "auth", /given permission/],
    ["<p>This app needs permission to access your data. Review permissions</p>", "authorization", "auth", /given permission/],
    ["<p>The script requires authorization.</p>", "authorization", "auth", /given permission/],
    ["<title>Error</title><div>Script function not found: doGet</div>", "doGet", "unavailable", /no doGet function/],
    ["<div>script function not found:doPost</div>", "doPost", "unavailable", /no doPost function/],
    ["<title>Page Not Found</title>Sorry, unable to open the file at present. Please check the address and try again.", "open", "not_found", /cannot open the web app/],
    ["<title>Sign in - Google Accounts</title><form>...</form>", "sign", "auth", /sign-in/],
    ['<a href="https://accounts.google.com/ServiceLogin?x=1">go</a>', "sign", "auth", /sign-in/],
    ['<a href="https://accounts.google.com/v3/signin/identifier">go</a>', "sign", "auth", /sign-in/],
    ["<title>Error</title>TypeError: Cannot read properties of undefined (line 12, file \"Code\")", "other", "unavailable", /not the script's JSON \(HTTP 200, "Error"\)/],
    ["<html>no title at all</html>", "other", "unavailable", /^Google answered with something that is not the script's JSON \(HTTP 200\)(; the event may or may not have been created)?$/],
    ["plain words", "other", "unavailable", /not the script's JSON \(HTTP 200\)/],
  ];
  for (const [body, label, code, message] of wordings) {
    const { calendar } = stubbed(() => webPage(200, body));
    const error = await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code, definite: true, message });
    assert.ok(!error.message.includes("Cannot read properties"), `${label}: the page's own text is not repeated`);
    const written = stubbed(() => webPage(200, body));
    await expectError(written.calendar.createEvent(primary, newEvent()), { code, definite: ["authorization", "doGet", "doPost", "open", "sign"].includes(label), message });
  }
  const long = stubbed(() => webPage(200, `<title>${"x".repeat(300)}</title>`));
  const title = await expectError(long.calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true });
  assert.ok(title.message.length < 140, "a long title is not copied");
  const leaking = stubbed(() => webPage(200, `<title>Error ${SECRET}</title>`));
  await expectError(leaking.calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /HTTP 200, "Error …"\)/ });
});

test("adapter: when the answer to a booking is lost the outcome is unknown, and trying again with the same id never makes a second event", async () => {
  const lost: Array<[string, FakeFault, CalendarErrorCode, RegExp]> = [
    ["the connection drops after the script ran", { kind: "drop", runScript: true }, "unavailable", /UND_ERR_SOCKET/],
    ["Google answers 502 after the script ran", { kind: "http", status: 502, runScript: true }, "unavailable", /HTTP 502/],
    ["Google answers a page after the script ran", { kind: "html", runScript: true }, "unavailable", /not the script's JSON/],
    ["the one-time URL is already gone", { kind: "broken-echo" }, "not_found", /cannot open the web app/],
    ["the one-time URL answers an error", { kind: "http", status: 500, stage: "echo" }, "unavailable", /HTTP 500/],
    ["the one-time URL answers 'unable to open'", { kind: "unable-to-open", stage: "echo" }, "not_found", /cannot open/],
    ["the one-time URL answers an authorization page", { kind: "authorization", stage: "echo" }, "auth", /permission/],
    ["the one-time URL answers a sign-in page", { kind: "signin-page", stage: "echo" }, "auth", /sign-in/],
    ["the one-time URL answers text that is not JSON", { kind: "bad-json" }, "unavailable", /not the script's JSON/],
    ["the one-time URL drops the connection", { kind: "drop", stage: "echo" }, "unavailable", /UND_ERR_SOCKET/],
  ];
  const { calendar } = live();
  for (const [index, [label, fault, code, message]] of lost.entries()) {
    const event = newEvent({ id: `lost${String(index).padStart(4, "0")}`, attendees: [{ email: ADA }] });
    fake.fail(fault);
    await expectError(calendar.createEvent(primary, event), { code, definite: false, message: new RegExp(`${message.source}.*; the event may or may not have been created$`) });
    assert.equal(created().filter((e) => e.id === event.id).length, 1, `${label}: Google had the booking after all`);
    const again = await calendar.createEvent(primary, event);
    assert.deepEqual([again.existed, again.invited], [true, true], label);
    assert.equal(created().filter((e) => e.id === event.id).length, 1, `${label}: still one event`);
  }
  assert.equal(created().length, lost.length);

  // No answer at all.
  const impatient = live({ timeoutMs: 200 }).calendar;
  for (const [label, fault] of [["at the web app", { kind: "hang", runScript: true }], ["at the one-time URL", { kind: "hang", stage: "echo" }]] as Array<[string, FakeFault]>) {
    const event = newEvent({ id: `hang${label.length}000` });
    fake.fail(fault);
    await expectError(impatient.createEvent(primary, event), { code: "unavailable", definite: false, message: /no answer within 200 ms; the event may or may not have been created/ });
    assert.equal((await calendar.createEvent(primary, event)).existed, true, label);
  }
});

test("adapter: a dropped connection is never called definite for a booking, even when nothing ran", async () => {
  fake.fail({ kind: "drop" });
  const { calendar } = live();
  await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /UND_ERR_SOCKET; the event may or may not have been created/ });
  assert.deepEqual(created(), [], "nothing ran this time, but the adapter cannot know");
  fake.fail({ kind: "drop" });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /UND_ERR_SOCKET$/ });
});

test("adapter: every error code of the script becomes the right CalendarError", async () => {
  const table: Array<[string, CalendarErrorCode, boolean]> = [
    ["unauthorized", "auth", true],
    ["bad_request", "rejected", true],
    ["calendar_not_allowed", "rejected", true],
    ["recipient_not_allowed", "rejected", true],
    ["not_found", "not_found", true],
    ["quota", "unavailable", true],
    ["internal", "unavailable", false],
    ["something_new", "unavailable", false],
    ["", "unavailable", false],
  ];
  for (const [error, code, writeDefinite] of table) {
    const { calendar, client } = stubbed(viaEcho(() => scriptSays({ ok: false, error, message: "the script says so." })));
    const prefix = `^the Apps Script bridge answered ${error || "an error"}: the script says so`;
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code, definite: true, message: new RegExp(`${prefix}$`) });
    await expectError(calendar.createEvent(primary, newEvent()), { code, definite: writeDefinite, message: new RegExp(`${prefix}${writeDefinite ? "" : "; the event may or may not have been created"}$`) });
    await expectError(client.call("sendMail", {}, { unclear: "the e-mail may or may not have been sent", hide: [] }), { code, definite: writeDefinite });
    const ping = await calendar.ping(primary);
    assert.equal(ping.ok, false);
    assert.match(ping.detail, new RegExp(prefix));
  }
});

test("adapter: what the script says is shown tidied, cut short, and without the secret or the customer's text", async () => {
  const event = newEvent({ attendees: [{ email: ADA, name: "Ada Lovelace" }] });
  const echoed = [SECRET, encodeURIComponent(SECRET), event.summary, event.description, "預約編號：BK-1234", ADA, "Ada Lovelace", event.location!].join(" | ");
  const { calendar } = stubbed(viaEcho(() => scriptSays({ ok: false, error: "bad_request", message: `Odd value:  ${echoed}\n\n  and more...` })));
  const error = await expectError(calendar.createEvent(primary, event), { code: "rejected", definite: true, message: /^the Apps Script bridge answered bad_request: Odd value: .* and more$/ });
  assert.doesNotMatch(error.message, /\.\.$/);
  assert.ok(error.message.split("…").length - 1 >= 8, "every echoed piece is cut out");
  const noText = [{ ok: false, error: "bad_request" }, { ok: false, error: "bad_request", message: 42 }, { ok: false, error: "bad_request", message: null }];
  for (const reply of noText) {
    const stub = stubbed(viaEcho(() => scriptSays(reply)));
    await expectError(stub.calendar.busy(primary, DEC2.from, DEC2.to), { code: "rejected", definite: true, message: /^the Apps Script bridge answered bad_request: no explanation$/ });
  }
  const long = stubbed(viaEcho(() => scriptSays({ ok: false, error: "internal", message: `${"y".repeat(5000)}` })));
  const cut = await expectError(long.calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /answered internal: y+…$/ });
  assert.ok(cut.message.length < 340, `${cut.message.length} characters`);
  const mailError = stubbed(viaEcho(() => scriptSays({ ok: false, error: "internal", message: `Google could not send the e-mail: ${mail().subject} ${mail().text} ${mail().html} ${FAKE_OWNER} ${mail().fromName}` })));
  await assert.rejects(new ScriptMailer(mailError.client).send(mail({ replyTo: ADA })), (thrown: unknown) => thrown instanceof Error && !PRIVATE_TEXT.some((text) => thrown.message.includes(text)) && !thrown.message.includes("晨光小舖"));
});

test("adapter: an answer that is not the script's, or is of another version, is not trusted", async () => {
  const notTheScript: Array<[string, () => Response]> = [
    ["a JSON list", () => scriptSays([1, 2])],
    ["a JSON object without ok", () => scriptSays({ busy: [] })],
    ["ok that is not a boolean", () => scriptSays({ ...GOOD, ok: "yes" })],
    ["an empty answer", () => webPage(200, "", "text/plain")],
    ["broken JSON", () => webPage(200, '{"ok":true,', "application/json")],
    ["a good-looking answer with HTTP 503", () => scriptSays({ ...GOOD, busy: [] }, 503)],
    ["a good-looking answer with HTTP 201", () => scriptSays({ ...GOOD, busy: [] }, 201)],
  ];
  for (const [label, reply] of notTheScript) {
    const { calendar, client } = stubbed(viaEcho(reply));
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /^(Google answered with something that is not the script's JSON|Google Apps Script is not available right now) \(HTTP \d+\)$/ });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false });
    assert.equal(client.ownerEmail(), undefined, `${label}: nothing is learnt from it`);
  }
  for (const version of [0, 2, 1.5, "1", null, undefined]) {
    const body = { ok: true, owner: FAKE_OWNER, calendars: [{ id: "primary", name: "n", timeZone: "UTC" }], busy: [], id: newEvent().id, existed: false, ...(version === undefined ? {} : { version }) };
    const { calendar, client } = stubbed(viaEcho(() => scriptSays(body)));
    const found = typeof version === "number" ? `version ${version}` : "an unknown version";
    const message = new RegExp(`^the Apps Script bridge runs ${found} of the protocol and this app needs version 1: redeploy the latest Code\\.gs as a New version \\(Deploy > Manage deployments > Edit > Version: New version > Deploy\\)`);
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: new RegExp(`${message.source}; the event may or may not have been created$`) });
    const ping = await calendar.ping(primary);
    assert.equal(ping.ok, false);
    assert.match(ping.detail, /redeploy the latest Code\.gs as a New version/);
    await assert.rejects(new ScriptMailer(client).verify(), /redeploy the latest Code\.gs as a New version/);
    assert.equal(client.ownerEmail(), undefined, "an answer of the wrong version is not trusted");
  }
  // A script of another version refuses our requests altogether, and says which version it speaks.
  fake.configure({ version: 2 });
  await expectError(live().calendar.busy(primary, DEC2.from, DEC2.to), { code: "rejected", definite: true, message: /answered bad_request: this script speaks protocol version 2, not the one the booking app uses: paste the Code\.gs that comes with the app and deploy a New version$/ });
  assert.match((await live().calendar.ping(primary)).detail, /this script speaks protocol version 2/);
  assert.deepEqual(created(), []);
});

test("adapter: a failed request that never reached Google is definite, a failed answer never is", async () => {
  const failing = (cause: unknown) => () => {
    throw Object.assign(new TypeError("fetch failed"), cause === undefined ? {} : { cause });
  };
  const withCode = (code: string) => Object.assign(new Error("boom"), { code });
  const before = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"];
  const during = ["ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT", "EPIPE", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ERR_SSL_PROTOCOL_ERROR"];
  const where = /^cannot reach the Apps Script web app \(script\.google\.com …\/exec\): /;
  for (const code of before) {
    const { calendar, client } = stubbed(failing(withCode(code)));
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: new RegExp(`${where.source}${code}$`) });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: true, message: new RegExp(`${where.source}${code}$`) });
    await expectError(client.call("sendMail", {}, { unclear: "the e-mail may or may not have been sent", hide: [] }), { code: "unavailable", definite: true });
    // After the script has answered with its redirect, the same trouble proves nothing.
    const later = stubbed((call) => (call.init.method === "POST" ? moved(302, ECHO_URL) : failing(withCode(code))()));
    await expectError(later.calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: new RegExp(`${where.source}${code}; the event may or may not have been created$`) });
  }
  for (const code of during) {
    const { calendar } = stubbed(failing(withCode(code)));
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: new RegExp(`${where.source}${code}$`) });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: new RegExp(`${where.source}${code}; the event may or may not have been created$`) });
  }
  for (const cause of [undefined, "text", { code: 5 }, null]) {
    const { calendar } = stubbed(failing(cause));
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /: network error; the event may/ });
  }
  const odd = stubbed(() => {
    throw "boom";
  });
  await expectError(odd.calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /: network error;/ });
  const timedOut = stubbed(() => {
    throw new DOMException("timed out", "TimeoutError");
  });
  await expectError(timedOut.calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /: no answer within 2000 ms; the event/ });
  const cancelled = stubbed(() => {
    throw new DOMException("stopped", "AbortError");
  });
  await expectError(cancelled.calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /: the request was cancelled$/ });
  // The answer breaks off in the middle.
  const broken = stubbed(viaEcho(() => new Response(new ReadableStream({ start: (controller) => controller.error(new Error("socket hang up")) }), { status: 200 })));
  await expectError(broken.calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /: network error; the event may or may not/ });
});

test("adapter: a web app that cannot be reached at all is 'unavailable' without the script's address, and a refused connection is definite", async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolve(free));
    });
  });
  const { calendar, client } = createAppsScript({ url: `http://127.0.0.1:${port}/macros/s/AKfycbGONE/exec`, secret: SECRET, allowLocalhost: true, timeoutMs: 3000 });
  const message = new RegExp(`cannot reach the Apps Script web app \\(127\\.0\\.0\\.1:${port} …/exec\\): ECONNREFUSED`);
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message });
  await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: true, message });
  await assert.rejects(new ScriptMailer(client).send(mail()), message);
  const ping = await calendar.ping(primary);
  assert.equal(ping.ok, false);
  assert.match(ping.detail, message);
  assert.equal(client.ownerEmail(), undefined);
});

test("adapter: no answer within the timeout is 'unavailable', for the whole round trip and not for each request", async () => {
  fake.fail({ kind: "hang" });
  const started = Date.now();
  const { calendar } = live({ timeoutMs: 150 });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /^cannot reach the Apps Script web app \(127\.0\.0\.1:\d+ …\/exec\): no answer within 150 ms$/ });
  assert.ok(Date.now() - started < 3000);
  fake.fail({ kind: "hang", stage: "echo" });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /no answer within 150 ms/ });

  // Each request is quick enough on its own, the two together are not.
  const slow = live({ timeoutMs: 250 });
  fake.fail({ kind: "delay", ms: 150 });
  fake.fail({ kind: "delay", ms: 150, stage: "echo" });
  await expectError(slow.calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /no answer within 250 ms; the event may or may not have been created/ });
  fake.fail({ kind: "delay", ms: 60 });
  fake.fail({ kind: "delay", ms: 60, stage: "echo" });
  assert.equal((await slow.calendar.ping(primary)).ok, true, "a slow answer inside the limit is fine");
});

test("adapter close: stops the calls that are still waiting, and the client works again afterwards", async () => {
  fake.fail({ kind: "hang", times: 2 });
  const { calendar, client } = live({ timeoutMs: 10_000 });
  const reading = expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /: the request was cancelled$/ });
  const writing = expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /: the request was cancelled; the event may or may not have been created$/ });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const started = Date.now();
  calendar.close();
  await Promise.all([reading, writing]);
  assert.ok(Date.now() - started < 2000);
  assert.equal((await calendar.ping(primary)).ok, true);
  assert.equal(client.close(), undefined);
  assert.equal(new ScriptMailer(client).close(), undefined);
});

// ---------- the calendar ----------

test("adapter busy: real busy time comes back as intervals in order, as the script reports it", async () => {
  fake.addBusy("primary", at("2026-12-02T10:00:00Z"), at("2026-12-02T11:00:00Z"));
  fake.addBusy("primary", at("2026-12-02T02:00:00Z"), at("2026-12-02T03:00:00Z"));
  fake.addTransparent("primary", at("2026-12-02T04:00:00Z"), at("2026-12-02T05:00:00Z"));
  fake.addDeclined("primary", at("2026-12-02T06:00:00Z"), at("2026-12-02T07:00:00Z"));
  fake.addCancelled("primary", "cancelled01", at("2026-12-02T08:00:00Z"), at("2026-12-02T09:00:00Z"));
  fake.addAllDay("primary", "2026-12-05");
  fake.addBusy(SHOP_CALENDAR, at("2026-12-02T12:00:00Z"), at("2026-12-02T13:00:00Z"));
  const { calendar } = live();
  assert.equal(calendar.kind, "script");
  assert.equal(calendar.invitesGuests, true);
  assert.deepEqual(await calendar.busy(primary, at("2026-12-01T00:00:00Z"), at("2026-12-31T00:00:00Z")), [
    { start: at("2026-12-02T02:00:00Z"), end: at("2026-12-02T03:00:00Z") },
    { start: at("2026-12-02T10:00:00Z"), end: at("2026-12-02T11:00:00Z") },
    { start: at("2026-12-04T16:00:00Z"), end: at("2026-12-05T16:00:00Z") },
  ]);
  assert.deepEqual(await calendar.busy(shopCalendar, DEC2.from, DEC2.to), [{ start: at("2026-12-02T12:00:00Z"), end: at("2026-12-02T13:00:00Z") }]);
  assert.deepEqual(await calendar.busy(primary, DEC2.from + 20 * DAY, DEC2.to + 20 * DAY), []);
});

test("adapter busy: a window longer than 31 days becomes consecutive requests of at most 31 days", async () => {
  const from = at("2026-12-01T00:00:00Z");
  const to = from + 70 * DAY;
  fake.addBusy("primary", from + 40 * DAY, from + 40 * DAY + HOUR);
  fake.addBusy("primary", from + 2 * DAY, from + 2 * DAY + HOUR);
  fake.addBusy("primary", to - 2 * HOUR, to - HOUR);
  const { calendar } = live();
  assert.deepEqual(await calendar.busy(primary, from, to), [
    { start: from + 2 * DAY, end: from + 2 * DAY + HOUR },
    { start: from + 40 * DAY, end: from + 40 * DAY + HOUR },
    { start: to - 2 * HOUR, end: to - HOUR },
  ]);
  const asked = fake.requests.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body) as { timeMin: string; timeMax: string });
  assert.equal(asked.length, 3);
  assert.equal(asked[0].timeMin, iso(from));
  assert.equal(asked[2].timeMax, iso(to));
  for (const [index, request] of asked.entries()) {
    assert.ok(Date.parse(request.timeMax) - Date.parse(request.timeMin) <= 31 * DAY);
    if (index > 0) assert.equal(request.timeMin, asked[index - 1].timeMax, "no gap and no overlap between the requests");
  }
});

test("adapter busy: 31 days is one request, a millisecond more is two, and an empty or impossible window needs no request", async () => {
  const from = at("2026-12-01T00:00:00Z");
  const { calendar } = live();
  const posts = () => fake.requests.filter((r) => r.method === "POST").length;
  await calendar.busy(primary, from, from + 31 * DAY);
  assert.equal(posts(), 1);
  await calendar.busy(primary, from, from + 31 * DAY + 1);
  assert.equal(posts(), 3);
  fake.requests.length = 0;
  assert.deepEqual(await calendar.busy(primary, from, from), []);
  assert.deepEqual(await calendar.busy(primary, from + DAY, from), []);
  for (const [a, b] of [[Number.NaN, from], [from, Number.POSITIVE_INFINITY], [from, 1e20]]) {
    await expectError(calendar.busy(primary, a, b), { code: "rejected", definite: true, message: /not a valid date/ });
  }
  assert.equal(fake.requests.length, 0);
});

test("adapter busy: the script's refusals and Google's failures arrive as errors that say what is wrong", async () => {
  const { calendar } = live();
  await expectError(calendar.busy({ ...primary, calendarId: "other@group.calendar.google.com" }, DEC2.from, DEC2.to), { code: "rejected", definite: true, message: /answered calendar_not_allowed: this calendar is not listed in CALENDAR_IDS in Code\.gs$/ });
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com"] });
  await expectError(calendar.busy({ ...primary, calendarId: "ghost@group.calendar.google.com" }, DEC2.from, DEC2.to), { code: "not_found", definite: true, message: /answered not_found: Google Calendar does not know this calendar/ });
  fake.failService({ on: "Calendar.Freebusy.query", status: 500 });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /answered internal: Google Calendar failed \(reading free\/busy, HTTP 500\)$/ });
  fake.failService({ on: "Calendar.Freebusy.query", status: 429 });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /answered quota: Google is limiting this account right now/ });
  fake.failService({ on: "Calendar.Freebusy.query", status: 403 });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /answered unauthorized: Google Calendar refused the owner's account access/ });
  await expectError(live({ secret: "a wrong secret that is long enough" }).calendar.busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /answered unauthorized: the secret does not match the one in Code\.gs$/ });
  fake.configure({ secret: null });
  await expectError(live({ secret: SECRET_PLACEHOLDER }).calendar.busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /answered unauthorized: the secret is not set/ });
});

test("adapter busy: a block that cannot be read is an error, never a gap", async () => {
  const bad: unknown[] = [{ busy: "yes" }, {}, { busy: [null] }, { busy: [{ start: "x", end: "2026-12-02T03:00:00Z" }] }, { busy: [{ start: "2026-12-02T03:00:00Z" }] }, { busy: [{ start: 1, end: 2 }] }, { busy: [{ start: "2026-12-02T04:00:00Z", end: "2026-12-02T03:00:00Z" }] }];
  for (const body of bad) {
    const { calendar } = stubbed(viaEcho(() => scriptSays({ ...GOOD, ...(body as Json) })));
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /free\/busy question in a way that cannot be understood/ });
  }
  const { calendar } = stubbed(viaEcho(() => scriptSays({ ...GOOD, busy: [{ start: "2026-12-02T05:00:00.000Z", end: "2026-12-02T06:00:00.000Z" }, { start: "2026-12-02T01:00:00.000Z", end: "2026-12-02T02:00:00.000Z" }, { start: "2026-12-02T03:00:00.000Z", end: "2026-12-02T03:00:00.000Z" }] })));
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [
    { start: at("2026-12-02T01:00:00Z"), end: at("2026-12-02T02:00:00Z") },
    { start: at("2026-12-02T05:00:00Z"), end: at("2026-12-02T06:00:00Z") },
  ]);
});

test("adapter createEvent: books the event, has Google invite the guests, and says so", async () => {
  const { calendar } = live();
  const result = await calendar.createEvent(primary, newEvent({ attendees: [{ email: ADA, name: "Ada Lovelace" }] }));
  assert.deepEqual(Object.keys(result).sort(), ["existed", "id", "invited", "link"]);
  assert.deepEqual([result.id, result.existed, result.invited], ["bk7q3m2c9d4e8f1a", false, true]);
  assert.match(result.link ?? "", /^https:\/\/www\.google\.com\/calendar\/event\?eid=/);
  const [stored] = created();
  assert.equal(stored.summary, "標準服務｜王小明");
  assert.equal(stored.description, "預約編號：BK-1234\n服務：標準服務（60 分鐘）");
  assert.equal(stored.location, "台北市信義區松高路 1 號");
  assert.deepEqual(stored.extendedProperties, { private: { bookingCode: "BK-1234", shopId: "shop1" } });
  assert.equal([stored.start, stored.end].join(), [at("2026-12-02T10:00:00+08:00"), at("2026-12-02T11:00:00+08:00")].join());
  assert.equal(stored.sendUpdates, "all");
  assert.deepEqual(stored.attendees.slice(1), [{ email: ADA, displayName: "Ada Lovelace", responseStatus: "needsAction" }]);

  const plain = await calendar.createEvent(shopCalendar, newEvent({ id: "plain00001", location: undefined, extra: undefined }));
  assert.deepEqual([plain.existed, plain.invited], [false, false]);
  assert.equal(created(SHOP_CALENDAR)[0].sendUpdates, "none");
  assert.deepEqual(await calendar.createEvent(shopCalendar, newEvent({ id: "plain00001", location: undefined, extra: undefined })), { id: "plain00001", link: plain.link, existed: true, invited: false });
  assert.equal(created(SHOP_CALENDAR).length, 1);
  // The booking is busy time at once.
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [{ start: newEvent().start, end: newEvent().end }]);
});

test("adapter createEvent: a refusal of the data is 'rejected', and the message does not repeat the customer's text", async () => {
  const { calendar } = live();
  const bad: Array<[Partial<NewEvent>, RegExp]> = [
    [{ summary: "王".repeat(301) }, /answered bad_request: summary may have 300 characters at most$/],
    [{ description: "王".repeat(8001) }, /description may have 8000 characters/],
    [{ id: "NOT valid" }, /id must be 5 to 64 characters/],
    [{ timeZone: "Not/AZone" }, /rejected the request \(adding the booking, HTTP 400\)/],
    [{ start: NOW - 3 * DAY, end: NOW - 3 * DAY + HOUR }, /start must be between yesterday and 400 days from now/],
    [{ attendees: [{ email: "王小明@example", name: "王小明" }] }, /every attendee needs a valid e-mail address/],
    [{ attendees: [1, 2, 3, 4].map((n) => ({ email: `guest${n}@example.com` })) }, /at most 3 people can be invited/],
  ];
  for (const [override, message] of bad) await expectError(calendar.createEvent(primary, newEvent(override)), { code: "rejected", definite: true, message });
  await expectError(calendar.createEvent({ ...primary, calendarId: "other@group.calendar.google.com" }, newEvent()), { code: "rejected", definite: true, message: /answered calendar_not_allowed/ });
  assert.deepEqual(created(), []);
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com"] });
  await expectError(calendar.createEvent({ ...primary, calendarId: "ghost@group.calendar.google.com" }, newEvent()), { code: "not_found", definite: true, message: /answered not_found/ });
  // An event that cannot be valid is refused without a request.
  fake.requests.length = 0;
  const event = newEvent();
  await expectError(calendar.createEvent(primary, { ...event, end: event.start }), { code: "rejected", definite: true, message: /end after it starts/ });
  await expectError(calendar.createEvent(primary, { ...event, start: Number.NaN }), { code: "rejected", definite: true });
  await expectError(calendar.createEvent(primary, { ...event, end: Number.POSITIVE_INFINITY }), { code: "rejected", definite: true });
  assert.equal(fake.requests.length, 0);
});

test("adapter createEvent: a cancelled event that holds the id is a refusal, not 'existed'", async () => {
  fake.addCancelled("primary", newEvent().id, at("2026-12-02T02:00:00Z"), at("2026-12-02T03:00:00Z"));
  await expectError(live().calendar.createEvent(primary, newEvent()), { code: "rejected", definite: true, message: /still belongs to a cancelled event/ });
  assert.deepEqual(created(), []);
});

test("adapter createEvent: a full day of invitations, or a busy script, is a definite 'unavailable'", async () => {
  fake.configure({ maxInvitesPerDay: 1, maxEventsPerDay: 5 });
  const { calendar } = live();
  await calendar.createEvent(primary, newEvent({ attendees: [{ email: ADA }] }));
  await expectError(calendar.createEvent(primary, newEvent({ id: "second0001", attendees: [{ email: ADA }] })), { code: "unavailable", definite: true, message: /answered quota: the daily limit of new bookings or invitations is reached/ });
  fake.contendLock();
  await expectError(calendar.createEvent(primary, newEvent({ id: "third00001" })), { code: "unavailable", definite: true, message: /answered quota: the bridge is busy with another booking/ });
  assert.equal(created().length, 1);
  assert.equal((await calendar.createEvent(primary, newEvent({ id: "third00001" }))).existed, false, "and the same booking goes through when the script is free");
});

test("adapter createEvent: an answer that does not fit the request is not trusted", async () => {
  const good = { ...GOOD, id: newEvent().id, existed: false, invited: true, link: "https://www.google.com/calendar/event?eid=abc" };
  const unreadable: Array<[string, Json]> = [
    ["another id", { ...good, id: "someone-else" }],
    ["no id", { ...good, id: undefined }],
    ["existed missing", { ...good, existed: undefined }],
    ["existed not a boolean", { ...good, existed: "no" }],
  ];
  for (const [label, body] of unreadable) {
    const { calendar } = stubbed(viaEcho(() => scriptSays(body)));
    await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /^the Apps Script bridge answered in a way that cannot be understood; the event may or may not have been created$/ });
    assert.ok(label);
  }
  const ok1 = stubbed(viaEcho(() => scriptSays(good)));
  assert.deepEqual(await ok1.calendar.createEvent(primary, newEvent()), { id: newEvent().id, link: good.link, existed: false, invited: true });
  const bare = stubbed(viaEcho(() => scriptSays({ ...GOOD, id: newEvent().id, existed: true, link: "javascript:alert(1)", invited: "yes" })));
  assert.deepEqual(await bare.calendar.createEvent(primary, newEvent()), { id: newEvent().id, existed: true }, "a link that is not https and an invited that is not a boolean are left out");
  const linkless = stubbed(viaEcho(() => scriptSays({ ...GOOD, id: newEvent().id, existed: true })));
  assert.deepEqual(await linkless.calendar.createEvent(primary, newEvent()), { id: newEvent().id, existed: true });
});

// ---------- ping, and who the owner is ----------

test("adapter ping: says who the bridge runs as and which calendar it reads", async () => {
  const { calendar } = live();
  assert.deepEqual(await calendar.ping(primary), { ok: true, detail: "Apps Script bridge v1 as owner@gmail.example, calendar primary (Asia/Taipei)" });
  fake.addCalendar(SHOP_CALENDAR, { timeZone: "Asia/Singapore" });
  assert.deepEqual(await calendar.ping(shopCalendar), { ok: true, detail: "Apps Script bridge v1 as owner@gmail.example, calendar shop@group.calendar.google.com (Asia/Singapore)" });
  const stranger = await calendar.ping({ ...primary, calendarId: "other@group.calendar.google.com" });
  assert.deepEqual(stranger, { ok: false, detail: "the Apps Script bridge does not serve calendar other@group.calendar.google.com: add it to CALENDAR_IDS in Code.gs and deploy a New version" });
  fake.configure({ calendarIds: ["primary", "ghost@group.calendar.google.com"] });
  assert.deepEqual(await calendar.ping({ ...primary, calendarId: "ghost@group.calendar.google.com" }), {
    ok: false,
    detail: "the Apps Script bridge cannot read calendar ghost@group.calendar.google.com (not_found): check the id, and that the owner's Google account can see that calendar",
  });
  const answers: Array<[Json, string]> = [
    [{ calendars: [{ id: "primary", name: "n" }] }, "Apps Script bridge v1 as owner@gmail.example, calendar primary"],
    [{ calendars: [{ id: "primary", timeZone: "UTC" }, null, 5, { name: "no id" }] }, "Apps Script bridge v1 as owner@gmail.example, calendar primary (UTC)"],
    [{ owner: undefined, calendars: [{ id: "primary", timeZone: "UTC" }] }, "Apps Script bridge v1 as an unknown owner, calendar primary (UTC)"],
  ];
  for (const [body, detail] of answers) {
    const stub = stubbed(viaEcho(() => scriptSays({ ...GOOD, ...body })));
    assert.deepEqual(await stub.calendar.ping(primary), { ok: true, detail });
  }
  for (const calendars of [undefined, null, "primary", {}, []]) {
    const stub = stubbed(viaEcho(() => scriptSays({ ...GOOD, calendars })));
    assert.equal((await stub.calendar.ping(primary)).ok, false);
  }
});

test("adapter ping: never throws, whatever goes wrong", async () => {
  const throwing = stubbed(() => {
    throw new Error("the network exploded");
  });
  const down = await throwing.calendar.ping(primary);
  assert.equal(down.ok, false);
  assert.match(down.detail, /cannot reach the Apps Script web app/);
  fake.fail({ kind: "signin" });
  assert.match((await live().calendar.ping(primary)).detail, /sign-in/);
  fake.fail({ kind: "hang" });
  assert.match((await live({ timeoutMs: 100 }).calendar.ping(primary)).detail, /no answer within 100 ms/);
  const odd = stubbed(() => {
    throw undefined;
  });
  assert.equal((await odd.calendar.ping(primary)).ok, false);
  assert.equal(live().calendar.close(), undefined);
});

test("adapter: the owner's address is whatever the last good answer said, and a bad answer changes nothing", async () => {
  let owner: string | undefined = "first@gmail.example";
  const answers = [() => scriptSays({ ...GOOD, owner, calendars: [], busy: [] })];
  const stub = stubbed(viaEcho(() => answers[0]()));
  assert.equal(stub.calendar.ownerEmail(), undefined);
  assert.equal(stub.client.ownerEmail(), undefined);
  await stub.calendar.ping(primary);
  assert.equal(stub.calendar.ownerEmail(), "first@gmail.example");
  owner = "second@gmail.example";
  await stub.calendar.busy(primary, DEC2.from, DEC2.to);
  assert.equal(stub.client.ownerEmail(), "second@gmail.example", "every good answer updates it");
  answers[0] = () => scriptSays({ ok: false, error: "internal", message: "x", owner: "third@gmail.example" });
  await stub.calendar.ping(primary);
  answers[0] = () => scriptSays({ ...GOOD, version: 9, owner: "fourth@gmail.example" });
  await stub.calendar.ping(primary);
  answers[0] = () => scriptSays({ ...GOOD, owner: "", calendars: [] });
  await stub.calendar.ping(primary);
  answers[0] = () => scriptSays({ ...GOOD, owner: 42, calendars: [] });
  await stub.calendar.ping(primary);
  assert.equal(stub.calendar.ownerEmail(), "second@gmail.example");
  const real = live();
  await real.calendar.busy(primary, DEC2.from, DEC2.to);
  assert.equal(real.calendar.ownerEmail(), FAKE_OWNER);
  assert.equal(real.client.ownerEmail(), FAKE_OWNER);
});

// ---------- secrets and customer text never leave through an error ----------

test("adapter errors: neither the secret, nor the script's address, nor the customer's text ever shows up", async () => {
  const event = newEvent({ attendees: [{ email: ADA, name: "Ada Lovelace" }] });
  const messages: string[] = [];
  const collect = async (work: Promise<unknown>): Promise<void> => {
    const error = await work.then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof Error, String(error));
    messages.push(error.message);
    assertClean(error.stack ?? "");
  };
  const { calendar, client } = live({ timeoutMs: 150 });
  const mailer = new ScriptMailer(client);
  const faults: FakeFault[] = [{ kind: "http" }, { kind: "html" }, { kind: "signin" }, { kind: "authorization" }, { kind: "no-do-post" }, { kind: "unable-to-open" }, { kind: "drop" }, { kind: "hang" }, { kind: "bad-json" }, { kind: "foreign-redirect" }, { kind: "chain", redirects: 4 }, { kind: "broken-echo" }];
  for (const fault of faults) {
    fake.fail(fault);
    await collect(calendar.createEvent(primary, newEvent({ id: `leak${messages.length.toString().padStart(4, "0")}`, attendees: event.attendees })));
    fake.fail(fault);
    await collect(mailer.send(mail()));
  }
  await collect(live({ secret: "this is not the secret at all" }).calendar.createEvent(primary, event));
  await collect(calendar.createEvent(primary, newEvent({ id: "LEAK!", summary: "王".repeat(400) })));
  await collect(calendar.createEvent(primary, newEvent({ id: "leakv0001", description: "x".repeat(9000) })));
  await collect(mailer.send(mail({ to: "stranger@example.com" })));
  // A server that repeats everything it was sent.
  const mirror = stubbed(viaEcho(() => scriptSays({ ok: false, error: "bad_request", message: `I got ${JSON.stringify([SECRET, event])}` })));
  await collect(mirror.calendar.createEvent(primary, event));
  const mailMirror = stubbed(viaEcho(() => scriptSays({ ok: false, error: "bad_request", message: `I got ${JSON.stringify([SECRET, mail({ replyTo: ADA })])}` })));
  await collect(new ScriptMailer(mailMirror.client).send(mail({ replyTo: ADA })));
  assert.ok(messages.length >= 30);
  for (const message of messages) {
    assertClean(message);
    assert.ok(message.length < 700, message);
  }
});

// ---------- ScriptMailer ----------

test("mailer: sends the notice through MailApp as the owner and gives a receipt without a message id", async () => {
  const { client } = live();
  const mailer = new ScriptMailer(client);
  assert.equal(mailer.mode, "script");
  const receipt = await mailer.send(mail({ replyTo: ADA, subject: "新預約：王小明\r\nBcc: attacker@example.com", ics: { method: "REQUEST", content: "BEGIN:VCALENDAR" } }));
  assert.deepEqual(receipt, { id: "", mode: "script" });
  assert.deepEqual(fake.mails, [{ to: [FAKE_OWNER], subject: "新預約：王小明 Bcc: attacker@example.com", body: "標準服務 12/2 10:00", htmlBody: "<p>標準服務</p>", replyTo: ADA, name: "晨光小舖" }]);
  assert.equal(client.ownerEmail(), FAKE_OWNER);

  fake.mails.length = 0;
  await mailer.send(mail({ html: "", replyTo: undefined, fromName: "" }));
  assert.deepEqual(fake.mails, [{ to: [FAKE_OWNER], subject: "新預約：王小明", body: "標準服務 12/2 10:00" }], "empty parts are not sent");
  const bodies = fake.requests.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body) as Json);
  assert.deepEqual(bodies[0], { v: 1, secret: SECRET, action: "sendMail", to: [FAKE_OWNER], subject: "新預約：王小明 Bcc: attacker@example.com", text: "標準服務 12/2 10:00", html: "<p>標準服務</p>", replyTo: ADA, name: "晨光小舖" });
  assert.deepEqual(bodies[1], { v: 1, secret: SECRET, action: "sendMail", to: [FAKE_OWNER], subject: "新預約：王小明", text: "標準服務 12/2 10:00" });
  fake.mailQuota = 7;
  await mailer.send(mail());
  assert.equal(fake.mailQuota, 6);
});

test("mailer: a calendar file (PUBLISH) is attached to the notice, an invitation file (REQUEST) is not, and the file's text stays out of every error", async () => {
  const { client } = live();
  const mailer = new ScriptMailer(client);
  const file = "BEGIN:VCALENDAR\r\nMETHOD:PUBLISH\r\nBEGIN:VEVENT\r\nSUMMARY:標準服務｜王小明\r\nDESCRIPTION:預約編號：BK-1234\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  await mailer.send(mail({ ics: { method: "PUBLISH", content: file } }));
  assert.deepEqual(fake.mails.at(-1)!.attachments, [{ name: "booking.ics", contentType: "text/calendar", content: file }]);
  assert.equal((JSON.parse(fake.requests.filter((r) => r.method === "POST").at(-1)!.body) as Json).ics, file);

  fake.mails.length = 0;
  await mailer.send(mail({ ics: { method: "REQUEST", content: file } }));
  await mailer.send(mail({ ics: { method: "CANCEL", content: file } }));
  assert.deepEqual(fake.mails.map((m) => "attachments" in m), [false, false], "an invitation is for SMTP's calendar part: the script attaches plain calendar files only");

  // A file the script refuses is an error, not a notice that quietly goes without it.
  await assert.rejects(mailer.send(mail({ ics: { method: "PUBLISH", content: "not a calendar" } })), /answered bad_request: ics must be an iCalendar file/);
  assert.equal(fake.mails.length, 2);

  // A script that repeats everything it was told.
  const echo = stubbed(viaEcho(() => scriptSays({ ok: false, error: "bad_request", message: `I got ${JSON.stringify([SECRET, file])}` })));
  const error = await new ScriptMailer(echo.client).send(mail({ ics: { method: "PUBLISH", content: file } })).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof Error);
  assertClean(error.message);
});

test("mailer: it can carry a calendar file only once the script has said it can, and an older script is never asked", async () => {
  let features: unknown = ["ics"];
  const stub = stubbed(viaEcho(() => scriptSays({ ...GOOD, quotaRemaining: 9, ...(features === undefined ? {} : { features }) })));
  const mailer = new ScriptMailer(stub.client);
  assert.equal(mailer.carriesCalendarFile(), false, "nothing is known before the script has answered");
  await mailer.send(mail());
  assert.equal(mailer.carriesCalendarFile(), true, "learnt from the answer of the script");
  assert.equal(stub.client.supports("ics"), true);
  assert.equal(stub.client.supports("other"), false);
  features = undefined; // the owner went back to an older Code.gs
  await mailer.send(mail());
  assert.equal(mailer.carriesCalendarFile(), false, "an answer without a list means a script that cannot");
  features = ["ics", 5, null, { ics: true }, "other"]; // only the names count
  await mailer.send(mail());
  assert.deepEqual([stub.client.supports("ics"), stub.client.supports("other"), stub.client.supports("5")], [true, true, false]);
  features = "ics"; // not a list
  await mailer.send(mail());
  assert.equal(mailer.carriesCalendarFile(), false);
  features = ["ics"];
  await mailer.send(mail());
  assert.equal(mailer.carriesCalendarFile(), true);
});

test("mailer: a bad answer, or an answer of another protocol version, teaches nothing about what the script can do", async () => {
  let answer: unknown = { ...GOOD, quotaRemaining: 1, features: ["ics"] };
  const stub = stubbed(viaEcho(() => scriptSays(answer)));
  await stub.client.ping();
  assert.equal(stub.client.supports("ics"), true);
  answer = { ok: false, error: "internal", message: "x", features: [] };
  await stub.client.ping().catch(() => undefined);
  answer = { ...GOOD, version: 9, features: [] };
  await stub.client.ping().catch(() => undefined);
  assert.equal(stub.client.supports("ics"), true, "refused answers are not trusted");
  answer = { ...GOOD, calendars: [], features: [] };
  await stub.client.ping();
  assert.equal(stub.client.supports("ics"), false, "a good answer is");
});

test("mailer: an address the script does not allow, and a mail it cannot send, give a readable error", async () => {
  const { client } = live();
  const mailer = new ScriptMailer(client);
  await assert.rejects(mailer.send(mail({ to: "stranger@example.com" })), (error: unknown) => {
    assert.ok(error instanceof CalendarError);
    assert.equal(error.code, "rejected");
    assert.match(error.message, /^the Apps Script bridge answered recipient_not_allowed: e-mail may only go to the owner's own address or to the addresses in EXTRA_RECIPIENTS$/);
    assert.equal(explainMailError(error), error.message);
    assertClean(error.message);
    return true;
  });
  assert.equal(fake.mails.length, 0);
  fake.mailQuota = 0;
  await assert.rejects(mailer.send(mail()), /answered quota: the daily e-mail limit of this Google account is reached/);
  fake.mailQuota = 100;
  fake.fail({ kind: "drop", runScript: true });
  await assert.rejects(mailer.send(mail()), (error: unknown) => error instanceof CalendarError && !error.definite && /UND_ERR_SOCKET; the e-mail may or may not have been sent$/.test(error.message));
  assert.equal(fake.mails.length, 1, "the mail had gone out, as the message warns it may have");
  fake.configure({ extraRecipients: ["partner@shop.example"] });
  await mailer.send(mail({ to: "partner@shop.example" }));
  assert.deepEqual(fake.mails.slice(-1).map((m) => m.to), [["partner@shop.example"]]);
});

test("mailer verify: passes when the bridge answers, and says in words what is wrong when it does not", async () => {
  const { client } = live();
  assert.equal(await new ScriptMailer(client).verify(), undefined);
  assert.equal(client.ownerEmail(), FAKE_OWNER);
  const bad: Array<[() => ScriptMailer, RegExp]> = [
    [() => new ScriptMailer(live({ secret: "a secret that does not match at all" }).client), /answered unauthorized: the secret does not match/],
    [() => new ScriptMailer(live({ url: fake.url.replace(FAKE_DEPLOYMENT, "AKfycbOTHER") }).client), /Google cannot open the web app/],
  ];
  for (const [make, message] of bad) await assert.rejects(make().verify(), (error: unknown) => error instanceof Error && message.test(error.message) && !error.message.includes(SECRET));
  fake.fail({ kind: "signin" });
  await assert.rejects(new ScriptMailer(live().client).verify(), /Google asks for a sign-in/);
  fake.fail({ kind: "no-do-post" });
  await assert.rejects(new ScriptMailer(live().client).verify(), /no doPost function/);
  fake.fail({ kind: "hang" });
  await assert.rejects(new ScriptMailer(live({ timeoutMs: 100 }).client).verify(), /no answer within 100 ms/);
  fake.configure({ version: 3 });
  await assert.rejects(new ScriptMailer(live().client).verify(), /this script speaks protocol version 3/);
});

test("mailer: Chinese text and its length survive the round trip", async () => {
  const { client } = live();
  const text = "預約編號：BK-1234\n服務：標準服務（60 分鐘）\n店家：晨光小舖 ☺ 𠮷野家";
  await new ScriptMailer(client).send(mail({ subject: "新預約：王小明 — 標準服務 𠮷", text, html: `<p>${text.replace(/\n/g, "<br>")}</p>`, fromName: "晨光小舖｜台北" }));
  assert.deepEqual(fake.mails.map((m) => [m.subject, m.body, m.htmlBody, m.name]), [["新預約：王小明 — 標準服務 𠮷", text, `<p>${text.replace(/\n/g, "<br>")}</p>`, "晨光小舖｜台北"]]);
});

test("createAppsScript: one client serves the calendar and the mailer, and the options reach it", async () => {
  const stub = stubFetch(viaEcho(() => scriptSays({ ...GOOD, calendars: [{ id: "primary", name: "n", timeZone: "UTC" }] })));
  const made = createAppsScript({ url: PROD_URL, secret: SECRET, fetch: stub.fetch, timeoutMs: 1234 });
  assert.ok(made.client instanceof AppsScriptClient);
  assert.ok(made.calendar instanceof AppsScriptCalendar);
  assert.equal(made.client.timeoutMs, 1234);
  assert.deepEqual(Object.keys(made).sort(), ["calendar", "client"]);
  assert.equal(made.calendar.ownerEmail(), undefined);
  await new ScriptMailer(made.client).verify();
  assert.equal(made.calendar.ownerEmail(), FAKE_OWNER, "what the mailer learnt, the calendar knows");
  assert.equal(stub.calls[0].url, PROD_URL);
  assert.throws(() => createAppsScript({ url: "http://script.google.com/macros/s/x/exec", secret: SECRET }), /must look like/);
});

// ---------- the fake itself: it has to refuse what Apps Script refuses, or the tests above prove nothing ----------

test("fake apps script: the vm has the Apps Script services and the ES2019 language, and nothing else", () => {
  const missing: Array<[string, RegExp]> = [
    ["console.log(1)", /console is not defined/],
    ["UrlFetchApp.fetch('https://example.com')", /UrlFetchApp is not defined/],
    ["CalendarApp.getDefaultCalendar()", /CalendarApp is not defined/],
    ["GmailApp.sendEmail('a@b.c', 's', 'b')", /GmailApp is not defined/],
    ["DriveApp.getRootFolder()", /DriveApp is not defined/],
    ["ScriptApp.getOAuthToken()", /ScriptApp is not defined/],
    ["HtmlService.createHtmlOutput('x')", /HtmlService is not defined/],
    ["setTimeout(function () {}, 1)", /setTimeout is not defined/],
    ["fetch('https://example.com')", /fetch is not defined/],
    ["new URL('https://example.com')", /URL is not defined/],
    ["new TextEncoder()", /TextEncoder is not defined/],
    ["btoa('x')", /btoa is not defined/],
    ["process.env", /process is not defined/],
    ["require('fs')", /require is not defined/],
    ["Buffer.from('x')", /Buffer is not defined/],
    ["structuredClone({})", /structuredClone is not defined/],
    ["globalThis", /globalThis is not defined/],
    ["eval('1 + 1')", /Code generation from strings disallowed/],
    ["new Function('return 1')", /Code generation from strings disallowed/],
    ["BigInt(1)", /BigInt is not defined/],
    ["Object.hasOwn({}, 'a')", /Object\.hasOwn is not a function/],
    ["[1].at(0)", /\.at is not a function/],
    ["'a-b'.replaceAll('-', '+')", /replaceAll is not a function/],
    ["'a'.matchAll(/a/g)", /matchAll is not a function/],
    ["Promise.allSettled([])", /allSettled is not a function/],
    ["Calendar.Events.remove('primary', 'abcde')", /Calendar\.Events\.remove is not available/],
    ["Calendar.Events.update({}, 'primary', 'abcde')", /Calendar\.Events\.update is not available/],
    ["Calendar.Calendars.get('primary')", /Calendar\.Calendars is not available/],
    ["Calendar.CalendarList.list()", /Calendar\.CalendarList is not available/],
    ["Session.getActiveUser()", /Session\.getActiveUser is not available/],
    ["Session.getScriptTimeZone()", /Session\.getScriptTimeZone is not available/],
    ["PropertiesService.getUserProperties()", /PropertiesService\.getUserProperties is not available/],
    ["PropertiesService.getScriptProperties().getKeys()", /Properties\.getKeys is not available/],
    ["LockService.getUserLock()", /LockService\.getUserLock is not available/],
    ["MailApp.sendEmail('a@b.c', 's', 'b')", /don't match the method signature for MailApp\.sendEmail/],
    ["MailApp.sendEmail({ to: 'a@b.c', subject: 's', body: 'b', cc: 'd@e.f' })", /"cc" is not supported/],
    ["ContentService.createTextOutput(5)", /don't match the method signature for ContentService\.createTextOutput/],
    ["ContentService.createTextOutput('x').setMimeType('application/json')", /don't match the method signature for TextOutput\.setMimeType/],
    ["ContentService.createTextOutput('x').downloadAsFile('a')", /TextOutput\.downloadAsFile is not available/],
    ["Utilities.formatDate(new Date(), 'UTC', 'yyyy')", /Utilities\.formatDate is not available/],
    ["Logger.log()", /don't match the method signature for Logger\.log/],
    ["Calendar.Events = {}", /Calendar\.Events cannot be changed/],
  ];
  for (const [code, message] of missing) assert.throws(() => fake.script.run(code), message, code);
  assert.deepEqual(fake.script.run("[typeof Calendar, typeof MailApp, typeof Session, typeof ContentService, typeof Utilities, typeof LockService, typeof PropertiesService, typeof Logger, typeof Date]"), ["object", "object", "object", "object", "object", "object", "object", "object", "function"]);
  assert.equal(fake.script.run("[1, 2].flat().length + Object.entries({ a: 1 }).length + 'a'.padStart(2).length"), 5, "ES2019 is there");
});

test("fake apps script: the clock of the script is the fake clock, and each execution starts fresh", () => {
  assert.equal(fake.script.run("new Date().toISOString()"), "2026-12-01T05:13:00.000Z");
  assert.equal(fake.script.run("Date.now()"), NOW);
  assert.equal(fake.script.run("new Date(2026, 0, 1, 0, 0, 0).getTime() > 0 && new Date(0).getTime() === 0 && Date.UTC(2026, 11, 1) > 0 && Date.parse('2026-12-01T00:00:00Z') > 0"), true);
  fake.clock.now = at("2027-03-04T05:06:07.890Z");
  assert.equal(fake.script.run("new Date().toISOString()"), "2027-03-04T05:06:07.890Z");
  fake.script.run("globalThis_leak = 1; var leaked = 2;");
  assert.throws(() => fake.script.run("leaked"), /leaked is not defined/, "nothing but the property store survives an execution");
});

test("fake apps script: errors come out of the script's own realm, shaped like Apps Script's", () => {
  const caught = fake.script.run(`(function () {
    try { Calendar.Events.get('primary', 'nothere0001'); } catch (e) { return [e instanceof Error, e.name, e.details.code, e.details.errors[0].reason, e.message]; }
  })()`);
  assert.deepEqual(caught, [true, "GoogleJsonResponseException", 404, "notFound", "API call to calendar.events.get failed with error: Not Found"]);
  assert.deepEqual(fake.script.run("(function () { try { Calendar.Events.get(1); } catch (e) { return [e instanceof Error, e.message]; } })()"), [true, "The parameters (number) don't match the method signature for Calendar.Events.get."]);
  assert.deepEqual(fake.script.run("(function () { try { nothing(); } catch (e) { return [e instanceof ReferenceError]; } })()"), [true]);
});

test("fake apps script: Calendar is the advanced service v3, with its argument order, its shapes and its errors", () => {
  // Everything runs inside the script lock, as Code.gs does.
  const attempt = (code: string): { ok?: unknown; error?: string; code?: number; reason?: string } =>
    fake.script.run(`(function () {
      const lock = LockService.getScriptLock();
      lock.waitLock(1000);
      try { return { ok: ${code} }; } catch (e) { return { error: e.message, code: e.details && e.details.code, reason: e.details && e.details.errors[0].reason }; } finally { lock.releaseLock(); }
    })()`) as { ok?: unknown; error?: string; code?: number; reason?: string };
  const resource = "{ id: 'fake000001', summary: 'x', start: { dateTime: '2026-12-02T02:00:00.000Z', timeZone: 'UTC' }, end: { dateTime: '2026-12-02T03:00:00.000Z', timeZone: 'UTC' } }";
  const signature = /don't match the method signature/;
  const shapes: Array<[string, RegExp]> = [
    [`Calendar.Events.insert('primary', ${resource})`, signature],
    [`Calendar.Events.insert(${resource})`, signature],
    [`Calendar.Events.insert(${resource}, 'primary', 'all')`, signature],
    [`Calendar.Events.insert(${resource}, 'primary', { sendUpdates: 'all' }, {})`, signature],
    [`Calendar.Events.insert(${resource}, 'primary', { foo: 1 })`, /"foo" is not a parameter/],
    ["Calendar.Events.insert({ summary: undefined }, 'primary')", /not a JSON value/],
    ["Calendar.Events.insert({ summary: new Date() }, 'primary')", /not a JSON value/],
    ["Calendar.Events.get('primary')", signature],
    ["Calendar.Events.get('primary', 5)", signature],
    ["Calendar.Events.list(5)", signature],
    ["Calendar.Events.list('primary', { nonsense: 1 })", /"nonsense" is not a parameter/],
    ["Calendar.Freebusy.query('primary', {})", signature],
    ["Calendar.Freebusy.query('x')", signature],
  ];
  for (const [code, message] of shapes) assert.match(attempt(code).error ?? "", message, code);
  const google: Array<[string, number, string]> = [
    ["Calendar.Events.insert({ id: 'fake000001' }, 'primary', {})", 400, "invalid"],
    [`Calendar.Events.insert({ ...${resource}, attendeez: [] }, 'primary')`, 400, "invalid"],
    [`Calendar.Events.insert({ ...${resource}, id: 'NOT-valid' }, 'primary')`, 400, "invalid"],
    [`Calendar.Events.insert({ ...${resource}, end: ${resource}.start }, 'primary')`, 400, "invalid"],
    [`Calendar.Events.insert({ ...${resource}, attendees: [{ email: 'nope' }] }, 'primary')`, 400, "invalid"],
    [`Calendar.Events.insert({ ...${resource}, guestsCanModify: 'no' }, 'primary')`, 400, "invalid"],
    [`Calendar.Events.insert(${resource}, 'primary', { sendUpdates: 'yes' })`, 400, "invalid"],
    [`Calendar.Events.insert(${resource}, 'nobody@example.com')`, 404, "notFound"],
    ["Calendar.Events.get('primary', 'nothere0001')", 404, "notFound"],
    ["Calendar.Events.get('nobody@example.com', 'nothere0001')", 404, "notFound"],
    ["Calendar.Events.list('nobody@example.com')", 404, "notFound"],
    ["Calendar.Events.list('primary', { maxResults: 0 })", 400, "invalid"],
    ["Calendar.Events.list('primary', { timeMin: '2026-12-02T10:00:00' })", 400, "invalid"],
    ["Calendar.Freebusy.query({ timeMin: '2026-12-02T00:00:00Z', timeMax: '2026-12-02T00:00:00Z', items: [{ id: 'primary' }] })", 400, "timeRangeEmpty"],
    ["Calendar.Freebusy.query({ timeMin: '2026-12-02T00:00:00', timeMax: '2026-12-03T00:00:00Z', items: [{ id: 'primary' }] })", 400, "invalid"],
    ["Calendar.Freebusy.query({ timeMin: '2026-12-02T00:00:00Z', timeMax: '2026-12-03T00:00:00Z', items: [] })", 400, "invalid"],
    ["Calendar.Freebusy.query({ timeMin: '2026-12-02T00:00:00Z', timeMax: '2026-12-03T00:00:00Z', items: [{ id: 'primary' }], extra: 1 })", 400, "invalid"],
  ];
  for (const [code, status, reason] of google) {
    const outcome = attempt(code);
    assert.deepEqual([outcome.code, outcome.reason], [status, reason], `${code}: ${outcome.error}`);
  }
  const inserted = attempt(`Calendar.Events.insert(${resource}, 'primary', { sendUpdates: 'none' })`).ok as { id: string; status: string; htmlLink: string; start: { dateTime: string; timeZone: string } };
  assert.deepEqual([inserted.id, inserted.status, inserted.start], ["fake000001", "confirmed", { dateTime: "2026-12-02T02:00:00.000Z", timeZone: "UTC" }]);
  assert.match(inserted.htmlLink, /^https:\/\/www\.google\.com\/calendar\/event\?eid=/);
  assert.equal(attempt(`Calendar.Events.insert(${resource}, 'primary')`).code, 409, "the same id twice is Google's duplicate error");
  assert.equal(attempt(`Calendar.Events.insert(${resource}, 'primary')`).reason, "duplicate");
  assert.equal((attempt("Calendar.Events.get('primary', 'fake000001')").ok as { id: string }).id, "fake000001");
  assert.deepEqual(attempt("Calendar.Freebusy.query({ timeMin: '2026-12-02T00:00:00Z', timeMax: '2026-12-03T00:00:00Z', items: [{ id: 'primary' }, { id: 'nobody@example.com' }] })").ok, {
    kind: "calendar#freeBusy",
    timeMin: "2026-12-02T00:00:00Z",
    timeMax: "2026-12-03T00:00:00Z",
    calendars: { [FAKE_OWNER]: { busy: [{ start: "2026-12-02T02:00:00Z", end: "2026-12-02T03:00:00Z" }] }, "nobody@example.com": { errors: [{ domain: "global", reason: "notFound" }], busy: [] } },
  }, "Google answers 'primary' under the calendar's own address, and a calendar it does not know with an error");
  const listed = attempt("Calendar.Events.list('primary', { maxResults: 1, timeMin: '2026-12-01T00:00:00Z' })").ok as { summary: string; timeZone: string; items: unknown[] };
  assert.deepEqual([listed.summary, listed.timeZone, listed.items.length], [FAKE_OWNER, "Asia/Taipei", 1]);
});

test("fake apps script: the script lock and the property store are modelled, and a write outside the lock is noted", () => {
  fake.script.run("PropertiesService.getScriptProperties().setProperty('a', 'b'), 0");
  fake.script.run("PropertiesService.getScriptProperties().getProperty('a')");
  fake.script.run("Calendar.Events.insert({ id: 'fake000002', summary: 'x', start: { dateTime: '2026-12-02T02:00:00.000Z' }, end: { dateTime: '2026-12-02T03:00:00.000Z' } }, 'primary').id");
  fake.script.run("(function () { LockService.getScriptLock().waitLock(1000); })()");
  assert.deepEqual(fake.violations.splice(0), [
    "the script properties (write) without holding the script lock",
    "the script properties (read) without holding the script lock",
    "Calendar.Events.insert without holding the script lock",
    "the script ended while it still held the script lock",
  ]);
  assert.equal(String(fake.script.run("(function () { const lock = LockService.getScriptLock(); lock.waitLock(1000); const had = lock.hasLock(); lock.releaseLock(); return [had, lock.hasLock()]; })()")), "true,false");
  assert.throws(() => fake.script.run("LockService.getScriptLock().waitLock('1000')"), /don't match the method signature for Lock\.waitLock/);
  assert.throws(() => fake.script.run("PropertiesService.getScriptProperties().setProperty('a', 5)"), /don't match the method signature for Properties\.setProperty/);
  assert.equal(fake.violations.splice(0).length, 0, "the refused calls are not writes");
  assert.deepEqual([...fake.properties], [["a", "b"]]);
});

test("fake apps script: MailApp refuses what it refuses, and counts its quota in recipients", () => {
  const send = (message: string): unknown => fake.script.run(`(function () { try { MailApp.sendEmail(${message}); return 'sent'; } catch (e) { return e.message; } })()`);
  assert.equal(send("{ to: 'a@b.co,c@d.co', subject: 's', body: 'b' }"), "sent");
  assert.equal(fake.mailQuota, 98);
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: 'b', htmlBody: '<b>b</b>', replyTo: 'r@s.co', name: 'N' }"), "sent");
  assert.equal(send("{ to: 'not an address', subject: 's', body: 'b' }"), "Invalid email: not an address");
  assert.equal(send("{ to: 'a@b.co', subject: '', body: 'b' }"), "Invalid argument: subject");
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: '' }"), "Invalid argument: body");
  assert.equal(send("{ subject: 's', body: 'b' }"), "Invalid argument: to");
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: 'b', replyTo: 'x' }"), "Invalid email: x");
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: 'b', name: 5 }"), "Invalid argument: name");
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: 'b', htmlBody: undefined }"), "Invalid argument for MailApp.sendEmail: message.htmlBody (undefined) is not a JSON value.");
  assert.equal(send(`{ to: '${Array.from({ length: 51 }, (_, i) => `a${i}@b.co`).join(",")}', subject: 's', body: 'b' }`), "Limit exceeded: Email Recipients Per Message.");
  assert.equal(send("{ to: 'a@b.co', subject: 's', body: 'b'.repeat(200001) }"), "Limit exceeded: Email Body Size.");
  fake.mailQuota = 1;
  assert.equal(send("{ to: 'a@b.co,c@d.co', subject: 's', body: 'b' }"), "Service invoked too many times for one day: email.");
  assert.equal(fake.mails.length, 2);
});

test("fake apps script: the web app answers like a deployed one: a 302 to a one-time URL, then the output", async () => {
  const post = (body: unknown, headers: Record<string, string> = { "content-type": "text/plain;charset=utf-8" }) => fetch(fake.url, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body), redirect: "manual" });
  const first = await post({ v: 1, secret: SECRET, action: "ping" });
  assert.equal(first.status, 302);
  const location = first.headers.get("location") ?? "";
  assert.match(location, /^\/macros\/echo\?user_content_key=[\w-]{20,}&lib=[\w-]{20,}$/);
  assert.notEqual((await post({ v: 1, secret: SECRET, action: "ping" })).headers.get("location"), location, "a new one-time URL each time");
  const echo = await fetch(new URL(location, fake.url), { redirect: "manual" });
  assert.equal(echo.status, 200);
  assert.equal(echo.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(((await echo.json()) as Json).ok, true);
  const again = await fetch(new URL(location, fake.url), { redirect: "manual" });
  assert.equal(again.status, 404, "one-time");
  assert.match(await again.text(), /Sorry, unable to open the file at present/);

  const get = await fetch(fake.url, { redirect: "manual" });
  assert.equal(get.status, 302, "doGet is served through a redirect as well");
  assert.match(get.headers.get("location") ?? "", /^\/macros\/echo\?user_content_key=/);
  for (const url of [fake.url.replace(FAKE_DEPLOYMENT, "AKfycbOTHER"), `${fake.url}/more`, fake.url.replace("/exec", "/dev")]) {
    const gone = await fetch(url, { method: "POST", body: "{}" });
    assert.equal(gone.status, 404, url);
    assert.match(await gone.text(), /Sorry, unable to open the file at present/);
  }
  assert.equal((await fetch(fake.url, { method: "PUT", body: "{}" })).status, 405);
  assert.equal((await fetch(`${fake.url.replace(/\/macros.*/, "")}/nothing`)).status, 404);
  assert.equal((await fetch(fake.workspaceUrl, { method: "POST", body: "{}", redirect: "manual" })).status, 302);
});

test("fake apps script: the body is read in the charset it declares, and ISO-8859-1 without one", async () => {
  const body = JSON.stringify({ v: 1, secret: SECRET, action: "sendMail", subject: "預約", text: "字" });
  ok(await bridge(body));
  assert.equal(fake.mails.at(-1)?.subject, "預約");
  const naked = await bridge(body, { "content-type": "text/plain" });
  ok(naked);
  assert.notEqual(fake.mails.at(-1)?.subject, "預約", "without a charset the text is garbled, as it would be for a client that forgets it");
  assert.equal(fake.mails.at(-1)?.subject.length, 6, "three UTF-8 bytes per character, read as three characters each");
  ok(await bridge(body, { "content-type": "text/plain; charset=UTF-8" }));
  assert.equal(fake.mails.at(-1)?.subject, "預約");
});

test("fake apps script: a script that is broken, or has no doPost, gets Google's error page", async () => {
  const pages: Array<[string, RegExp]> = [
    ["function doPost(e) { return undefined; }\nfunction doGet() { return 5; }", /The script completed but did not return anything\./],
    ["function doGet() { return ContentService.createTextOutput('x'); }", /Script function not found: doPost/],
    ["function doPost() { throw new Error('boom ' + 'inside'); }", /Error: boom inside/],
    ["throw new Error('fails while loading');", /Error: fails while loading/],
  ];
  for (const [source, expected] of pages) {
    const probe = await startFakeAppsScript({ source });
    try {
      const reply = await fetch(probe.url, { method: "POST", body: "{}" });
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), expected);
    } finally {
      await probe.close();
    }
  }
  const notValid = await startFakeAppsScript({ source: "function doGet() { return 5; }" });
  try {
    assert.match(await (await fetch(notValid.url)).text(), /returned value is not valid for a web app/);
  } finally {
    await notValid.close();
  }
  await assert.rejects(startFakeAppsScript({ source: "function doPost( {" }), /SyntaxError|Unexpected/);
});

test("fake apps script: it notes a client that puts the secret where it must not be", async () => {
  await fetch(`${fake.url}?secret=${SECRET}`, { method: "POST", body: "{}", redirect: "manual" });
  await fetch(fake.url, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: "{}", redirect: "manual" });
  const first = await fetch(fake.url, { method: "POST", body: JSON.stringify({ v: 1, secret: SECRET, action: "ping" }), redirect: "manual" });
  await fetch(new URL(first.headers.get("location") ?? "/", fake.url), { headers: { authorization: SECRET } });
  const second = await fetch(fake.url, { method: "POST", body: JSON.stringify({ v: 1, secret: SECRET, action: "ping" }), redirect: "manual" });
  await fetch(new URL(second.headers.get("location") ?? "/", fake.url), { method: "GET" });
  assert.deepEqual(fake.violations.splice(0), [
    `the secret was sent where it must not be: POST /macros/s/${FAKE_DEPLOYMENT}/exec`,
    `the secret was sent where it must not be: POST /macros/s/${FAKE_DEPLOYMENT}/exec`,
    "the secret was sent where it must not be: GET /macros/echo",
  ]);
});
