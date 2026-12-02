import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, test } from "node:test";
import type { ConfirmResult, SessionStart, ShopView, TurnResult } from "../chat/views";
import { parseShops, SAMPLE_SHOPS } from "../core/shops";
import { makeApp, makeShops, postJson, type TestApp } from "./helpers";

let app: TestApp;
before(async () => {
  app = await makeApp({ smtp: false });
});
after(async () => app.close());

const get = (base: string, path: string, init: RequestInit = {}): Promise<Response> => fetch(`${base}${path}`, { redirect: "manual", ...init });
const ming = { name: "王小明", phone: "0912 345 678", email: "ming@example.com" };

async function startChat(a: TestApp, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const started = await postJson<SessionStart>(a.base, "/api/sessions", { shop: "morning-light", lang: "zh-TW", timeZone: "Asia/Taipei", ...body }, headers);
  assert.equal(started.status, 200);
  return started.data.sessionId;
}

test("the shop's link opens a page with the shop's name and a LINE-friendly preview", async () => {
  const response = await get(app.base, "/s/morning-light");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const html = await response.text();
  assert.ok(html.includes('<html lang="zh-TW">'));
  assert.ok(html.includes("<title>晨光小舖｜AI 預約助理</title>"));
  assert.ok(html.includes('<strong id="drawer-shop">晨光小舖</strong>'));
  assert.ok(html.includes('<h1 id="product">AI 預約助理</h1>') && html.includes('<span id="logo" class="avatar small" aria-hidden="true">🛍️</span>'), "the header shows the product name and the shop's avatar before any script runs");
  assert.ok(html.includes('<meta property="og:title" content="晨光小舖｜AI 預約助理" />'));
  assert.ok(html.includes(`<meta property="og:url" content="${app.config.publicOrigin}/s/morning-light" />`));
  assert.ok(html.includes('<meta property="og:description" content="用 AI 聊天選擇服務與時間'));
  assert.ok(!html.includes("{{") && !html.includes("og:image"), "no template leftovers; no picture when the shop has none");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.ok(response.headers.get("content-security-policy")?.includes("script-src 'self'"));

  const english = await (await get(app.base, "/s/morning-light?lang=en&openExternalBrowser=1")).text();
  assert.ok(english.includes('<html lang="en">') && english.includes("<title>Morning Light Shop｜AI booking assistant</title>"));
  const head = await get(app.base, "/s/morning-light", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.ok(Number(head.headers.get("content-length")) > 500);
});

test("the page carries its shop, so the first screen is complete before the chat asks the server for anything", async () => {
  const unescape = (value: string): string => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const shopOf = (html: string): ShopView => {
    const raw = /<body data-shop="([^"]*)"/.exec(html)?.[1];
    assert.ok(raw, "the shop is in the page");
    return JSON.parse(unescape(raw)) as ShopView;
  };
  const view = shopOf(await (await get(app.base, "/s/morning-light")).text());
  assert.equal(view.id, "morning-light");
  assert.deepEqual(view.starters["zh-TW"].map((card) => card.title), ["查詢空檔", "最快時段", "週末下午", "服務與價格"]);
  assert.equal(view.services.length, 4);
  // a name with quotes and tags cannot break out of the attribute
  const shopApp = await makeApp({ shops: makeShops((s) => (s.name = 'A & <b>"B"</b>')), smtp: false, calendar: "demo" });
  try {
    const html = await (await get(shopApp.base, "/s/morning-light")).text();
    assert.equal(shopOf(html).name, 'A & <b>"B"</b>');
    assert.ok(!html.includes("<b>"));
  } finally {
    await shopApp.close();
  }
  // behind an access code the page is as private as the API
  const locked = await makeApp({ smtp: false, calendar: "demo", env: { ACCESS_CODE: "open-sesame" } });
  try {
    const html = await (await get(locked.base, "/s/morning-light")).text();
    assert.ok(html.includes('<body data-shop="">') && !html.includes("2345 6789") && !html.includes("忠孝東路"), "no phone number or address in a locked page");
  } finally {
    await locked.close();
  }
});

test("the shop's name and picture are escaped into the page", async () => {
  const shops = makeShops((s) => {
    s.name = 'A & <b>"B"</b>';
    s.logoUrl = "https://cdn.example.com/logo.png?x=1&y=2";
  });
  const shopApp = await makeApp({ shops, smtp: false, calendar: "demo" });
  try {
    const html = await (await get(shopApp.base, "/s/morning-light")).text();
    assert.ok(html.includes("A &amp; &lt;b&gt;&quot;B&quot;&lt;/b&gt;") && !html.includes("<b>"));
    assert.ok(html.includes('<meta property="og:image" content="https://cdn.example.com/logo.png?x=1&amp;y=2" />'));
  } finally {
    await shopApp.close();
  }
});

test("the root address leads to the only shop, or lists several", async () => {
  const root = await get(app.base, "/?lang=en");
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/s/morning-light?lang=en");
  const raw = structuredClone(SAMPLE_SHOPS) as unknown as { shops: Array<Record<string, unknown>> };
  raw.shops.push({ ...raw.shops[0]!, id: "second-shop", name: "第二家店" });
  const many = await makeApp({ shops: parseShops(raw), smtp: false, calendar: "demo" });
  try {
    const list = await get(many.base, "/");
    assert.equal(list.status, 200);
    const html = await list.text();
    assert.ok(html.includes('href="/s/morning-light"') && html.includes('href="/s/second-shop"') && html.includes("第二家店"));
  } finally {
    await many.close();
  }
});

test("unknown shops, the raw template and path tricks are all refused", async () => {
  assert.equal((await get(app.base, "/s/no-such-shop")).status, 404);
  assert.equal((await get(app.base, "/s/Bad_Slug")).status, 404);
  assert.equal((await get(app.base, "/index.html")).status, 404, "the template is never served as it is");
  assert.equal((await get(app.base, "/..%2fpackage.json")).status, 404);
  assert.equal((await get(app.base, "/%2e%2e/%2e%2e/etc/passwd")).status, 404);
  assert.equal((await get(app.base, "/chat.js.map")).status, 404);
  const js = await get(app.base, "/chat.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") ?? "", /javascript/);
  assert.equal((await get(app.base, "/chat.css")).status, 200);
  assert.equal((await get(app.base, "/icon.svg")).status, 200);
  assert.equal((await get(app.base, "/manifest.webmanifest")).status, 200);
  assert.equal((await get(app.base, "/healthz")).status, 200);
  assert.equal((await fetch(`${app.base}/s/morning-light`, { method: "POST" })).status, 405);
});

test("only known host names are answered (DNS rebinding)", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(`${app.base}/s/morning-light`, { headers: { host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 421);
});

test("a whole booking over HTTP: session, chat, confirm, then the signed calendar file", async () => {
  const sessionId = await startChat(app);
  const bad = await postJson<SessionStart>(app.base, "/api/sessions", { shop: "nope" });
  assert.equal(bad.status, 404);
  const chat = await postJson<TurnResult>(app.base, "/api/chat", { sessionId, message: "明天下午五點標準服務", lang: "zh-TW" });
  assert.equal(chat.status, 200);
  assert.ok(chat.data.proposal);
  const wrong = await postJson<ConfirmResult>(app.base, `/api/proposals/${chat.data.proposal.id}/confirm`, { sessionId, name: "x", phone: "1", email: "" });
  assert.equal(wrong.status, 422);
  assert.ok(!wrong.data.ok && wrong.data.field === "name");
  const done = await postJson<ConfirmResult>(app.base, `/api/proposals/${chat.data.proposal.id}/confirm`, { sessionId, ...ming, lang: "zh-TW" });
  assert.equal(done.status, 200);
  assert.ok(done.data.ok);
  const ics = await get(app.base, done.data.booking.icsUrl);
  assert.equal(ics.status, 200);
  assert.match(ics.headers.get("content-type") ?? "", /^text\/calendar/);
  assert.match(ics.headers.get("content-disposition") ?? "", /booking-BK-[A-Z0-9]+\.ics/);
  const body = (await ics.text()).replace(/\r\n /g, "");
  assert.ok(body.includes("METHOD:PUBLISH") && body.includes(`UID:${done.data.booking.code}@`) && body.includes("DTSTART:20261202T090000Z"), body);
  assert.ok(!body.includes("王小明") && !body.includes("0912"), "the download carries no personal data");
  assert.equal((await get(app.base, done.data.booking.icsUrl.replace(/s=./, "s=X"))).status, 404);
  assert.equal((await get(app.base, "/api/calendar.ics?d=abc&s=def")).status, 404);
  const gone = await postJson(app.base, "/api/chat", { sessionId: "ses_unknown", message: "hi" });
  assert.equal(gone.status, 404);
});

test("requests are checked: JSON only, small, and the right method", async () => {
  const wrongType = await fetch(`${app.base}/api/sessions`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(wrongType.status, 415);
  const notJson = await fetch(`${app.base}/api/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
  assert.equal(notJson.status, 400);
  const huge = await fetch(`${app.base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "x".repeat(40_000) }) });
  assert.equal(huge.status, 413);
  assert.equal((await postJson(app.base, "/api/chat", { sessionId: "x", message: "  " })).status, 400);
  assert.equal((await get(app.base, "/api/sessions")).status, 405);
  assert.equal((await postJson(app.base, "/api/nothing", {})).status, 404);
});

test("the status endpoint reports the set-up without secrets", async () => {
  const status = (await (await get(app.base, "/api/status")).json()) as Record<string, any>;
  assert.deepEqual(status.ai, { mode: "guided" });
  assert.equal(status.calendar.mode, "google");
  assert.deepEqual(status.calendar.shops.map((s: { shop: string; ok: boolean }) => [s.shop, s.ok]), [["morning-light", true]]);
  assert.deepEqual(status.mail, { mode: "file" });
  assert.equal(status.accessCodeRequired, false);
  assert.ok(!JSON.stringify(status).includes("private_key") && !JSON.stringify(status).includes("pass"));
});

test("an access code can make a link private while it is still being tested", async () => {
  const locked = await makeApp({ smtp: false, calendar: "demo", env: { ACCESS_CODE: "open-sesame-123" } });
  try {
    assert.equal((await postJson(locked.base, "/api/sessions", { shop: "morning-light" })).status, 401);
    assert.equal((await postJson(locked.base, "/api/sessions", { shop: "morning-light" }, { authorization: "Bearer wrong-code-value" })).status, 401);
    assert.equal((await postJson(locked.base, "/api/sessions", { shop: "morning-light" }, { authorization: "Bearer open-sesame-123" })).status, 200);
    assert.equal((await get(locked.base, "/s/morning-light")).status, 200, "the page itself opens: it asks for the code");
    assert.equal(((await (await get(locked.base, "/api/status")).json()) as { accessCodeRequired: boolean }).accessCodeRequired, true);
    let last = 0;
    for (let i = 0; i < 12; i += 1) last = (await postJson(locked.base, "/api/sessions", { shop: "morning-light" }, { authorization: `Bearer guess-${i}-xxxxxx` })).status;
    assert.equal(last, 429, "guessing the code is slowed down");
  } finally {
    await locked.close();
  }
});

test("abuse limits: sessions per hour, messages per minute, bookings per day", async () => {
  const limited = await makeApp({ smtp: false, calendar: "demo", env: { RATE_LIMIT_SESSIONS_PER_HOUR: "2", RATE_LIMIT_CHAT_PER_MINUTE: "50", RATE_LIMIT_BOOKINGS_PER_DAY: "1", RATE_LIMIT_BOOKINGS_PER_EMAIL_PER_DAY: "10" } });
  try {
    const first = await startChat(limited);
    await startChat(limited);
    const third = await postJson(limited.base, "/api/sessions", { shop: "morning-light" });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);

    const book = async (message: string) => {
      const chat = await postJson<TurnResult>(limited.base, "/api/chat", { sessionId: first, message });
      return postJson<ConfirmResult>(limited.base, `/api/proposals/${chat.data.proposal!.id}/confirm`, { sessionId: first, ...ming });
    };
    const bad = await postJson<TurnResult>(limited.base, "/api/chat", { sessionId: first, message: "明天上午十點標準服務" });
    assert.equal((await postJson(limited.base, `/api/proposals/${bad.data.proposal!.id}/confirm`, { sessionId: first, name: "x" })).status, 422, "a mistyped form does not use up the day's allowance");
    assert.equal((await postJson(limited.base, `/api/proposals/${bad.data.proposal!.id}/confirm`, { sessionId: first, ...ming })).status, 200);
    const second = await book("明天上午十一點標準服務");
    assert.equal(second.status, 429);
    assert.equal(limited.calendar.kind, "demo");
  } finally {
    await limited.close();
  }
});
