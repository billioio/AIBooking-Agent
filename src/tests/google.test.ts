import assert from "node:assert/strict";
import { createPublicKey, createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import {
  GOOGLE_SCOPES,
  GoogleCalendar,
  OAuthRefreshAuth,
  ServiceAccountAuth,
  createGoogleCalendar,
  parseServiceAccountKey,
  type GoogleAuth,
  type GoogleCalendarOptions,
  type ServiceAccountAuthOptions,
} from "../calendar/google";
import { CalendarError, type CalendarErrorCode, type CalendarTarget, type NewEvent } from "../calendar/source";
import { startFakeGoogle, type FakeGoogle } from "./fakeGoogle";

let fake: FakeGoogle;
before(async () => {
  fake = await startFakeGoogle();
});
after(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.reset();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (text: string): number => Date.parse(text);
const primary: CalendarTarget = { shopId: "shop1", calendarId: "primary", timezone: "Asia/Singapore" };
const shopCalendar: CalendarTarget = { shopId: "shop1", calendarId: "shop@group.calendar.google.com", timezone: "Asia/Singapore" };
const DEC2 = { from: at("2026-12-02T00:00:00+08:00"), to: at("2026-12-03T00:00:00+08:00") };

const newEvent = (override: Partial<NewEvent> = {}): NewEvent => ({
  id: "bk7q3m2c9d4e8f1a",
  summary: "Standard service - Ada Lovelace",
  description: "Customer: Ada Lovelace\nPhone: +6591234567\nBooking code: BK-1234",
  location: "12 Club St, Singapore",
  start: at("2026-12-02T10:00:00+08:00"),
  end: at("2026-12-02T11:00:00+08:00"),
  timeZone: "Asia/Singapore",
  extra: { bookingCode: "BK-1234", shopId: "shop1" },
  ...override,
});
const PRIVATE_TEXT = ["Ada Lovelace", "+6591234567", "BK-1234", "Standard service"];

const key = () => parseServiceAccountKey(fake.serviceAccount.json);
const serviceAccount = (options: ServiceAccountAuthOptions = {}) => new ServiceAccountAuth(key(), { tokenUrl: fake.tokenUrl, timeoutMs: 5000, ...options });
const oauthAuth = () => new OAuthRefreshAuth(fake.oauth, { tokenUrl: fake.tokenUrl, timeoutMs: 5000 });
const calendarWith = (auth: GoogleAuth = serviceAccount(), options: Partial<GoogleCalendarOptions> = {}) => new GoogleCalendar({ auth, apiBase: fake.apiBase, timeoutMs: 5000, ...options });
const apiRequests = () => fake.requests.filter((r) => r.path.startsWith("/calendar/v3"));
const log = () => fake.requests.map((r) => `${r.method} ${r.path} ${r.status}`);

const asFetch = (fn: unknown): typeof fetch => fn as typeof fetch;

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** The real fetch, plus a copy of every request it sent. */
function recording(): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const wrapped = async (input: string, init: RequestInit = {}) => {
    sent.push({ url: input, method: init.method ?? "GET", headers: new Headers(init.headers), body: String(init.body ?? "") });
    return fetch(input, init);
  };
  return { fetch: asFetch(wrapped), sent };
}

interface StubCall {
  url: string;
  init: RequestInit;
}

/** A fetch that never touches the network: the handler decides the answer (or throws). */
function stubFetch(handler: (call: StubCall) => { status?: number; body?: unknown; text?: string }): { fetch: typeof fetch; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const stub = async (input: string, init: RequestInit = {}) => {
    const call = { url: input, init };
    calls.push(call);
    const reply = handler(call);
    return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: asFetch(stub), calls };
}

/** A token source of our own: every invalidate() makes the next token a different one. */
function stubAuth(prefix = "ya29.stub"): GoogleAuth & { invalidations: number } {
  const state = { invalidations: 0 };
  return Object.assign(state, {
    token: async () => `${prefix}-${state.invalidations}`,
    invalidate: () => {
      state.invalidations += 1;
    },
  });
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
  return caught;
}

function assertNoneOf(text: string, secrets: string[]): void {
  for (const secret of secrets) assert.ok(!text.includes(secret), `"${text}" shows ${secret.slice(0, 24)}`);
}

const segment = (text: string): Record<string, unknown> => JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
const freeBusyAnswer = (calendars: unknown) => ({ body: { kind: "calendar#freeBusy", calendars } });

// ---------- the key file ----------

test("google key: a service account key file is read and only what is needed is kept", () => {
  const parsed = parseServiceAccountKey(fake.serviceAccount.json);
  assert.deepEqual(Object.keys(parsed).sort(), ["client_email", "private_key", "token_uri"]);
  assert.equal(parsed.client_email, fake.serviceAccount.clientEmail);
  assert.equal(parsed.token_uri, fake.tokenUrl);
  assert.match(parsed.private_key, /^-----BEGIN PRIVATE KEY-----\n/);

  const bare = parseServiceAccountKey(JSON.stringify({ client_email: "bot@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n" }));
  assert.deepEqual(Object.keys(bare), ["client_email", "private_key"], "token_uri is optional");
  assert.equal(parseServiceAccountKey(`\n  ${fake.serviceAccount.json}\n`).client_email, fake.serviceAccount.clientEmail, "a file read from disk may have blanks around it");
});

test("google key: a bad key is explained in words and the message never shows the key", () => {
  const pem = key().private_key;
  const base64Line = pem.split("\n")[1];
  assert.ok(base64Line.length > 40);
  const valid = { client_email: "bot@p.iam.gserviceaccount.com", private_key: pem };
  const bad: Array<[string, string, RegExp]> = [
    ["truncated JSON holding the key", `{"private_key": ${JSON.stringify(pem)}, "client_email": `, /not valid JSON/],
    ["not JSON at all", `private_key=${pem}`, /not valid JSON/],
    ["empty", "", /not valid JSON/],
    ["a short secret pasted instead of the file", "s3cr3t-pasted-key", /not valid JSON/],
    ["a JSON array", JSON.stringify([pem]), /JSON object/],
    ["a JSON string", JSON.stringify(pem), /JSON object/],
    ["no client_email", JSON.stringify({ private_key: pem }), /client_email/],
    ["client_email is a number", JSON.stringify({ ...valid, client_email: 42 }), /client_email/],
    ["client_email is empty", JSON.stringify({ ...valid, client_email: "" }), /client_email/],
    ["no private_key", JSON.stringify({ client_email: valid.client_email }), /private_key/],
    ["private_key is an object", JSON.stringify({ ...valid, private_key: { pem } }), /private_key/],
    ["private_key is not PKCS8", JSON.stringify({ ...valid, private_key: pem.replace(/BEGIN PRIVATE KEY/g, "BEGIN PUBLIC KEY") }), /BEGIN PRIVATE KEY/],
  ];
  for (const [label, text, expected] of bad) {
    assert.throws(
      () => parseServiceAccountKey(text),
      (error: unknown) => {
        assert.ok(error instanceof Error, label);
        assert.match(error.message, expected, label);
        assertNoneOf(error.message, [base64Line, pem, pem.replace(/\n/g, "\\n")]);
        if (text.length >= 8) assertNoneOf(error.message, [text]);
        return true;
      },
      label,
    );
  }
});

// ---------- signing in ----------

test("google sign-in: the service account JWT is accepted by the token endpoint and checks out independently", async () => {
  const seen = recording();
  const auth = serviceAccount({ fetch: seen.fetch });
  const token = await auth.token();
  assert.match(token, /^ya29\.fake-\d+$/);
  assert.equal(fake.tokenRequests, 1);

  assert.equal(seen.sent.length, 1);
  const [call] = seen.sent;
  assert.equal(call.url, fake.tokenUrl);
  assert.equal(call.method, "POST");
  assert.match(call.headers.get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(call.body);
  assert.deepEqual([...form.keys()].sort(), ["assertion", "grant_type"]);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");

  const assertion = form.get("assertion") ?? "";
  assert.match(assertion, /^[\w-]+\.[\w-]+\.[\w-]+$/, "three base64url parts, no padding");
  const [header, claims, signature] = assertion.split(".");
  assert.deepEqual(segment(header), { alg: "RS256", typ: "JWT" });
  const body = segment(claims) as { iss: string; scope: string; aud: string; iat: number; exp: number };
  assert.deepEqual(Object.keys(body).sort(), ["aud", "exp", "iat", "iss", "scope"], "no sub without a subject");
  assert.equal(body.iss, fake.serviceAccount.clientEmail);
  assert.equal(body.scope, GOOGLE_SCOPES.join(" "));
  assert.equal(body.aud, fake.tokenUrl);
  assert.equal(body.exp - body.iat, 3600);
  assert.ok(Math.abs(body.iat * 1000 - Date.now()) < 30_000);
  const verified = createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(createPublicKey(key().private_key), Buffer.from(signature, "base64url"));
  assert.ok(verified, "an RS256 signature over header.claims made with the key of the file");
});

test("google sign-in: a subject becomes the sub claim, and the scopes are the ones asked for", async () => {
  const seen = recording();
  await serviceAccount({ fetch: seen.fetch, subject: "owner@shop.example", scopes: [...GOOGLE_SCOPES, "https://www.googleapis.com/auth/userinfo.email"] }).token();
  const claims = segment(new URLSearchParams(seen.sent[0].body).get("assertion")!.split(".")[1]);
  assert.equal(claims.sub, "owner@shop.example");
  assert.equal(claims.scope, [...GOOGLE_SCOPES, "https://www.googleapis.com/auth/userinfo.email"].join(" "));

  await expectError(serviceAccount({ scopes: [GOOGLE_SCOPES[0]] }).token(), { code: "auth", definite: true, message: /refused the service account \(invalid_grant\).*scope/ });
});

test("google sign-in: the token URL is the key's token_uri unless one is given", async () => {
  await new ServiceAccountAuth(key()).token();
  assert.equal(fake.tokenRequests, 1);

  const elsewhere = new ServiceAccountAuth({ ...key(), token_uri: "http://127.0.0.1:9/token" }, { tokenUrl: fake.tokenUrl });
  await elsewhere.token();
  assert.equal(fake.tokenRequests, 2);
});

test("google sign-in: the OAuth refresh token is exchanged for an access token", async () => {
  const seen = recording();
  const token = await new OAuthRefreshAuth(fake.oauth, { tokenUrl: fake.tokenUrl, fetch: seen.fetch }).token();
  assert.match(token, /^ya29\.fake-\d+$/);
  assert.equal(seen.sent[0].method, "POST");
  assert.match(seen.sent[0].headers.get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(seen.sent[0].body)), {
    grant_type: "refresh_token",
    client_id: fake.oauth.clientId,
    client_secret: fake.oauth.clientSecret,
    refresh_token: fake.oauth.refreshToken,
  });
});

test("google sign-in: credentials that Google refuses are an auth error that says what is wrong, without a secret", async () => {
  const wrongToken = { ...fake.oauth, refreshToken: "1//the-wrong-refresh-token" };
  let error = await expectError(new OAuthRefreshAuth(wrongToken, { tokenUrl: fake.tokenUrl }).token(), { code: "auth", definite: true, message: /^Google refused the refresh token \(invalid_grant\)/ });
  assertNoneOf(error.message, [wrongToken.refreshToken, fake.oauth.refreshToken, fake.oauth.clientSecret]);

  const wrongSecret = { ...fake.oauth, clientSecret: "the-wrong-client-secret" };
  error = await expectError(new OAuthRefreshAuth(wrongSecret, { tokenUrl: fake.tokenUrl }).token(), { code: "auth", definite: true, message: /^Google refused the refresh token/ });
  assertNoneOf(error.message, [wrongSecret.clientSecret, fake.oauth.clientSecret, fake.oauth.refreshToken]);

  // A key Google does not know: signed by somebody else, or naming another service account.
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  error = await expectError(new ServiceAccountAuth({ ...key(), private_key: stranger.privateKey }, { tokenUrl: fake.tokenUrl }).token(), {
    code: "auth",
    definite: true,
    message: /^Google refused the service account \(invalid_grant\): Invalid JWT Signature/,
  });
  assertNoneOf(error.message, [stranger.privateKey, key().private_key]);
  await expectError(new ServiceAccountAuth({ ...key(), client_email: "someone-else@p.iam.gserviceaccount.com" }, { tokenUrl: fake.tokenUrl }).token(), { code: "auth", definite: true, message: /iss/ });
});

test("google sign-in: whatever Google's answer repeats, the assertion, the key and the secrets stay out of the message", async () => {
  const echo = stubFetch((call) => ({ status: 400, body: { error: "invalid_grant", error_description: `Bad request: ${String(call.init.body)}` } }));
  const sa = new ServiceAccountAuth(key(), { tokenUrl: fake.tokenUrl, fetch: echo.fetch });
  let error = await expectError(sa.token(), { code: "auth", definite: true, message: /^Google refused the service account \(invalid_grant\): Bad request: / });
  assertNoneOf(error.message, [new URLSearchParams(String(echo.calls[0].init.body)).get("assertion")!, key().private_key]);

  const oauth = { clientId: "id.apps.googleusercontent.com", clientSecret: "GOCSPX-super-secret-value", refreshToken: "1//0gRefreshTokenWithSlashes" };
  error = await expectError(new OAuthRefreshAuth(oauth, { tokenUrl: fake.tokenUrl, fetch: echo.fetch }).token(), { code: "auth", definite: true, message: /^Google refused the refresh token/ });
  assertNoneOf(error.message, [oauth.clientSecret, oauth.refreshToken, encodeURIComponent(oauth.refreshToken)]);
});

test("google sign-in: a key that cannot sign is an auth error, found before any request is sent", async () => {
  const net = stubFetch(() => ({ body: { access_token: "x", expires_in: 3600 } }));
  const damaged = { client_email: "bot@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nQUJDREVGRw==\n-----END PRIVATE KEY-----\n" };
  const error = await expectError(new ServiceAccountAuth(damaged, { fetch: net.fetch }).token(), { code: "auth", definite: true, message: /cannot be used to sign in/ });
  assertNoneOf(error.message, ["QUJDREVGRw"]);
  assert.equal(net.calls.length, 0);
});

test("google sign-in: outages and rate limits are 'unavailable', refusals are 'auth', and nothing is definite-false", async () => {
  const table: Array<[number, CalendarErrorCode, RegExp]> = [
    [500, "unavailable", /not available \(HTTP 500\)/],
    [503, "unavailable", /not available \(HTTP 503\)/],
    [429, "unavailable", /not available \(HTTP 429\)/],
    [400, "auth", /\(invalid_grant\)/],
    [401, "auth", /\(invalid_client\)/],
    [403, "auth", /\(invalid_request\)/],
  ];
  for (const [status, code, message] of table) {
    fake.fail({ on: "token", status });
    await expectError(oauthAuth().token(), { code, definite: true, message });
  }
  assert.equal(fake.tokenRequests, table.length);
});

test("google sign-in: no answer, no connection and a nonsense answer are all 'unavailable'", async () => {
  fake.fail({ on: "token", hang: true });
  await expectError(new OAuthRefreshAuth(fake.oauth, { tokenUrl: fake.tokenUrl, timeoutMs: 150 }).token(), { code: "unavailable", definite: true, message: /no answer within 150 ms/ });

  const gone = await startFakeGoogle();
  const goneUrl = gone.tokenUrl;
  await gone.close();
  await expectError(new OAuthRefreshAuth(fake.oauth, { tokenUrl: goneUrl, timeoutMs: 2000 }).token(), { code: "unavailable", definite: true, message: /cannot reach Google's sign-in service/ });

  for (const reply of [{ text: "<html>captive portal</html>" }, { body: {} }, { body: { access_token: "" } }]) {
    const stub = stubFetch(() => reply);
    await expectError(new OAuthRefreshAuth(fake.oauth, { fetch: stub.fetch }).token(), { code: "unavailable", definite: true, message: /without an access token/ });
  }
  const html = stubFetch(() => ({ status: 502, text: "<html>Bad gateway</html>" }));
  await expectError(new OAuthRefreshAuth(fake.oauth, { fetch: html.fetch }).token(), { code: "unavailable", definite: true, message: /HTTP 502/ });
});

test("google sign-in: the token is cached until a minute before it expires", async () => {
  let clock = Date.now();
  const auth = serviceAccount({ now: () => clock });
  const first = await auth.token();
  assert.equal(await auth.token(), first);
  assert.equal(fake.tokenRequests, 1);

  clock += 58 * 60_000;
  assert.equal(await auth.token(), first, "58 minutes in: still good");
  assert.equal(fake.tokenRequests, 1);

  clock += 90_000;
  const second = await auth.token();
  assert.notEqual(second, first, "59.5 minutes in: inside the last minute, so a new one");
  assert.equal(fake.tokenRequests, 2);
  assert.equal(await auth.token(), second);
  assert.equal(fake.tokenRequests, 2);

  const oauthClock = { now: Date.now() };
  const refresh = new OAuthRefreshAuth(fake.oauth, { tokenUrl: fake.tokenUrl, now: () => oauthClock.now });
  const firstOAuthToken = await refresh.token();
  oauthClock.now += 3600_000;
  assert.notEqual(await refresh.token(), firstOAuthToken);
  assert.equal(fake.tokenRequests, 4);
});

test("google sign-in: invalidate() drops the token, and callers that ask together share one request", async () => {
  const auth = serviceAccount();
  const tokens = await Promise.all([auth.token(), auth.token(), auth.token(), auth.token()]);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(fake.tokenRequests, 1);

  auth.invalidate();
  const [a, b] = await Promise.all([auth.token(), auth.token()]);
  assert.equal(a, b);
  assert.notEqual(a, tokens[0]);
  assert.equal(fake.tokenRequests, 2);

  const refresh = oauthAuth();
  const others = await Promise.all([refresh.token(), refresh.token(), refresh.token()]);
  assert.equal(new Set(others).size, 1);
  assert.equal(fake.tokenRequests, 3);
});

test("google sign-in: many calendar calls, even simultaneous first ones, need one sign-in and use one token", async () => {
  const seen = recording();
  const calendar = calendarWith(serviceAccount(), { fetch: seen.fetch });
  await Promise.all([calendar.busy(primary, DEC2.from, DEC2.to), calendar.busy(shopCalendar, DEC2.from, DEC2.to), calendar.ping(primary), calendar.createEvent(primary, newEvent())]);
  assert.equal(fake.tokenRequests, 1);
  await calendar.busy(primary, DEC2.from, DEC2.to);
  await calendar.createEvent(primary, newEvent({ id: "second0001" }));
  await calendar.ping(shopCalendar);
  assert.equal(fake.tokenRequests, 1);
  assert.equal(seen.sent.length, 7);
  assert.equal(new Set(seen.sent.map((call) => call.headers.get("authorization"))).size, 1);
});

test("google sign-in: a failed token request is shared by those waiting for it and is not remembered", async () => {
  fake.fail({ on: "token", status: 503 });
  const auth = serviceAccount();
  const results = await Promise.allSettled([auth.token(), auth.token(), auth.token()]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "rejected", "rejected"],
  );
  assert.equal(fake.tokenRequests, 1);
  assert.match(await auth.token(), /^ya29\.fake-/);
  assert.equal(fake.tokenRequests, 2);
});

// ---------- reading busy time ----------

test("google busy: seeded blocks and the events we created come back as intervals, other calendars do not leak in", async () => {
  const lunch = { start: at("2026-12-02T12:00:00+08:00"), end: at("2026-12-02T13:00:00+08:00") };
  const dentist = { start: at("2026-12-03T15:30:00+08:00"), end: at("2026-12-03T16:00:00+08:00") };
  fake.addBusy("primary", lunch.start, lunch.end, "Lunch");
  fake.addBusy("primary", dentist.start, dentist.end);
  fake.addBusy(shopCalendar.calendarId, at("2026-12-02T20:00:00+08:00"), at("2026-12-02T21:00:00+08:00"));
  const calendar = calendarWith();
  await calendar.createEvent(primary, newEvent());

  const window = { from: at("2026-12-02T00:00:00+08:00"), to: at("2026-12-04T00:00:00+08:00") };
  assert.deepEqual(await calendar.busy(primary, window.from, window.to), [{ start: newEvent().start, end: newEvent().end }, lunch, dentist]);
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [{ start: newEvent().start, end: newEvent().end }, lunch], "only what overlaps the window");
  assert.deepEqual(await calendar.busy(primary, at("2026-12-05T00:00:00+08:00"), at("2026-12-06T00:00:00+08:00")), []);
  assert.deepEqual(await calendar.busy(shopCalendar, DEC2.from, DEC2.to), [{ start: at("2026-12-02T20:00:00+08:00"), end: at("2026-12-02T21:00:00+08:00") }]);
});

test("google busy: sends Google's freeBusy request", async () => {
  const seen = recording();
  await calendarWith(serviceAccount(), { fetch: seen.fetch }).busy(shopCalendar, DEC2.from, DEC2.to);
  assert.equal(seen.sent.length, 1);
  const [call] = seen.sent;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${fake.apiBase}/freeBusy`);
  assert.match(call.headers.get("authorization") ?? "", /^Bearer ya29\.fake-\d+$/);
  assert.equal(call.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(call.body), {
    timeMin: "2026-12-01T16:00:00.000Z",
    timeMax: "2026-12-02T16:00:00.000Z",
    timeZone: "Asia/Singapore",
    items: [{ id: "shop@group.calendar.google.com" }],
  });
});

test("google busy: a window longer than 31 days becomes consecutive requests of at most 31 days", async () => {
  const from = at("2026-12-01T00:00:00Z");
  const to = from + 70 * DAY;
  fake.addBusy("primary", from + 40 * DAY, from + 40 * DAY + HOUR);
  fake.addBusy("primary", from + 2 * DAY, from + 2 * DAY + HOUR);
  fake.addBusy("primary", to - 2 * HOUR, to - HOUR);

  const seen = recording();
  const busy = await calendarWith(serviceAccount(), { fetch: seen.fetch }).busy(primary, from, to);
  assert.deepEqual(busy, [
    { start: from + 2 * DAY, end: from + 2 * DAY + HOUR },
    { start: from + 40 * DAY, end: from + 40 * DAY + HOUR },
    { start: to - 2 * HOUR, end: to - HOUR },
  ]);
  const asked = seen.sent.filter((call) => call.url === `${fake.apiBase}/freeBusy`).map((call) => JSON.parse(call.body) as { timeMin: string; timeMax: string });
  assert.equal(asked.length, 3);
  assert.equal(asked[0].timeMin, new Date(from).toISOString());
  assert.equal(asked[2].timeMax, new Date(to).toISOString());
  for (const [index, request] of asked.entries()) {
    assert.ok(Date.parse(request.timeMax) - Date.parse(request.timeMin) <= 31 * DAY);
    if (index > 0) assert.equal(request.timeMin, asked[index - 1].timeMax, "no gap and no overlap between the requests");
  }
  assert.equal(apiRequests().length, 3);
  assert.ok(apiRequests().every((r) => r.status === 200));
});

test("google busy: 31 days is one request, a millisecond more is two, and an empty window asks nothing", async () => {
  const from = at("2026-12-01T00:00:00Z");
  const calendar = calendarWith();
  await calendar.busy(primary, from, from + 31 * DAY);
  assert.equal(apiRequests().length, 1);
  await calendar.busy(primary, from, from + 31 * DAY + 1);
  assert.equal(apiRequests().length, 3);

  fake.requests.length = 0;
  assert.deepEqual(await calendar.busy(primary, from, from), []);
  assert.deepEqual(await calendar.busy(primary, from + DAY, from), []);
  assert.equal(fake.requests.length, 0);
  for (const [a, b] of [[Number.NaN, from], [from, Number.POSITIVE_INFINITY], [from, 1e20]]) {
    await expectError(calendar.busy(primary, a, b), { code: "rejected", definite: true });
  }
  assert.equal(fake.requests.length, 0);
});

test("google busy: an unknown or unshared calendar is not_found and the message names it", async () => {
  const stranger = { ...primary, calendarId: "nobody@group.calendar.google.com" };
  const error = await expectError(calendarWith().busy(stranger, DEC2.from, DEC2.to), { code: "not_found", definite: true, message: /nobody@group\.calendar\.google\.com .*not found.*shared/ });
  assert.match(error.message, /notFound/);
});

test("google busy: what Google says about a calendar decides the error code", async () => {
  const cases: Array<[string, CalendarErrorCode, RegExp]> = [
    ["notFound", "not_found", /Google Calendar primary was not found/],
    ["forbidden", "auth", /refused to read calendar primary \(forbidden\).*Make changes to events/],
    ["internalError", "unavailable", /could not read primary right now \(internalError\)/],
    ["not a valid reason!", "auth", /\(unknown\)/],
  ];
  for (const [reason, code, message] of cases) {
    const stub = stubFetch(() => freeBusyAnswer({ primary: { errors: [{ domain: "global", reason }], busy: [] } }));
    await expectError(calendarWith(stubAuth(), { fetch: stub.fetch }).busy(primary, DEC2.from, DEC2.to), { code, definite: true, message });
  }
});

test("google busy: a single answer under another name is ours, an ambiguous or unreadable answer is never 'all free'", async () => {
  const blocks = [{ start: "2026-12-02T04:00:00Z", end: "2026-12-02T05:00:00+00:00" }];
  const echoed = stubFetch(() => freeBusyAnswer({ "owner@gmail.com": { busy: blocks } }));
  assert.deepEqual(await calendarWith(stubAuth(), { fetch: echoed.fetch }).busy(primary, DEC2.from, DEC2.to), [{ start: at("2026-12-02T04:00:00Z"), end: at("2026-12-02T05:00:00Z") }]);

  const exact = stubFetch(() => freeBusyAnswer({ "other@x.com": { busy: [] }, primary: { busy: blocks } }));
  assert.equal((await calendarWith(stubAuth(), { fetch: exact.fetch }).busy(primary, DEC2.from, DEC2.to)).length, 1, "the entry with our id wins");

  const noBusyList = stubFetch(() => freeBusyAnswer({ primary: {} }));
  assert.deepEqual(await calendarWith(stubAuth(), { fetch: noBusyList.fetch }).busy(primary, DEC2.from, DEC2.to), [], "Google may leave out an empty list");

  const unreadable = [
    { text: "" },
    { text: "<html>oops</html>" },
    { body: [] },
    { body: {} },
    { body: { calendars: [] } },
    { body: { calendars: {} } },
    { body: { calendars: { "a@x.com": { busy: [] }, "b@x.com": { busy: [] } } } },
    { body: { calendars: { primary: "busy" } } },
    { body: { calendars: { primary: { busy: "yes" } } } },
  ];
  for (const reply of unreadable) {
    const stub = stubFetch(() => reply);
    await expectError(calendarWith(stubAuth(), { fetch: stub.fetch }).busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /cannot be understood/ });
  }
});

test("google busy: invalid and empty blocks are dropped, the rest is sorted", async () => {
  const stub = stubFetch(() =>
    freeBusyAnswer({
      primary: {
        busy: [
          { start: "2026-12-02T06:00:00Z", end: "2026-12-02T07:00:00Z" },
          { start: "2026-12-02T01:00:00Z", end: "2026-12-02T02:00:00Z" },
          { start: "2026-12-02T03:00:00Z", end: "2026-12-02T03:00:00Z" },
          { start: "2026-12-02T05:00:00Z", end: "2026-12-02T04:00:00Z" },
          { start: "garbage", end: "2026-12-02T08:00:00Z" },
          { start: "2026-12-02T09:00:00Z" },
          { end: "2026-12-02T10:00:00Z" },
          { start: 1, end: 2 },
          null,
          "x",
          { start: "2026-12-02T01:30:00+00:00", end: "2026-12-02T02:30:00Z" },
        ],
      },
    }),
  );
  assert.deepEqual(await calendarWith(stubAuth(), { fetch: stub.fetch }).busy(primary, DEC2.from, DEC2.to), [
    { start: at("2026-12-02T01:00:00Z"), end: at("2026-12-02T02:00:00Z") },
    { start: at("2026-12-02T01:30:00Z"), end: at("2026-12-02T02:30:00Z") },
    { start: at("2026-12-02T06:00:00Z"), end: at("2026-12-02T07:00:00Z") },
  ]);
});

test("google busy: failed reads are definite, and only outages are 'unavailable'", async () => {
  const calendar = calendarWith();
  const table: Array<[number, CalendarErrorCode, RegExp]> = [
    [503, "unavailable", /not available right now \(HTTP 503, backendError\)/],
    [500, "unavailable", /HTTP 500/],
    [429, "unavailable", /HTTP 429, rateLimitExceeded/],
    [400, "rejected", /rejected the request \(HTTP 400, badRequest\)/],
    [403, "auth", /refused access to calendar primary \(HTTP 403, forbidden\)/],
    [404, "not_found", /not found/],
  ];
  for (const [status, code, message] of table) {
    fake.fail({ on: "freebusy", status });
    await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code, definite: true, message });
  }
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [], "the failures were one-offs");
});

test("google busy: no answer within the timeout is 'unavailable', and a read is still definite", async () => {
  fake.fail({ on: "freebusy", hang: true });
  const started = Date.now();
  await expectError(calendarWith(serviceAccount(), { timeoutMs: 150 }).busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /no answer within 150 ms/ });
  assert.ok(Date.now() - started < 3000);
});

test("google busy: Google's rate limit arrives as HTTP 403 and is still just 'try later'", async () => {
  const limited = stubFetch(() => ({ status: 403, body: { error: { code: 403, message: "Rate Limit Exceeded", errors: [{ domain: "usageLimits", reason: "rateLimitExceeded" }] } } }));
  const calendar = calendarWith(stubAuth(), { fetch: limited.fetch });
  await expectError(calendar.busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /rateLimitExceeded/ });
  await expectError(calendar.createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /rateLimitExceeded.*may or may not/ });

  const disabled = stubFetch(() => ({
    status: 403,
    body: { error: { code: 403, message: "Google Calendar API has not been used in project 123 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=123 then retry.", errors: [{ reason: "accessNotConfigured" }] } },
  }));
  await expectError(calendarWith(stubAuth(), { fetch: disabled.fetch }).busy(primary, DEC2.from, DEC2.to), {
    code: "auth",
    definite: true,
    message: /accessNotConfigured\): Google Calendar API has not been used in project 123 before or it is disabled\. Enable it by visiting https:\/\/console\.developers\.google\.com.*\. Share the calendar/,
  });
});

test("google busy: a 401 (token revoked) drops the token, signs in again and repeats the request once", async () => {
  const calendar = calendarWith();
  await calendar.busy(primary, DEC2.from, DEC2.to);
  assert.equal(fake.tokenRequests, 1);

  fake.revokeTokens();
  fake.requests.length = 0;
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), []);
  assert.equal(fake.tokenRequests, 2);
  assert.deepEqual(log(), ["POST /calendar/v3/freeBusy 401", "POST /token 200", "POST /calendar/v3/freeBusy 200"]);
});

test("google busy: a token that is refused twice is an auth error, after one retry and no more", async () => {
  const auth = stubAuth();
  const error = await expectError(calendarWith(auth).busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /did not accept the credentials for calendar primary \(HTTP 401, authError\)/ });
  assertNoneOf(error.message, ["ya29.stub"]);
  assert.equal(auth.invalidations, 1);
  assert.deepEqual(log(), ["POST /calendar/v3/freeBusy 401", "POST /calendar/v3/freeBusy 401"]);
});

// ---------- creating the event ----------

test("google createEvent: sends the event the way Google's API expects and returns the link", async () => {
  const seen = recording();
  const calendar = calendarWith(serviceAccount(), { fetch: seen.fetch });
  const event = newEvent();
  const created = await calendar.createEvent(shopCalendar, event);
  assert.deepEqual(created, { id: event.id, link: `https://calendar.google.com/event?eid=${event.id}`, existed: false });

  assert.equal(seen.sent.length, 1);
  const [call] = seen.sent;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${fake.apiBase}/calendars/shop%40group.calendar.google.com/events?sendUpdates=none`);
  assert.match(call.headers.get("authorization") ?? "", /^Bearer ya29\.fake-\d+$/);
  assert.equal(call.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(call.body), {
    id: event.id,
    summary: "Standard service - Ada Lovelace",
    description: event.description,
    location: "12 Club St, Singapore",
    start: { dateTime: "2026-12-02T02:00:00.000Z", timeZone: "Asia/Singapore" },
    end: { dateTime: "2026-12-02T03:00:00.000Z", timeZone: "Asia/Singapore" },
    reminders: { useDefault: true },
    transparency: "opaque",
    extendedProperties: { private: { bookingCode: "BK-1234", shopId: "shop1" } },
  });

  const [stored] = fake.events(shopCalendar.calendarId);
  assert.equal(fake.events(shopCalendar.calendarId).length, 1);
  assert.deepEqual(fake.events("primary"), []);
  assert.equal(stored.id, event.id);
  assert.equal(stored.summary, event.summary);
  assert.equal(stored.description, event.description);
  assert.equal(stored.location, event.location);
  assert.equal(stored.start, event.start);
  assert.equal(stored.end, event.end);
  assert.equal(stored.timeZone, "Asia/Singapore");
  assert.deepEqual(stored.reminders, { useDefault: true });
  assert.deepEqual(stored.extendedProperties, { private: { bookingCode: "BK-1234", shopId: "shop1" } });
  assert.equal(stored.transparency, "opaque");
  assert.ok(Math.abs(stored.receivedAt - Date.now()) < 30_000);
});

test("google createEvent: no location and no extra properties means neither is sent", async () => {
  const seen = recording();
  const calendar = calendarWith(serviceAccount(), { fetch: seen.fetch });
  await calendar.createEvent(primary, newEvent({ id: "plain00001", location: undefined, extra: undefined }));
  await calendar.createEvent(primary, newEvent({ id: "plain00002", location: "", extra: {} }));
  for (const call of seen.sent) {
    const body = JSON.parse(call.body) as Record<string, unknown>;
    assert.ok(!("location" in body));
    assert.ok(!("extendedProperties" in body));
    assert.equal(body.description, newEvent().description);
  }
  const [first, second] = fake.events("primary");
  assert.equal(first.location, undefined);
  assert.equal(first.extendedProperties, undefined);
  assert.equal(second.id, "plain00002");
});

test("google createEvent: the same id twice stores one event and the second call says it existed", async () => {
  const calendar = calendarWith();
  const event = newEvent();
  assert.equal((await calendar.createEvent(primary, event)).existed, false);
  assert.deepEqual(await calendar.createEvent(primary, event), { id: event.id, existed: true });
  assert.equal(fake.events("primary").length, 1);
  assert.deepEqual(
    log().filter((line) => line.includes("/events")),
    ["POST /calendar/v3/calendars/primary/events 200", "POST /calendar/v3/calendars/primary/events 409"],
  );
  assert.equal((await calendar.createEvent(primary, newEvent({ id: "other00001" }))).existed, false);
  assert.equal(fake.events("primary").length, 2);
});

test("google createEvent: an answer that was lost does not duplicate the booking when the caller tries again", async () => {
  const calendar = calendarWith(serviceAccount(), { timeoutMs: 200 });
  const event = newEvent();
  fake.fail({ on: "insert", status: 503, afterStoring: true });
  await expectError(calendar.createEvent(primary, event), { code: "unavailable", definite: false, message: /may or may not have been created/ });
  assert.equal(fake.events("primary").length, 1, "Google had created it after all");
  assert.deepEqual(await calendar.createEvent(primary, event), { id: event.id, existed: true });

  const second = newEvent({ id: "second0001" });
  fake.fail({ on: "insert", hang: true, afterStoring: true });
  await expectError(calendar.createEvent(primary, second), { code: "unavailable", definite: false, message: /no answer within 200 ms/ });
  assert.deepEqual(await calendar.createEvent(primary, second), { id: second.id, existed: true });
  assert.equal(fake.events("primary").length, 2);
});

test("google createEvent: an outage is 'unavailable' with an unknown outcome, and the retry with the same id works", async () => {
  const calendar = calendarWith();
  const event = newEvent();
  for (const status of [503, 500, 429]) {
    fake.fail({ on: "insert", status });
    await expectError(calendar.createEvent(primary, event), { code: "unavailable", definite: false, message: new RegExp(`HTTP ${status}.*may or may not have been created`) });
    assert.equal(fake.events("primary").length, 0);
  }
  assert.deepEqual(await calendar.createEvent(primary, event), { id: event.id, link: `https://calendar.google.com/event?eid=${event.id}`, existed: false });
});

test("google createEvent: no answer, and no connection, are 'unavailable' with an unknown outcome", async () => {
  fake.fail({ on: "insert", hang: true });
  await expectError(calendarWith(serviceAccount(), { timeoutMs: 150 }).createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /no answer within 150 ms/ });
  assert.equal(fake.events("primary").length, 0);

  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) });
  const down = stubFetch(() => {
    throw refused;
  });
  await expectError(calendarWith(stubAuth(), { fetch: down.fetch }).createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /cannot reach Google Calendar \(ECONNREFUSED\)/ });
  await expectError(calendarWith(stubAuth(), { fetch: down.fetch }).busy(primary, DEC2.from, DEC2.to), { code: "unavailable", definite: true, message: /ECONNREFUSED/ });

  const odd = stubFetch(() => {
    throw "boom";
  });
  await expectError(calendarWith(stubAuth(), { fetch: odd.fetch }).createEvent(primary, newEvent()), { code: "unavailable", definite: false, message: /network error/ });
});

test("google createEvent: no permission is an auth error that tells the operator what to change", async () => {
  fake.fail({ on: "insert", status: 403 });
  const error = await expectError(calendarWith().createEvent(shopCalendar, newEvent()), {
    code: "auth",
    definite: true,
    message: /refused access to calendar shop@group\.calendar\.google\.com \(HTTP 403, forbidden\)/,
  });
  assert.match(error.message, /Share the calendar with the service account with "Make changes to events" permission, or check the OAuth scopes/);
  assert.equal(fake.events(shopCalendar.calendarId).length, 0);
});

test("google createEvent: a 401 is retried once with a fresh token, and a second 401 is an auth error", async () => {
  const calendar = calendarWith();
  await calendar.busy(primary, DEC2.from, DEC2.to);
  fake.revokeTokens();
  fake.requests.length = 0;
  assert.equal((await calendar.createEvent(primary, newEvent())).existed, false);
  assert.deepEqual(log(), ["POST /calendar/v3/calendars/primary/events 401", "POST /token 200", "POST /calendar/v3/calendars/primary/events 200"]);
  assert.equal(fake.events("primary").length, 1);

  fake.reset();
  fake.fail({ on: "insert", status: 401, times: 2 });
  const refused = await expectError(calendarWith().createEvent(primary, newEvent({ id: "again00001" })), { code: "auth", definite: true, message: /did not accept the credentials.*Make changes to events/ });
  assertNoneOf(refused.message, ["ya29."]);
  assert.deepEqual(log(), ["POST /token 200", "POST /calendar/v3/calendars/primary/events 401", "POST /token 200", "POST /calendar/v3/calendars/primary/events 401"]);
  assert.equal(fake.events("primary").length, 0);
});

test("google createEvent: an unknown calendar is not_found", async () => {
  const stranger = { ...primary, calendarId: "nobody@group.calendar.google.com" };
  await expectError(calendarWith().createEvent(stranger, newEvent()), { code: "not_found", definite: true, message: /nobody@group\.calendar\.google\.com was not found \(HTTP 404, notFound\)/ });
  assert.deepEqual(log().filter((line) => line.includes("/events")), ["POST /calendar/v3/calendars/nobody%40group.calendar.google.com/events 404"]);
});

test("google createEvent: data Google refuses is 'rejected' and definite", async () => {
  const calendar = calendarWith();
  for (const status of [400, 422]) {
    fake.fail({ on: "insert", status });
    await expectError(calendar.createEvent(primary, newEvent()), { code: "rejected", definite: true, message: new RegExp(`rejected the event \\(HTTP ${status}`) });
  }
  // What the fake itself checks, the way Google does.
  const error = await expectError(calendar.createEvent(primary, newEvent({ id: "NOT a valid ID" })), { code: "rejected", definite: true, message: /rejected the event \(HTTP 400, invalid\): Invalid resource id value/ });
  assertNoneOf(error.message, PRIVATE_TEXT);
  await expectError(calendar.createEvent(primary, newEvent({ timeZone: "Mars/Olympus_Mons" })), { code: "rejected", definite: true, message: /timeZone/ });
  assert.equal(fake.events("primary").length, 0);
});

test("google createEvent: an event that cannot be valid is refused without a request", async () => {
  const calendar = calendarWith();
  const event = newEvent();
  await expectError(calendar.createEvent(primary, { ...event, end: event.start }), { code: "rejected", definite: true, message: /end after it starts/ });
  await expectError(calendar.createEvent(primary, { ...event, start: Number.NaN }), { code: "rejected", definite: true });
  await expectError(calendar.createEvent(primary, { ...event, end: Number.POSITIVE_INFINITY }), { code: "rejected", definite: true });
  assert.equal(fake.requests.length, 0);
});

test("google createEvent: a calendar id with special characters is encoded in the path", async () => {
  fake.addCalendar("team+shop/one@group.calendar.google.com");
  await calendarWith().createEvent({ ...primary, calendarId: "team+shop/one@group.calendar.google.com" }, newEvent());
  assert.deepEqual(log().filter((line) => line.includes("/events")), ["POST /calendar/v3/calendars/team%2Bshop%2Fone%40group.calendar.google.com/events 200"]);
  assert.equal(fake.events("team+shop/one@group.calendar.google.com").length, 1);
});

test("google createEvent: the event we create is busy time right away", async () => {
  const calendar = calendarWith();
  const event = newEvent();
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), []);
  await calendar.createEvent(primary, event);
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [{ start: event.start, end: event.end }]);
});

// ---------- what a message may show ----------

test("google errors: neither the access token nor the event text ever shows up in a message", async () => {
  const event = newEvent();
  const token = await new OAuthRefreshAuth(fake.oauth, { tokenUrl: fake.tokenUrl }).token();
  const secrets = [...PRIVATE_TEXT, event.description, event.summary, "ya29."];

  const messages: string[] = [];
  const collect = async (work: Promise<unknown>) => {
    const error = await work.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof CalendarError, String(error));
    messages.push(error.message);
    assert.equal(error.stack?.includes(event.description), false);
  };

  const calendar = calendarWith(serviceAccount(), { timeoutMs: 150 });
  for (const status of [400, 401, 403, 404, 422, 429, 500, 503]) {
    fake.fail({ on: "insert", status, times: status === 401 ? 2 : 1 });
    await collect(calendar.createEvent(primary, event));
  }
  fake.fail({ on: "insert", hang: true });
  await collect(calendar.createEvent(primary, event));
  await collect(calendar.createEvent({ ...primary, calendarId: "nobody@group.calendar.google.com" }, event));
  fake.fail({ on: "freebusy", status: 403 });
  await collect(calendar.busy(primary, DEC2.from, DEC2.to));

  // A server that repeats the request and the credentials back at us.
  const echo = stubFetch((call) => ({ status: 400, body: { error: { code: 400, message: `Invalid value: ${String(call.init.body)} (${JSON.stringify(call.init.headers)})`, errors: [{ reason: "invalid" }] } } }));
  const echoing = calendarWith(stubAuth(token), { fetch: echo.fetch });
  await collect(echoing.createEvent(primary, event));
  const forbidden = stubFetch(() => ({ status: 403, body: { error: { code: 403, message: `No access for ${event.summary}: ${event.description} (token ${token}-0)`, errors: [{ reason: "forbidden" }] } } }));
  await collect(calendarWith(stubAuth(token), { fetch: forbidden.fetch }).createEvent(primary, event));

  assert.equal(messages.length, 13);
  for (const message of messages) {
    assertNoneOf(message, [...secrets, token]);
    assert.ok(message.length < 700, message);
  }
  // Google's own explanation is still passed on where it has nothing of ours in it.
  assert.ok(messages.some((m) => /Invalid value: .*…/.test(m)), "the explanation survives with our text cut out");
});

// ---------- ping ----------

test("google errors: Google's explanation is tidied and cut short, here and when signing in", async () => {
  const untidy = stubFetch(() => ({ status: 400, body: { error: { code: 400, message: `Invalid   value\nfor: ${"y".repeat(5000)}`, errors: [{ reason: "invalid" }] } } }));
  const long = await expectError(calendarWith(stubAuth(), { fetch: untidy.fetch }).createEvent(primary, newEvent()), { code: "rejected", definite: true, message: /\(HTTP 400, invalid\): Invalid value for: y+…$/ });
  assert.ok(long.message.length < 400, `${long.message.length} characters`);

  const forbidden = stubFetch(() => ({ status: 403, body: { error: { code: 403, message: "The caller does not have permission.", errors: [{ reason: "forbidden" }] } } }));
  const refused = await expectError(calendarWith(stubAuth(), { fetch: forbidden.fetch }).busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /\(HTTP 403, forbidden\): The caller does not have permission\. Share the calendar/ });
  assert.doesNotMatch(refused.message, /\.\./);

  const wordy = stubFetch(() => ({ status: 400, body: { error: "invalid_grant", error_description: "z".repeat(5000) } }));
  const signIn = await expectError(new OAuthRefreshAuth(fake.oauth, { fetch: wordy.fetch }).token(), { code: "auth", definite: true, message: /^Google refused the refresh token \(invalid_grant\): z+…$/ });
  assert.ok(signIn.message.length < 400, `${signIn.message.length} characters`);

  const odd = stubFetch(() => ({ status: 403, body: { error: { code: 403, message: "x", errors: [{ reason: "not an identifier <script>" }] } } }));
  const guarded = await expectError(calendarWith(stubAuth(), { fetch: odd.fetch }).busy(primary, DEC2.from, DEC2.to), { code: "auth", definite: true, message: /\(HTTP 403\): x\./ });
  assert.doesNotMatch(guarded.message, /script/);
});

// ---------- ping ----------

test("google ping: reports readable and unreadable calendars without throwing", async () => {
  const calendar = calendarWith();
  assert.equal(calendar.kind, "google");
  assert.deepEqual(await calendar.ping(primary), { ok: true, detail: "Google Calendar primary is readable" });
  assert.deepEqual(await calendar.ping(shopCalendar), { ok: true, detail: "Google Calendar shop@group.calendar.google.com is readable" });

  const stranger = { ...primary, calendarId: "nobody@group.calendar.google.com" };
  const unreadable = await calendar.ping(stranger);
  assert.equal(unreadable.ok, false);
  const expected = await calendar.busy(stranger, 0, 1).catch((error: unknown) => (error as Error).message);
  assert.equal(unreadable.detail, expected, "the detail is the message of the CalendarError");
  assert.match(unreadable.detail, /nobody@group\.calendar\.google\.com/);

  fake.fail({ on: "freebusy", status: 503 });
  const down = await calendar.ping(primary);
  assert.equal(down.ok, false);
  assert.match(down.detail, /HTTP 503/);

  const asked = recording();
  const startedAt = Date.now();
  await calendarWith(serviceAccount(), { fetch: asked.fetch }).ping(primary);
  const window = JSON.parse(asked.sent[0].body) as { timeMin: string; timeMax: string };
  assert.ok(Date.parse(window.timeMin) >= startedAt - 1000 && Date.parse(window.timeMin) <= Date.now() + 1000);
  assert.equal(Date.parse(window.timeMax) - Date.parse(window.timeMin), HOUR, "the next 60 minutes");
});

test("google ping: never throws, whatever goes wrong", async () => {
  const brokenAuth: GoogleAuth = {
    token: () => Promise.reject(new Error("the token source exploded")),
    invalidate: () => undefined,
  };
  const result = await calendarWith(brokenAuth).ping(primary);
  assert.equal(result.ok, false);
  assert.match(result.detail, /exploded/);

  const signIn = await calendarWith(new OAuthRefreshAuth({ ...fake.oauth, refreshToken: "1//wrong" }, { tokenUrl: fake.tokenUrl })).ping(primary);
  assert.equal(signIn.ok, false);
  assert.match(signIn.detail, /^Google refused the refresh token \(invalid_grant\)/);
  assertNoneOf(signIn.detail, ["1//wrong", fake.oauth.clientSecret]);

  const odd = stubFetch(() => {
    throw undefined;
  });
  assert.equal((await calendarWith(stubAuth(), { fetch: odd.fetch }).ping(primary)).ok, false);
  assert.equal(calendarWith().close(), undefined);
});

// ---------- putting it together ----------

test("google setup: needs exactly one kind of credentials, and says so in words", () => {
  const json = fake.serviceAccount.json;
  assert.throws(() => createGoogleCalendar({}), /no Google credentials/);
  assert.throws(() => createGoogleCalendar({ serviceAccountJson: "  " }), /no Google credentials/);
  assert.throws(() => createGoogleCalendar({ oauth: { clientId: "", clientSecret: "", refreshToken: "" } }), /no Google credentials/);
  assert.throws(() => createGoogleCalendar({ serviceAccountJson: json, oauth: fake.oauth }), /not both/);
  assert.throws(() => createGoogleCalendar({ oauth: { ...fake.oauth, refreshToken: "" } }), /client id, a client secret and a refresh token/);
  assert.throws(
    () => createGoogleCalendar({ serviceAccountJson: json.slice(0, 80) }),
    (error: unknown) => error instanceof Error && /not valid JSON/.test(error.message) && !error.message.includes(json.slice(0, 80)),
  );
  assert.throws(() => createGoogleCalendar({ serviceAccountJson: JSON.stringify({ client_email: "a@b.c" }) }), /private_key/);
  assert.ok(createGoogleCalendar({ serviceAccountJson: json }) instanceof GoogleCalendar);
  assert.ok(createGoogleCalendar({ oauth: fake.oauth }) instanceof GoogleCalendar);
  assert.ok(createGoogleCalendar({ serviceAccountJson: json, oauth: { clientId: "", clientSecret: "", refreshToken: "" } }) instanceof GoogleCalendar, "an empty OAuth block counts as not given");
});

test("google setup: a calendar built from a service account key works end to end", async () => {
  const calendar = createGoogleCalendar({ serviceAccountJson: fake.serviceAccount.json, apiBase: `${fake.apiBase}/`, timeoutMs: 5000 });
  assert.equal(calendar.kind, "google");
  assert.equal((await calendar.ping(primary)).ok, true);
  const event = newEvent();
  assert.equal((await calendar.createEvent(primary, event)).existed, false);
  assert.deepEqual(await calendar.busy(primary, DEC2.from, DEC2.to), [{ start: event.start, end: event.end }]);
  assert.equal(fake.tokenRequests, 1);
  assert.deepEqual(log().filter((line) => line.startsWith("POST /token")), ["POST /token 200"]);
  assert.ok(apiRequests().every((r) => r.path.startsWith("/calendar/v3/") && r.status === 200), "a trailing slash on apiBase makes no difference");
});

test("google setup: a calendar built from OAuth credentials works end to end, and the token URL can be overridden", async () => {
  const calendar = createGoogleCalendar({ oauth: fake.oauth, apiBase: fake.apiBase, tokenUrl: fake.tokenUrl, timeoutMs: 5000 });
  assert.equal((await calendar.ping(shopCalendar)).ok, true);
  assert.equal((await calendar.createEvent(shopCalendar, newEvent())).existed, false);
  assert.equal(fake.events(shopCalendar.calendarId).length, 1);
  assert.equal(fake.tokenRequests, 1);

  const wrong = createGoogleCalendar({ oauth: { ...fake.oauth, clientSecret: "wrong" }, apiBase: fake.apiBase, tokenUrl: fake.tokenUrl });
  await expectError(wrong.createEvent(shopCalendar, newEvent({ id: "never00001" })), { code: "auth", definite: true, message: /Google refused the refresh token/ });
  assert.equal(fake.events(shopCalendar.calendarId).length, 1);
});

test("google setup: the timeout applies to every request of the calendar", async () => {
  fake.fail({ on: "freebusy", hang: true });
  const calendar = createGoogleCalendar({ serviceAccountJson: fake.serviceAccount.json, apiBase: fake.apiBase, timeoutMs: 200 });
  const started = Date.now();
  const result = await calendar.ping(primary);
  assert.equal(result.ok, false);
  assert.match(result.detail, /no answer within 200 ms/);
  assert.ok(Date.now() - started < 3000);
});

// ---------- the fake itself: it has to refuse what Google refuses, or the tests above prove nothing ----------

test("fake google: the token endpoint refuses what Google refuses", async () => {
  const grant = "urn:ietf:params:oauth:grant-type:jwt-bearer";
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: fake.serviceAccount.clientEmail, scope: GOOGLE_SCOPES.join(" "), aud: fake.tokenUrl, iat: now, exp: now + 3600 };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const assertion = (payload: unknown, header: unknown = { alg: "RS256", typ: "JWT" }) => {
    const input = `${encode(header)}.${encode(payload)}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(key().private_key, "base64url")}`;
  };
  const post = async (form: Record<string, string>, contentType = "application/x-www-form-urlencoded") => {
    const response = await fetch(fake.tokenUrl, { method: "POST", headers: { "Content-Type": contentType }, body: new URLSearchParams(form).toString() });
    return { status: response.status, body: (await response.json()) as { error?: string; error_description?: string; access_token?: string; expires_in?: number; token_type?: string } };
  };

  const good = await post({ grant_type: grant, assertion: assertion(claims) });
  assert.equal(good.status, 200, "the helper itself builds assertions the fake accepts");
  assert.match(good.body.access_token ?? "", /^ya29\.fake-\d+$/);
  assert.equal(good.body.expires_in, 3600);
  assert.equal(good.body.token_type, "Bearer");

  const signed = assertion(claims).split(".");
  const refused: Array<[string, Record<string, string>, RegExp]> = [
    ["expired", { grant_type: grant, assertion: assertion({ ...claims, iat: now - 7200, exp: now - 3600 }) }, /expired/],
    ["lives longer than an hour", { grant_type: grant, assertion: assertion({ ...claims, exp: now + 7200 }) }, /short-lived/],
    ["another audience", { grant_type: grant, assertion: assertion({ ...claims, aud: "https://example.com/token" }) }, /aud/],
    ["another issuer", { grant_type: grant, assertion: assertion({ ...claims, iss: "someone@else.example" }) }, /iss/],
    ["a scope missing", { grant_type: grant, assertion: assertion({ ...claims, scope: GOOGLE_SCOPES[1] }) }, /scope/],
    ["times that are not whole seconds", { grant_type: grant, assertion: assertion({ ...claims, iat: now + 0.5 }) }, /whole seconds/],
    ["another algorithm", { grant_type: grant, assertion: assertion(claims, { alg: "HS256", typ: "JWT" }) }, /RS256/],
    ["claims changed after signing", { grant_type: grant, assertion: [signed[0], encode({ ...claims, sub: "x@y.z" }), signed[2]].join(".") }, /Signature/],
    ["not a JWT", { grant_type: grant, assertion: "abc" }, /segments/],
    ["no assertion", { grant_type: grant }, /segments/],
  ];
  for (const [label, form, expected] of refused) {
    const answer = await post(form);
    assert.equal(answer.status, 400, label);
    assert.equal(answer.body.error, "invalid_grant", label);
    assert.match(answer.body.error_description ?? "", expected, label);
  }

  const unsupported = await post({ grant_type: "password" });
  assert.deepEqual([unsupported.status, unsupported.body.error], [400, "unsupported_grant_type"]);
  const notAForm = await post({ grant_type: "refresh_token" }, "application/json");
  assert.deepEqual([notAForm.status, notAForm.body.error], [400, "invalid_request"]);
  const half = await post({ grant_type: "refresh_token", client_id: fake.oauth.clientId, client_secret: fake.oauth.clientSecret });
  assert.deepEqual([half.status, half.body.error], [400, "invalid_grant"]);
});

test("fake google: the calendar API refuses what Google refuses and answers the way Google does", async () => {
  const token = await oauthAuth().token();
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${fake.apiBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  const event = { id: "fakecheck01", summary: "Check", start: { dateTime: "2026-12-02T10:00:00+08:00", timeZone: "Asia/Singapore" }, end: { dateTime: "2026-12-02T11:00:00+08:00" } };
  const insert = (body: unknown, query = "?sendUpdates=none", headers?: Record<string, string>) => call("POST", `/calendars/primary/events${query}`, body, headers);
  const freeBusy = (body: Record<string, unknown>) => call("POST", "/freeBusy", { timeMin: "2026-12-02T00:00:00Z", timeMax: "2026-12-03T00:00:00Z", items: [{ id: "primary" }], ...body });

  const rejected: Array<[string, () => Promise<Response>]> = [
    ["no sendUpdates", () => insert(event, "")],
    ["sendUpdates=all", () => insert(event, "?sendUpdates=all")],
    ["not sent as JSON", () => insert(event, "?sendUpdates=none", { "Content-Type": "text/plain" })],
    ["body that is not JSON", () => insert("{not json")],
    ["upper case id", () => insert({ ...event, id: "FAKECHECK01" })],
    ["id outside a-v", () => insert({ ...event, id: "wxyzwxyz" })],
    ["id too short", () => insert({ ...event, id: "abcd" })],
    ["no summary", () => insert({ ...event, summary: undefined })],
    ["end before start", () => insert({ ...event, end: { dateTime: "2026-12-02T09:00:00+08:00" } })],
    ["no time zone", () => insert({ ...event, start: { dateTime: event.start.dateTime } })],
    ["a time without an offset", () => insert({ ...event, start: { dateTime: "2026-12-02T10:00:00", timeZone: "Asia/Singapore" } })],
    ["an unknown time zone", () => insert({ ...event, start: { ...event.start, timeZone: "Nowhere/Land" } })],
    ["a field Google does not have", () => insert({ ...event, attendeez: [] })],
    ["a number in private properties", () => insert({ ...event, extendedProperties: { private: { count: 3 } } })],
    ["freeBusy: window over 31 days", () => freeBusy({ timeMax: "2027-01-05T00:00:00Z" })],
    ["freeBusy: empty window", () => freeBusy({ timeMax: "2026-12-02T00:00:00Z" })],
    ["freeBusy: a time without an offset", () => freeBusy({ timeMin: "2026-12-02T00:00:00" })],
    ["freeBusy: no items", () => freeBusy({ items: [] })],
    ["freeBusy: an unknown time zone", () => freeBusy({ timeZone: "Nowhere/Land" })],
  ];
  for (const [label, send] of rejected) {
    const response = await send();
    assert.equal(response.status, 400, label);
    const body = (await response.json()) as { error: { code: number; message: string; errors: Array<{ reason: string }> } };
    assert.equal(body.error.code, 400, label);
    assert.ok(body.error.message.length > 0 && body.error.errors.length > 0, label);
  }
  assert.deepEqual(fake.events("primary"), [], "nothing refused was stored");

  const anonymous = await fetch(`${fake.apiBase}/freeBusy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(anonymous.status, 401);
  assert.equal(((await anonymous.json()) as { error: { code: number } }).error.code, 401);
  const notIssued = await fetch(`${fake.apiBase}/freeBusy`, { method: "POST", headers: { Authorization: "Bearer ya29.not-issued", "Content-Type": "application/json" }, body: "{}" });
  assert.equal(notIssued.status, 401);

  assert.equal((await insert(event)).status, 200);
  const duplicate = await insert(event);
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: { code: 409, message: "The requested identifier already exists.", errors: [{ message: "The requested identifier already exists.", domain: "global", reason: "duplicate" }] } });

  const found = await call("GET", "/calendars/primary/events/fakecheck01");
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json().then((body: { id: string; status: string; htmlLink: string; summary: string }) => [body.id, body.status, body.htmlLink, body.summary]), [
    "fakecheck01",
    "confirmed",
    "https://calendar.google.com/event?eid=fakecheck01",
    "Check",
  ]);
  assert.equal((await call("GET", "/calendars/primary/events/nothere0001")).status, 404);
  assert.equal((await call("GET", "/calendars/nobody%40example.com/events/fakecheck01")).status, 404);
  assert.equal((await call("GET", "/freeBusy")).status, 404);
  assert.equal((await call("POST", "/nothing")).status, 404);
  assert.equal((await insert({ ...event, id: "fakecheck02" })).status, 200);

  const transparent = await insert({ ...event, id: "fakecheck03", transparency: "transparent", start: { dateTime: "2026-12-05T10:00:00+08:00", timeZone: "Asia/Singapore" }, end: { dateTime: "2026-12-05T11:00:00+08:00" } });
  assert.equal(transparent.status, 200);
  const answer = (await (await freeBusy({ timeMin: "2026-12-01T00:00:00Z", timeMax: "2026-12-10T00:00:00Z", items: [{ id: "primary" }, { id: "nobody@example.com" }] })).json()) as {
    kind: string;
    calendars: Record<string, { busy: Array<{ start: string; end: string }>; errors?: unknown }>;
  };
  assert.equal(answer.kind, "calendar#freeBusy");
  assert.deepEqual(answer.calendars.primary.busy, [
    { start: "2026-12-02T02:00:00Z", end: "2026-12-02T03:00:00Z" },
    { start: "2026-12-02T02:00:00Z", end: "2026-12-02T03:00:00Z" },
  ], "transparent events do not make anyone busy; the others are listed as UTC strings");
  assert.deepEqual(answer.calendars["nobody@example.com"], { errors: [{ domain: "global", reason: "notFound" }], busy: [] });
});
