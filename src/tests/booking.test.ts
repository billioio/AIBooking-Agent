import assert from "node:assert/strict";
import { test } from "node:test";
import { BookingService, CalendarUnavailableError, type BookInput } from "../booking/service";
import { calendarEventId } from "../core/util";
import { at, CALENDAR_ID, DAY_AFTER, makeApp, makeShops, NOW, TOMORROW, type AppOptions, type TestApp } from "./helpers";

// Every test gets its own shop calendar, ledger and mail server, so nothing one test books can change another's outcome.
async function withApp(fn: (app: TestApp) => Promise<void>, options: AppOptions = {}): Promise<void> {
  const app = await makeApp({ smtp: false, ...options });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

const ming = { name: "王小明", phone: "+886912345678", email: "ming@example.com" };
let counter = 0;
const standard = (app: TestApp) => app.shop.services.find((s) => s.id === "standard")!;
const input = (app: TestApp, over: Partial<BookInput> = {}): BookInput => ({ shop: app.shop, service: standard(app), date: TOMORROW, time: "17:00", guest: ming, proposalId: `prp_${++counter}`, lang: "zh-TW", ...over });
const reads = (app: TestApp): number => app.google!.requests.filter((r) => r.path.endsWith("/freeBusy") && r.status === 200).length;

test("slots come from the shop's Google Calendar", () =>
  withApp(async (app) => {
    app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "14:00"), at(TOMORROW, "17:00"), "加長服務 王小姐");
    const free = await app.booking.slots(app.shop, standard(app), TOMORROW);
    assert.ok(free.ok);
    assert.ok(free.slots.includes("13:00") && free.slots.includes("17:00"));
    assert.ok(!free.slots.some((t) => ["13:30", "14:00", "15:30", "16:30"].includes(t)));
    assert.equal(reads(app), 1);
    assert.deepEqual(await app.booking.slots(app.shop, standard(app), "2026-11-30"), { ok: false, problem: { code: "past" } });
  }));

test("a booking becomes an event with the customer's details, and the slot is gone afterwards", () =>
  withApp(async (app) => {
    const result = await app.booking.book(input(app));
    assert.ok(result.ok);
    assert.match(result.booking.code, /^BK-/);
    const [event] = app.google!.events(CALENDAR_ID);
    assert.equal(event!.id, calendarEventId(app.shop.id, result.booking.code));
    assert.equal(event!.summary, "標準服務｜王小明");
    assert.ok(event!.description.includes("電話：+886912345678") && event!.description.includes("Email: ming@example.com") && event!.description.includes(result.booking.code));
    assert.equal(event!.start, at(TOMORROW, "17:00"));
    assert.equal(event!.end, at(TOMORROW, "18:00"));
    assert.equal(event!.timeZone, "Asia/Taipei");
    assert.equal(event!.extendedProperties?.private?.bookingCode, result.booking.code);
    assert.equal(app.ledger.bookingByCode(result.booking.code)?.state, "confirmed");
    const after = await app.booking.slots(app.shop, standard(app), TOMORROW);
    assert.ok(after.ok && !after.slots.includes("17:00") && !after.slots.includes("16:30") && after.slots.includes("16:00") && after.slots.includes("18:00"));
  }));

test("two customers racing for one slot: exactly one gets it", () =>
  withApp(async (app) => {
    const [a, b] = await Promise.all([app.booking.book(input(app, { time: "11:00" })), app.booking.book(input(app, { time: "11:00", guest: { name: "陳大文", phone: "+886922333444" } }))]);
    assert.equal([a, b].filter((r) => r.ok).length, 1);
    const loser = [a, b].find((r) => !r.ok)!;
    assert.ok(!loser.ok && loser.code === "slot_taken" && loser.definite);
    assert.equal(app.google!.events(CALENDAR_ID).length, 1);
  }));

test("a slot someone else blocked in the calendar after the card was shown is refused", () =>
  withApp(async (app) => {
    const shown = await app.booking.slots(app.shop, standard(app), TOMORROW);
    assert.ok(shown.ok && shown.slots.includes("12:00"));
    app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "11:30"), at(TOMORROW, "12:30"), "walk-in");
    const result = await app.booking.book(input(app, { time: "12:00" }));
    assert.ok(!result.ok && result.code === "slot_taken");
    assert.equal(app.google!.events(CALENDAR_ID).length, 0);
  }));

test("confirming the same card twice books once", () =>
  withApp(async (app) => {
    const first = await app.booking.book(input(app, { proposalId: "prp_same", time: "13:00" }));
    const second = await app.booking.book(input(app, { proposalId: "prp_same", time: "13:00" }));
    assert.ok(first.ok && second.ok);
    assert.equal(second.booking.code, first.booking.code);
    assert.equal(second.existed, true, "the calendar said the event was already there");
    assert.equal(app.google!.events(CALENDAR_ID).length, 1);
  }));

test("an unknown outcome keeps the slot and is safe to retry: the request was lost", () =>
  withApp(async (app) => {
    app.google!.fail({ on: "insert", status: 503 });
    const first = await app.booking.book(input(app, { proposalId: "prp_retry", time: "15:00" }));
    assert.ok(!first.ok && first.code === "calendar_unavailable" && !first.definite);
    assert.equal(app.ledger.bookingByProposal("prp_retry")?.state, "pending");
    assert.equal(app.google!.events(CALENDAR_ID).length, 0);
    const held = await app.booking.slots(app.shop, standard(app), TOMORROW);
    assert.ok(held.ok && !held.slots.includes("15:00"), "the slot stays held while the outcome is unknown");
    const second = await app.booking.book(input(app, { proposalId: "prp_retry", time: "15:00" }));
    assert.ok(second.ok && !second.existed);
    assert.equal(app.google!.events(CALENDAR_ID).length, 1);
    assert.equal(app.ledger.bookingByProposal("prp_retry")?.state, "confirmed");
  }));

test("an unknown outcome keeps the slot and is safe to retry: the answer was lost", () =>
  withApp(async (app) => {
    app.google!.fail({ on: "insert", status: 503, afterStoring: true });
    const first = await app.booking.book(input(app, { proposalId: "prp_lost", time: "15:00" }));
    assert.ok(!first.ok && !first.definite);
    assert.equal(app.google!.events(CALENDAR_ID).length, 1, "the event did get through");
    const second = await app.booking.book(input(app, { proposalId: "prp_lost", time: "15:00" }));
    assert.ok(second.ok && second.existed, "the retry recognises its own event instead of creating another");
    assert.equal(app.google!.events(CALENDAR_ID).length, 1);
    assert.equal(second.booking.code, app.ledger.bookingByProposal("prp_lost")?.code);
  }));

test("a definite refusal frees the slot again", () =>
  withApp(async (app) => {
    app.google!.fail({ on: "insert", status: 403 });
    const denied = await app.booking.book(input(app, { proposalId: "prp_denied", time: "16:00" }));
    assert.ok(!denied.ok && denied.code === "calendar_unavailable" && denied.definite);
    assert.equal(app.ledger.bookingByProposal("prp_denied")?.state, "failed");
    const free = await app.booking.slots(app.shop, standard(app), TOMORROW);
    assert.ok(free.ok && free.slots.includes("16:00"));
    app.google!.fail({ on: "insert", status: 400 });
    const rejected = await app.booking.book(input(app, { proposalId: "prp_rejected", time: "16:00" }));
    assert.ok(!rejected.ok && rejected.code === "calendar_rejected" && rejected.definite);
    const again = await app.booking.book(input(app, { proposalId: "prp_denied", time: "16:00" }));
    assert.ok(again.ok, "the same card can try again after a definite failure");
  }));

test("when the calendar cannot be read nothing is promised", () =>
  withApp(async (app) => {
    app.google!.fail({ on: "freebusy", status: 503, times: 3 });
    await assert.rejects(app.booking.slots(app.shop, standard(app), TOMORROW), CalendarUnavailableError);
    const result = await app.booking.book(input(app, { proposalId: "prp_down" }));
    assert.ok(!result.ok && result.code === "calendar_unavailable" && result.definite);
    assert.equal(app.ledger.bookingByProposal("prp_down"), undefined);
    assert.equal(app.google!.events(CALENDAR_ID).length, 0);
  }));

test("times outside the opening hours and impossible times are refused", () =>
  withApp(async (app) => {
    const late = await app.booking.book(input(app, { time: "21:00" }));
    assert.ok(!late.ok && late.code === "slot_taken");
    const nonsense = await app.booking.book(input(app, { time: "25:00" }));
    assert.ok(!nonsense.ok && nonsense.code === "invalid_slot");
    const past = await app.booking.book(input(app, { date: "2026-11-30" }));
    assert.ok(!past.ok && past.code === "slot_taken");
  }));

test("suggest() finds the next days with room", () =>
  withApp(async (app) => {
    app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "10:00"), at(TOMORROW, "20:00"));
    const days = await app.booking.suggest(app.shop, standard(app), TOMORROW, { preferred: "15:00" });
    assert.deepEqual(days.map((d) => d.date), [DAY_AFTER, "2026-12-04", "2026-12-05"]);
    assert.deepEqual(days[0]!.slots, ["14:30", "15:00", "15:30"]);
  }));

test("calendar reads are reused for a few seconds when browsing, never when booking", () =>
  withApp(async (app) => {
    const cached = new BookingService({ calendar: app.calendar, ledger: app.ledger, log: app.log, now: () => NOW, cacheMs: 60_000 });
    await cached.slots(app.shop, standard(app), TOMORROW); // also warms up the access token
    const before = reads(app);
    await cached.slots(app.shop, standard(app), TOMORROW);
    await cached.slots(app.shop, standard(app), TOMORROW);
    assert.equal(reads(app) - before, 0, "browsing again came from the cache");
    const booked = await cached.book(input(app, { time: "10:00" }));
    assert.ok(booked.ok);
    assert.equal(reads(app) - before, 1, "booking read the calendar afresh");
    const later = await cached.slots(app.shop, standard(app), TOMORROW);
    assert.ok(later.ok && !later.slots.includes("10:00"), "the cache was dropped after the booking");
    assert.equal(reads(app) - before, 2);
  }));

test("the demo calendar runs the same flow without any Google account", () =>
  withApp(
    async (demo) => {
      const service = demo.shop.services[0]!;
      assert.equal(demo.booking.kind, "demo");
      const free = await demo.booking.slots(demo.shop, service, TOMORROW);
      assert.ok(free.ok && !free.slots.includes("15:00") && free.slots.includes("17:00"));
      const made = await demo.booking.book({ shop: demo.shop, service, date: TOMORROW, time: "17:00", guest: ming, proposalId: "prp_demo", lang: "en" });
      assert.ok(made.ok);
      assert.equal(made.booking.serviceName, "Standard service", "the customer's language decides the names they get back");
      const again = await demo.booking.slots(demo.shop, service, TOMORROW);
      assert.ok(again.ok && !again.slots.includes("17:00"));
    },
    { calendar: "demo", shops: makeShops((s) => (s.demoBusy = [{ dayOffset: 1, from: "14:00", to: "17:00" }])) },
  ));
