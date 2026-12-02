import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { BookingDetails } from "../core/types";
import { composeCustomerInvite, composeShopNotice } from "../mail/invite";
import { explainMailError } from "../mail/mailer";
import type { InviteInput } from "../mail/service";
import { calendarOf, makeApp, NOW, recipientsOf, toOf, TOMORROW, TZ, type TestApp } from "./helpers";

const details = (code: string, over: Partial<BookingDetails> = {}): BookingDetails => ({
  code,
  shopId: "morning-light",
  shopName: "晨光小舖",
  shopPhone: "+886 2 2345 6789",
  address: "台北市大安區忠孝東路四段 1 號 3 樓",
  timezone: TZ,
  serviceId: "standard",
  serviceName: "標準服務",
  durationMinutes: 60,
  price: "NT$ 800",
  date: TOMORROW,
  time: "15:00",
  lang: "zh-TW",
  ...over,
});
const ming = { name: "王小明", phone: "+886912345678", email: "ming@example.com" };
const inviteInput = (app: TestApp, code: string, over: Partial<InviteInput> = {}): InviteInput => ({ booking: details(code), shop: app.shop, service: app.shop.services[0]!, guest: ming, ...over });
const context = (app: TestApp) => ({ config: app.config, now: NOW });

test("customer invite (Chinese): subject, text, HTML and the calendar attachment", async () => {
  const app = await makeApp({ calendar: "demo" });
  try {
    const mail = composeCustomerInvite(details("BK-AAAAAA"), { email: "ming@example.com", name: "王小明" }, context(app));
    assert.equal(mail.to, "ming@example.com");
    assert.equal(mail.fromName, "晨光小舖");
    assert.equal(mail.subject, "預約成功：晨光小舖｜標準服務｜12/2（週三） 15:00");
    for (const expected of ["預約成功", "標準服務（60 分鐘）", "15:00–16:00", "BK-AAAAAA", "NT$ 800", "+886 2 2345 6789", "加入 Google 日曆"]) assert.ok(mail.text.includes(expected) && mail.html.includes(expected), expected);
    assert.ok(mail.text.includes("如需更改或取消，請致電 +886 2 2345 6789 並告知預約編號 BK-AAAAAA。"), "how to change or cancel");
    assert.equal(mail.ics?.method, "REQUEST");
    assert.ok(mail.ics!.content.includes("DTSTART:20261202T070000Z") && mail.ics!.content.includes("UID:BK-AAAAAA@"));
    assert.ok(mail.html.includes("https://calendar.google.com/calendar/render?"));
  } finally {
    await app.close();
  }
});

test("customer invite (English) and HTML escaping", async () => {
  const app = await makeApp({ calendar: "demo" });
  try {
    const mail = composeCustomerInvite(details("BK-BBBBBB", { lang: "en", shopName: "Morning <Light> & Co", serviceName: "Standard service" }), { email: "ada@example.com" }, context(app));
    assert.equal(mail.subject, "Booking confirmed: Standard service at Morning <Light> & Co · Wed 2 Dec 3:00 PM");
    assert.ok(mail.html.includes("Morning &lt;Light&gt; &amp; Co") && !mail.html.includes("<Light>"));
    assert.ok(mail.text.includes("Standard service (60 min)") && mail.text.includes("3:00 PM–4:00 PM"));
    assert.ok(composeCustomerInvite(details("BK-CCCCCC"), { email: "a@b.co" }, { config: { ...app.config, mail: { ...app.config.mail, fromName: "預約小幫手" } }, now: NOW }).fromName === "預約小幫手");
  } finally {
    await app.close();
  }
});

test("shop notice: who booked what, in the shop's language, with or without the invite", async () => {
  const app = await makeApp({ calendar: "demo" });
  try {
    const base = { shop: app.shop, service: app.shop.services[0]!, booking: details("BK-DDDDDD", { lang: "en", serviceName: "Standard service", shopName: "Morning Light" }), guest: ming };
    const live = composeShopNotice({ ...base, attachInvite: false }, { email: "owner@shop.example" }, context(app));
    assert.equal(live.subject, "新預約：標準服務｜王小明｜12/2（週三） 15:00", "in the shop's language even though the customer chatted in English");
    for (const expected of ["顧客", "王小明", "+886912345678", "ming@example.com", "BK-DDDDDD", "已寫入店家 Google 行事曆"]) assert.ok(live.text.includes(expected), expected);
    assert.equal(live.ics, undefined, "the calendar already has the event: an invite would add a duplicate");
    const offline = composeShopNotice({ ...base, attachInvite: true }, { email: "owner@shop.example", name: "老闆" }, context(app));
    assert.equal(offline.ics?.method, "REQUEST");
    assert.ok(offline.ics!.content.includes("ATTENDEE") && offline.ics!.content.includes("owner@shop.example") && offline.ics!.content.includes("SUMMARY:晨光小舖｜標準服務"));
  } finally {
    await app.close();
  }
});

test("shop notice: a calendar file for the owner's phone, under the live event's UID, with a reminder, in the shop's language", async () => {
  const app = await makeApp({ calendar: "demo" });
  try {
    const uid = "bk7q3m2c9d4e8f1a@google.com";
    const base = { shop: app.shop, service: app.shop.services[0]!, booking: details("BK-FFFFFF", { lang: "en", serviceName: "Standard service", shopName: "Morning Light" }), guest: ming, attachInvite: false };
    const plain = composeShopNotice(base, { email: "owner@shop.example" }, context(app));
    assert.equal(plain.ics, undefined, "without a UID the notice carries no file, as before");
    assert.ok(!plain.text.includes("booking.ics") && !plain.html.includes("booking.ics"), "and promises none");

    const mail = composeShopNotice({ ...base, calendarFileUid: uid }, { email: "owner@shop.example" }, context(app));
    assert.equal(mail.ics?.method, "PUBLISH", "a plain calendar file: 'add this event', not an invitation to answer");
    const ics = mail.ics!.content.replace(/\r\n /g, "");
    for (const part of [`UID:${uid}`, "METHOD:PUBLISH", "SEQUENCE:0", "DTSTART:20261202T070000Z", "DTEND:20261202T080000Z", "SUMMARY:標準服務｜王小明", "顧客：王小明", "BK-FFFFFF", "TRIGGER:-PT60M"]) assert.ok(ics.includes(part), `${part} in ${ics}`);
    assert.ok(!/ORGANIZER|ATTENDEE/.test(ics), "nobody is invited by it");
    for (const text of [mail.text, mail.html]) for (const part of ["booking.ics", "加入行事曆", "預約前 60 分鐘"]) assert.ok(text.includes(part), `${part} in the notice`);

    const none = composeShopNotice({ ...base, calendarFileUid: uid }, { email: "owner@shop.example" }, { config: { ...app.config, invites: { ...app.config.invites, reminderMinutes: 0 } }, now: NOW });
    assert.ok(!/BEGIN:VALARM/.test(none.ics!.content), "no reminder asked for: none in the file");
    assert.ok(none.text.includes("booking.ics") && !none.text.includes("分鐘的提醒"), "and none promised");

    const english = { ...app.shop, language: "en" as const };
    const en = composeShopNotice({ ...base, shop: english, calendarFileUid: uid }, { email: "owner@shop.example" }, context(app));
    assert.ok(en.text.includes("Open the attached booking.ics") && en.text.includes("a reminder 60 minutes before"), en.text);
    assert.ok(en.ics!.content.includes("SUMMARY:Standard service – 王小明"), "the entry the shop's own calendar shows");

    const invite = composeShopNotice({ ...base, attachInvite: true, calendarFileUid: uid }, { email: "owner@shop.example" }, context(app));
    assert.equal(invite.ics?.method, "REQUEST", "a calendar that is not live still gets the invite, which puts the booking on it");
    assert.ok(!invite.ics!.content.includes(uid) && !invite.text.includes("booking.ics"));
  } finally {
    await app.close();
  }
});

test("sending: the shop's notice carries a calendar file only when the mail transport can attach one", async () => {
  const app = await makeApp();
  try {
    await app.invites.sendConfirmed(inviteInput(app, "BK-GGGGGG"));
    const shop = app.sink.messages.find((m) => toOf(m) === "owner@shop.example")!;
    assert.equal(calendarOf(shop), "", "SMTP never attached one: the shop's calendar is written through Google");
    assert.ok(!shop.text?.includes("booking.ics"));
  } finally {
    await app.close();
  }
});

test("sending: the customer gets the invite, the shop gets its notice, once", async () => {
  const app = await makeApp();
  try {
    const result = await app.invites.sendConfirmed(inviteInput(app, "BK-EEEEEE"));
    assert.deepEqual(result, { state: "sent", recipients: ["m***@example.com"], file: undefined, mode: "smtp" });
    assert.equal(app.sink.messages.length, 2);
    const [customer, shop] = app.sink.messages;
    assert.equal(toOf(customer!), "ming@example.com");
    assert.ok(/METHOD:REQUEST/.test(calendarOf(customer!)));
    assert.equal(toOf(shop!), "owner@shop.example");
    assert.equal(calendarOf(shop!), "", "the shop's calendar is written through Google, so no invite");
    assert.deepEqual(app.sink.logins[0], { user: "bot@gmail.example", pass: "apppasswordok" }, "spaces in the Gmail app password are ignored");
    assert.ok(!app.logs.join("\n").includes("ming@example.com") && !app.logs.join("\n").includes("王小明"), "no personal data in the logs");

    const again = await app.invites.sendConfirmed(inviteInput(app, "BK-EEEEEE"));
    assert.equal(again.state, "sent");
    assert.equal(app.sink.messages.length, 2, "asking again sends nothing more");
  } finally {
    await app.close();
  }
});

test("sending: concurrent requests for the same booking send one e-mail", async () => {
  const app = await makeApp();
  try {
    const results = await Promise.all([1, 2, 3].map(() => app.invites.sendConfirmed(inviteInput(app, "BK-FFFFFF"))));
    assert.ok(results.every((r) => r.state === "sent"));
    assert.equal(app.sink.messages.length, 2);
  } finally {
    await app.close();
  }
});

test("sending: a refused message is reported and can be retried", async () => {
  const app = await makeApp();
  try {
    app.sink.failNext = 1;
    const failed = await app.invites.sendConfirmed(inviteInput(app, "BK-GGGGGG"));
    assert.equal(failed.state, "failed");
    assert.equal(failed.recipients[0], "m***@example.com");
    assert.equal(app.ledger.get("BK-GGGGGG", "customer")?.state, "failed");
    const retried = await app.invites.sendConfirmed(inviteInput(app, "BK-GGGGGG"));
    assert.equal(retried.state, "sent");
    assert.equal(app.sink.messages.filter((m) => toOf(m) === "ming@example.com").length, 1);
    assert.equal(app.sink.messages.filter((m) => toOf(m) === "owner@shop.example").length, 1, "the shop's notice went out once");
  } finally {
    await app.close();
  }
});

test("sending: no customer address means no invite, but the shop still hears about it", async () => {
  const app = await makeApp();
  try {
    const result = await app.invites.sendConfirmed(inviteInput(app, "BK-HHHHHH", { guest: { name: "王小明", phone: "+886912345678" } }));
    assert.equal(result.state, "skipped");
    assert.equal(result.reason, "no_email");
    assert.deepEqual(app.sink.messages.map(toOf), ["owner@shop.example"]);
  } finally {
    await app.close();
  }
});

test("sending: addresses are not repeated, and every recipient gets a separate e-mail", async () => {
  const app = await makeApp({ env: { CALENDAR_COPY_TO: "owner@shop.example, Boss@Shop.example" } });
  try {
    await app.invites.sendConfirmed(inviteInput(app, "BK-JJJJJJ"));
    assert.deepEqual(app.sink.messages.map(toOf).sort(), ["Boss@shop.example", "ming@example.com", "owner@shop.example"], "the mail library lower-cases the domain");
    for (const message of app.sink.messages) assert.equal(recipientsOf(message).length, 1);
  } finally {
    await app.close();
  }
});

test("demo mail: without a Gmail login the messages are saved as .eml files", async () => {
  const app = await makeApp({ smtp: false, calendar: "demo" });
  try {
    const result = await app.invites.sendConfirmed(inviteInput(app, "BK-KKKKKK"));
    assert.equal(result.state, "sent");
    assert.equal(result.mode, "file");
    assert.ok(result.file?.endsWith(".eml"));
    const files = readdirSync(app.outboxDir).filter((f) => f.endsWith(".eml"));
    assert.equal(files.length, 2);
    const customer = readFileSync(join(app.outboxDir, files.find((f) => readFileSync(join(app.outboxDir, f), "utf8").includes("To: ming@example.com"))!), "utf8");
    assert.ok(/text\/calendar/.test(customer) && /METHOD:REQUEST/.test(customer));
    const shop = readFileSync(join(app.outboxDir, files.find((f) => readFileSync(join(app.outboxDir, f), "utf8").includes("To: owner@shop.example"))!), "utf8");
    assert.ok(/METHOD:REQUEST/.test(shop), "with the demo calendar the shop's notice carries the invite, so the booking can reach the shop's calendar by e-mail");
  } finally {
    await app.close();
  }
});

test("Gmail's cryptic refusals are explained", () => {
  assert.match(explainMailError(new Error("Invalid login: 535-5.7.8 Username and Password not accepted")), /app password/);
  assert.match(explainMailError(new Error("connect ECONNREFUSED 127.0.0.1:465")), /Cannot reach the mail server/);
  assert.equal(explainMailError(new Error("x".repeat(300))).length, 201);
});
