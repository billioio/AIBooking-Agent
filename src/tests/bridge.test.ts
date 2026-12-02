// The booking flow through the owner's Apps Script bridge, end to end inside the app: the chat and the booking service talk to the
// real google-apps-script/Code.gs (run by the fake web app), so the invitation really is the calendar's own and the owner's notice
// really goes through the script. The bridge's protocol and the script's own rules are tested in appsscript.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionStart, TurnResult } from "../chat/views";
import { maskEmail } from "../core/util";
import { calendarFileNote, ownerInviteNotes } from "../mail/service";
import { at, CALENDAR_ID, makeApp, makeShops, olderScript, TOMORROW, type AppOptions, type TestApp } from "./helpers";
import { FAKE_OWNER, type FakeEvent, type FakeMail } from "./fakeAppsScript";

const withoutNotifyAddress = (shop: Record<string, unknown>): void => {
  delete shop.notifyEmail;
};

/** The people Google invited to the event: everybody but its organiser. */
const guestsOf = (event: FakeEvent): string[] => event.attendees.filter((a) => !a.self && !a.organizer).map((a) => a.email);

async function withBridge(fn: (app: TestApp) => Promise<void>, options: AppOptions = {}): Promise<void> {
  const app = await makeApp({ calendar: "script", smtp: false, shops: makeShops(withoutNotifyAddress), ...options });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

async function open(app: TestApp): Promise<SessionStart> {
  const session = await app.chat.createSession(app.shop.id, { lang: "zh-TW", timeZone: "Asia/Taipei" });
  assert.ok("sessionId" in session);
  return session;
}

async function talk(app: TestApp, id: string, text: string): Promise<TurnResult> {
  const reply = await app.chat.message(id, text);
  assert.ok(!("error" in reply));
  return reply;
}

const ming = { name: "王小明", phone: "0912 345 678", email: "ming@example.com" };

/** A confirmation card for tomorrow at 17:00, ready to confirm. */
async function card(app: TestApp): Promise<{ sessionId: string; proposalId: string }> {
  const { sessionId } = await open(app);
  const reply = await talk(app, sessionId, "明天下午五點標準服務");
  assert.ok(reply.proposal, reply.text);
  return { sessionId, proposalId: reply.proposal.id };
}

test("the app starts in bridge mode: the calendar is the owner's, the notice goes through the script, and the bridge answers the ping", () =>
  withBridge(async (app) => {
    assert.deepEqual([app.config.calendar.mode, app.config.mail.transport, app.calendar.kind, app.calendar.invitesGuests, app.mailer.mode], ["script", "script", "script", true, "script"]);
    const ping = await app.booking.ping(app.shop);
    assert.ok(ping.ok && ping.detail.includes("Apps Script bridge") && ping.detail.includes(FAKE_OWNER), ping.detail);
    assert.equal((await open(app)).demo, false, "the page is not in demo mode");
  }));

test("availability comes from the owner's calendar: what the owner has in it blocks the time", () =>
  withBridge(async (app) => {
    app.bridge!.addBusy(CALENDAR_ID, at(TOMORROW, "14:00"), at(TOMORROW, "17:00"), "加長服務 林小姐");
    const { sessionId } = await open(app);
    const taken = await talk(app, sessionId, "明天下午三點標準服務");
    assert.equal(taken.proposal, undefined);
    assert.ok(taken.text.includes("15:00 目前無法預約") && taken.suggestions.includes("17:00") && !taken.suggestions.includes("15:00"), JSON.stringify(taken));
    const free = await talk(app, sessionId, "17:00");
    assert.equal(free.proposal?.time, "17:00");
  }));

test("a booking lands in the owner's calendar, Google invites the customer itself, and the owner gets the notice: no e-mail of ours goes to the customer", () =>
  withBridge(async (app) => {
    const { sessionId, proposalId } = await card(app);
    const done = await app.chat.confirm(sessionId, proposalId, ming);
    assert.ok(done.ok, JSON.stringify(done));

    const [event, ...others] = app.bridge!.created(CALENDAR_ID);
    assert.equal(others.length, 0);
    assert.equal(event!.summary, "標準服務｜王小明");
    for (const part of ["服務：標準服務（60 分鐘）", "顧客：王小明", "電話：+886912345678", "Email: ming@example.com", `預約編號：${done.booking.code}`]) assert.ok(event!.description.includes(part), `${part} in ${event!.description}`);
    assert.equal(event!.start, at(TOMORROW, "17:00"));
    assert.equal(event!.end, at(TOMORROW, "18:00"));
    assert.deepEqual(event!.attendees.filter((a) => !a.self && !a.organizer).map((a) => a.email), ["ming@example.com"]);
    assert.equal(event!.sendUpdates, "all", "Google Calendar e-mails the invitation");
    assert.equal(event!.extendedProperties?.private?.bookingCode, done.booking.code);

    assert.deepEqual([done.invite.state, done.invite.mode, done.invite.recipients], ["sent", "calendar", ["m***@example.com"]]);
    assert.ok(done.text.includes("Google 日曆已將邀請寄到 m***@example.com"), done.text);

    assert.equal(app.bridge!.mails.length, 1, "exactly one e-mail leaves the script: the owner's notice");
    const [notice] = app.bridge!.mails;
    assert.deepEqual(notice!.to, [FAKE_OWNER]);
    assert.equal(notice!.replyTo, "ming@example.com", "replying to the notice writes to the customer");
    assert.ok(notice!.subject.startsWith("新預約：標準服務｜王小明｜"), notice!.subject);
    assert.ok(notice!.body.includes("0912") === false && notice!.body.includes("+886912345678") && notice!.body.includes(done.booking.code), notice!.body);
    assert.equal(app.sink.messages.length, 0, "no SMTP at all");
  }));

test("a booking without an e-mail address is made without an invitation, and the owner is still told", () =>
  withBridge(async (app) => {
    const { sessionId, proposalId } = await card(app);
    const done = await app.chat.confirm(sessionId, proposalId, { name: "陳大文", phone: "0922 333 444" });
    assert.ok(done.ok);
    const [event] = app.bridge!.created(CALENDAR_ID);
    assert.deepEqual(event!.attendees.filter((a) => !a.self && !a.organizer), []);
    assert.equal(event!.sendUpdates, "none");
    assert.deepEqual([done.invite.state, done.invite.reason], ["skipped", "no_email"]);
    assert.equal(app.bridge!.mails.length, 1);
    assert.equal(app.bridge!.mails[0]!.replyTo, undefined);
  }));

// ---------- the owner's notice carries the booking as booking.ics ----------

/** The calendar file the notice carries, with folded lines joined again (a content line of more than 75 octets continues on the next one). */
function fileOf(mail: FakeMail): string {
  assert.deepEqual(mail.attachments?.map((a) => [a.name, a.contentType]), [["booking.ics", "text/calendar"]]);
  return mail.attachments![0]!.content.replace(/\r\n /g, "");
}
const utc = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

/** A booking for tomorrow at 17:00 through the bridge; the owner's notice is the one e-mail the script sent. */
async function book(app: TestApp, guest: { name: string; phone: string; email?: string }) {
  const { sessionId, proposalId } = await card(app);
  const done = await app.chat.confirm(sessionId, proposalId, guest);
  assert.ok(done.ok, JSON.stringify(done));
  const [event, ...others] = app.bridge!.created(CALENDAR_ID);
  assert.equal(others.length, 0);
  assert.equal(app.bridge!.mails.length, 1, "one e-mail: the notice and the file are the same message");
  return { done, event: event!, notice: app.bridge!.mails[0]! };
}

test("every booking's notice carries the booking as booking.ics: to add to a phone calendar, under the event's own UID, with a reminder", () =>
  withBridge(async (app) => {
    const { done, event, notice } = await book(app, ming);
    const ics = fileOf(notice);
    for (const part of [
      "METHOD:PUBLISH",
      `UID:${event.id}@google.com`,
      "SEQUENCE:0",
      `DTSTART:${utc(at(TOMORROW, "17:00"))}`,
      `DTEND:${utc(at(TOMORROW, "18:00"))}`,
      "SUMMARY:標準服務｜王小明",
      "顧客：王小明",
      "Email: ming@example.com",
      `預約編號：${done.booking.code}`,
      "TRIGGER:-PT60M",
    ]) assert.ok(ics.includes(part), `${part} in ${ics}`);
    assert.ok(!/ORGANIZER|ATTENDEE/.test(ics), "a plain calendar file: it invites nobody");
    for (const text of [notice.body, notice.htmlBody ?? ""]) for (const part of ["booking.ics", "加入行事曆", "預約前 60 分鐘"]) assert.ok(text.includes(part), `${part} in the notice`);
    assert.equal(notice.replyTo, "ming@example.com", "replying to the notice still writes to the customer");
    // The UID is the one Google itself gave the event, so a calendar that has the event does not get a second one.
    assert.equal(app.bridge!.script.run(`Calendar.Events.get(${JSON.stringify(CALENDAR_ID)}, ${JSON.stringify(event.id)}).iCalUID`), `${event.id}@google.com`);
    // Nothing of it reaches the customer or the log.
    assert.ok(!JSON.stringify(done).includes("booking.ics") && !done.text.includes("booking.ics"));
    const logs = app.logs.join("\n");
    assert.ok(!logs.includes("BEGIN:VCALENDAR") && !logs.includes("王小明") && !logs.includes("ming@example.com"), "no personal data in the logs");
  }));

test("a booking without an e-mail address gets the same file, without a customer address in it", () =>
  withBridge(async (app) => {
    const { event, notice } = await book(app, { name: "陳大文", phone: "0922 333 444" });
    const ics = fileOf(notice);
    assert.ok(ics.includes(`UID:${event.id}@google.com`) && ics.includes("SUMMARY:標準服務｜陳大文") && ics.includes("電話：+886922333444"), ics);
    assert.ok(!ics.includes("Email:") && !/@(?!google\.com)/.test(ics), "there is no customer address to show (the UID's @google.com is the only @)");
    assert.equal(notice.replyTo, undefined);
  }));

test("the reminder in the file follows REMINDER_MINUTES, and the note follows the shop's language", () =>
  withBridge(
    async (app) => {
      const { event, notice } = await book(app, ming);
      const ics = fileOf(notice);
      assert.ok(ics.includes("TRIGGER:-PT15M") && ics.includes("SUMMARY:Standard service – 王小明") && ics.includes(`UID:${event.id}@google.com`), ics);
      for (const text of [notice.body, notice.htmlBody ?? ""]) assert.ok(/Open the attached booking\.ics/.test(text) && text.includes("a reminder 15 minutes before"), text);
    },
    { env: { REMINDER_MINUTES: "15" }, shops: makeShops((shop) => ((shop.language = "en"), withoutNotifyAddress(shop))) },
  ));

test("no reminder asked for: the file has none, and the notice does not promise one", () =>
  withBridge(
    async (app) => {
      const { notice } = await book(app, ming);
      assert.ok(!fileOf(notice).includes("VALARM"));
      for (const text of [notice.body, notice.htmlBody ?? ""]) assert.ok(text.includes("booking.ics") && !text.includes("分鐘的提醒"), text);
    },
    { env: { REMINDER_MINUTES: "0" } },
  ));

test("a script that has not been updated sends the notice without the file, and the notice does not promise one", () =>
  withBridge(
    async (app) => {
      assert.equal(app.mailer.carriesCalendarFile?.(), false, "nothing is known before the script has answered");
      const { notice } = await book(app, ming);
      assert.equal(app.mailer.carriesCalendarFile?.(), false, "and the script's answers do not list the ability");
      assert.equal(notice.attachments, undefined);
      for (const text of [notice.body, notice.htmlBody ?? ""]) assert.ok(!text.includes("booking.ics"), "no mention of a file that is not there");
      assert.ok(notice.subject.startsWith("新預約：標準服務｜王小明｜"), "the notice itself is as it always was");
    },
    { bridgeSource: olderScript() },
  ));

// The owner's phone calendar: OWNER_CALENDAR_EMAIL is the Google account whose calendar app is on the owner's phone.
const PHONE = "phone@gmail.example";

test("a booking without an e-mail address invites the owner's own calendar account instead, and the customer is told nothing about it", () =>
  withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      const done = await app.chat.confirm(sessionId, proposalId, { name: "陳大文", phone: "0922 333 444" });
      assert.ok(done.ok, JSON.stringify(done));
      const [event] = app.bridge!.created(CALENDAR_ID);
      assert.deepEqual(guestsOf(event!), [PHONE]);
      assert.equal(event!.sendUpdates, "all", "Google Calendar e-mails the invitation");
      assert.deepEqual([done.invite.state, done.invite.reason, done.invite.recipients], ["skipped", "no_email", []], "the customer's side is as without the setting");
      assert.ok(!JSON.stringify(done).includes(PHONE), "the owner's address is not shown to the customer");
      assert.equal(app.bridge!.mails.length, 1, "the owner's notice is sent as always");
    },
    { env: { OWNER_CALENDAR_EMAIL: PHONE } },
  ));

test("the owner's invitation is not the customer's: with only the owner as guest, the customer does not count as invited", () =>
  withBridge(async (app) => {
    const service = app.shop.services.find((s) => s.id === "standard")!;
    const made = await app.booking.book({ shop: app.shop, service, date: TOMORROW, time: "17:00", guest: { name: "陳大文", phone: "+886922333444" }, proposalId: "prp_owner_only", lang: "zh-TW", ownerGuests: [{ email: PHONE }] });
    assert.ok(made.ok, JSON.stringify(made));
    assert.equal(made.invited, false);
    assert.deepEqual(guestsOf(app.bridge!.created(CALENDAR_ID)[0]!), [PHONE]);
  }));

test("a customer who gives an e-mail address is invited too, next to the owner's account, and never sees the owner's address", () =>
  withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      const done = await app.chat.confirm(sessionId, proposalId, ming);
      assert.ok(done.ok, JSON.stringify(done));
      const [event] = app.bridge!.created(CALENDAR_ID);
      assert.deepEqual(guestsOf(event!), ["ming@example.com", PHONE]);
      assert.equal(event!.guestsCanSeeOtherGuests, false, "the guests cannot see each other");
      assert.deepEqual([done.invite.state, done.invite.mode, done.invite.recipients], ["sent", "calendar", ["m***@example.com"]]);
      assert.ok(!JSON.stringify(done).includes(PHONE), "the owner's address is not shown to the customer");
    },
    { env: { OWNER_CALENDAR_EMAIL: PHONE } },
  ));

test("an address the customer types that is also the owner's is invited once, in whatever case it is written", () =>
  withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      const done = await app.chat.confirm(sessionId, proposalId, { ...ming, email: "Phone@Gmail.example" });
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual(guestsOf(app.bridge!.created(CALENDAR_ID)[0]!), ["Phone@Gmail.example"]);
      assert.deepEqual([done.invite.state, done.invite.mode], ["sent", "calendar"], "and it is the customer's invitation");
    },
    { env: { OWNER_CALENDAR_EMAIL: PHONE } },
  ));

test("the customer and two of the owner's accounts are the three guests the script allows", () =>
  withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      const done = await app.chat.confirm(sessionId, proposalId, ming);
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual(guestsOf(app.bridge!.created(CALENDAR_ID)[0]!), ["ming@example.com", PHONE, "tablet@gmail.example"]);
    },
    { env: { OWNER_CALENDAR_EMAIL: `${PHONE}, tablet@gmail.example` } },
  ));

test("what the owner is told about OWNER_CALENDAR_EMAIL: who is invited, and a warning when the address does nothing", () => {
  const main = { id: "shop-a", calendarId: "primary" };
  const other = { id: "shop-b", calendarId: "shop@group.calendar.google.com" };
  assert.deepEqual(ownerInviteNotes([main], [], FAKE_OWNER), [], "nothing set: nothing to say");
  const active = ownerInviteNotes([main], [PHONE], FAKE_OWNER);
  assert.deepEqual(active.map((note) => note.warn), [false]);
  for (const part of [`shop-a: every booking also invites ${PHONE} (OWNER_CALENDAR_EMAIL)`, "whether or not the customer gives an e-mail address", "From everyone", "tap Yes"]) assert.ok(active[0]!.text.includes(part), `${part} in ${active[0]!.text}`);
  const same = ownerInviteNotes([main], [FAKE_OWNER.toUpperCase()], FAKE_OWNER);
  assert.deepEqual(same.map((note) => note.warn), [true], "the account that runs the script is never invited to its own calendar");
  assert.ok(same[0]!.text.includes("the account that runs the script") && same[0]!.text.includes(FAKE_OWNER.toUpperCase()), same[0]!.text);
  assert.deepEqual(ownerInviteNotes([other], [FAKE_OWNER], FAKE_OWNER).map((note) => note.warn), [false], "but an event on another calendar is not its own");
  const masked = ownerInviteNotes([main], [PHONE, FAKE_OWNER], FAKE_OWNER, maskEmail);
  assert.deepEqual(masked.map((note) => [note.warn, note.text.includes("p***@gmail.example"), note.text.includes(PHONE)]), [[false, true, false], [true, false, false]], "the log shows masked addresses");
});

test("what the owner is told about booking.ics: that it is on, or that the script has to be updated first", () => {
  const on = calendarFileNote(true, 60);
  assert.deepEqual([on.warn, on.text.includes("booking.ics"), on.text.includes("a reminder 60 minutes before")], [false, true, true], on.text);
  assert.ok(!calendarFileNote(true, 0).text.includes("reminder"), "no reminder asked for: none is mentioned");
  const off = calendarFileNote(false, 60);
  assert.ok(off.warn && off.text.includes("older than this app") && off.text.includes("keep your SECRET") && off.text.includes("New version"), off.text);
});

test("the account that runs the script is not invited to an event on its own main calendar (Google would not), but is to one on another calendar", async () => {
  const noEmail = { name: "陳大文", phone: "0922 333 444" };
  const onMainCalendar = (shop: Record<string, unknown>): void => {
    withoutNotifyAddress(shop);
    shop.calendarId = "primary";
  };
  await withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      assert.ok((await app.chat.confirm(sessionId, proposalId, noEmail)).ok);
      const [event] = app.bridge!.created("primary");
      assert.deepEqual(guestsOf(event!), [], "its organiser is the owner's account itself");
      assert.equal(event!.sendUpdates, "none");
    },
    { env: { OWNER_CALENDAR_EMAIL: FAKE_OWNER }, shops: makeShops(onMainCalendar) },
  );
  await withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      assert.ok((await app.chat.confirm(sessionId, proposalId, noEmail)).ok);
      assert.deepEqual(guestsOf(app.bridge!.created(CALENDAR_ID)[0]!), [FAKE_OWNER], "the organiser of an event on another calendar is that calendar");
    },
    { env: { OWNER_CALENDAR_EMAIL: FAKE_OWNER } },
  );
});

test("the time that was just booked is gone for the next customer", () =>
  withBridge(async (app) => {
    const first = await card(app);
    assert.ok((await app.chat.confirm(first.sessionId, first.proposalId, ming)).ok);
    const { sessionId } = await open(app);
    const next = await talk(app, sessionId, "明天下午五點標準服務");
    assert.equal(next.proposal, undefined);
    assert.ok(next.text.includes("17:00 目前無法預約"), next.text);
  }));

test("two customers confirm the same time at once: one gets it, the other is told it just went", () =>
  withBridge(async (app) => {
    const [a, b] = [await card(app), await card(app)];
    const [one, two] = await Promise.all([app.chat.confirm(a.sessionId, a.proposalId, ming), app.chat.confirm(b.sessionId, b.proposalId, { name: "陳大文", phone: "0922 333 444", email: "dawen@example.com" })]);
    assert.deepEqual([one.ok, two.ok].sort(), [false, true]);
    assert.equal(app.bridge!.created(CALENDAR_ID).length, 1, "no double booking");
    assert.equal(app.bridge!.mails.length, 1, "and one notice");
  }));

test("an answer lost on its way back: the same card can be confirmed again, and the customer is invited exactly once", () =>
  withBridge(async (app) => {
    const { sessionId, proposalId } = await card(app);
    app.bridge!.fail({ kind: "drop", action: "createEvent", runScript: true }); // the script made the event, the connection died before the answer
    const lost = await app.chat.confirm(sessionId, proposalId, ming);
    assert.ok(!lost.ok && lost.next === "retry", JSON.stringify(lost));
    assert.equal(app.bridge!.created(CALENDAR_ID).length, 1, "the event exists although the app did not hear back");
    const again = await app.chat.confirm(sessionId, proposalId, ming);
    assert.ok(again.ok, JSON.stringify(again));
    assert.equal(app.bridge!.created(CALENDAR_ID).length, 1, "confirming again did not book twice");
    assert.equal(app.bridge!.created(CALENDAR_ID)[0]!.attendees.filter((a) => !a.self && !a.organizer).length, 1);
    assert.deepEqual([again.invite.state, again.invite.mode], ["sent", "calendar"]);
    assert.equal(app.bridge!.mails.length, 1, "one notice for one booking");
  }));

test("the bridge is down: the chat says it cannot read the calendar, and recovers by itself", () =>
  withBridge(async (app) => {
    app.bridge!.fail({ kind: "http", status: 500, times: 20 });
    const { sessionId } = await open(app);
    const down = await talk(app, sessionId, "明天下午五點標準服務");
    assert.ok(down.text.includes("目前無法讀取店家的行事曆"), down.text);
    assert.equal(down.proposal, undefined);
    app.bridge!.reset();
    const up = await talk(app, sessionId, "明天下午五點標準服務");
    assert.equal(up.proposal?.time, "17:00");
  }));

test("a notice address the script does not allow does not spoil the booking", () =>
  withBridge(
    async (app) => {
      const { sessionId, proposalId } = await card(app);
      const done = await app.chat.confirm(sessionId, proposalId, ming);
      assert.ok(done.ok, "the customer is booked and invited whatever happens to the notice");
      assert.equal(done.invite.state, "sent");
      assert.equal(app.bridge!.created(CALENDAR_ID).length, 1);
      assert.equal(app.bridge!.mails.length, 0, "the script refused to mail an address that is neither the owner nor on its list");
      assert.ok(app.logs.some((line) => line.includes("booking e-mail failed") && line.includes('"kind":"shop"')), "the owner can see that in the log");
    },
    { shops: makeShops((s) => (s.notifyEmail = "stranger@elsewhere.example")) },
  ));

test("a notice address on the owner's own list is allowed", () =>
  withBridge(
    async (app) => {
      app.bridge!.configure({ extraRecipients: ["partner@shop.example"] });
      const { sessionId, proposalId } = await card(app);
      assert.ok((await app.chat.confirm(sessionId, proposalId, ming)).ok);
      assert.deepEqual(app.bridge!.mails.map((m) => m.to).sort(), [["partner@shop.example"], [FAKE_OWNER]].sort(), "the owner and the partner each get the notice");
    },
    { shops: makeShops((s) => (s.notifyEmail = [FAKE_OWNER, "partner@shop.example"])) },
  ));
