import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoCalendar } from "../calendar/demo";
import { eventDescription, eventLocation, eventTitle, googleCalendarUrl, icsDownloadUrl, icsEventFor, shopCalendarEntry, UnschedulableError, verifyDownload } from "../calendar/event";
import { buildIcs, escapeText, foldLine, formatUtc } from "../calendar/ics";
import type { BookingDetails } from "../core/types";
import { at, makeShops, NOW, TODAY, TOMORROW, TZ } from "./helpers";

const booking: BookingDetails = {
  code: "BK-7F3K9Q",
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
};
const options = { now: NOW, reminderMinutes: 60, uidDomain: "chat.test" };
const unfold = (ics: string): string => ics.replace(/\r\n /g, "");
const lines = (ics: string): string[] => unfold(ics).split("\r\n").filter(Boolean);

test("ics: a booking becomes a REQUEST with the right UTC times, organizer, attendee and reminder", () => {
  const ics = buildIcs(icsEventFor(booking, { ...options, method: "REQUEST", organizer: { name: "晨光小舖", email: "bot@gmail.com" }, attendees: [{ name: "王小明", email: "ming@example.com" }] }));
  assert.ok(ics.endsWith("\r\n"));
  const l = lines(ics);
  assert.deepEqual(l.slice(0, 5), ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//ai-booking-chatbot//Reservations//EN", "CALSCALE:GREGORIAN", "METHOD:REQUEST"]);
  assert.ok(l.includes("UID:BK-7F3K9Q@chat.test"));
  assert.ok(l.includes("DTSTART:20261202T070000Z"), "15:00 in Taipei is 07:00 UTC");
  assert.ok(l.includes("DTEND:20261202T080000Z"), "60 minutes later");
  assert.ok(l.includes("DTSTAMP:20261201T051300Z") && l.includes("SEQUENCE:0") && l.includes("STATUS:CONFIRMED"));
  assert.ok(l.includes("SUMMARY:晨光小舖｜標準服務"));
  assert.ok(l.some((x) => x.startsWith("ORGANIZER;CN=\"晨光小舖\":mailto:bot@gmail.com")));
  assert.ok(l.some((x) => x.startsWith("ATTENDEE;") && x.includes("CN=\"王小明\"") && x.endsWith(":mailto:ming@example.com")));
  const alarm = l.slice(l.indexOf("BEGIN:VALARM"), l.indexOf("END:VALARM") + 1);
  assert.deepEqual(alarm.filter((x) => x.startsWith("TRIGGER") || x.startsWith("ACTION")), ["ACTION:DISPLAY", "TRIGGER:-PT60M"]);
  assert.ok(l.some((x) => x.startsWith("DESCRIPTION:") && x.includes("預約編號：BK-7F3K9Q") && x.includes("NT$ 800")));
  assert.ok(l.some((x) => x.startsWith("LOCATION:晨光小舖\\, 台北市大安區")));
});

test("ics: a cancellation keeps the UID, raises the sequence and has no reminder", () => {
  const l = lines(buildIcs(icsEventFor(booking, { ...options, method: "CANCEL" })));
  assert.ok(l.includes("METHOD:CANCEL") && l.includes("STATUS:CANCELLED") && l.includes("SEQUENCE:1") && l.includes("UID:BK-7F3K9Q@chat.test"));
  assert.ok(!l.includes("BEGIN:VALARM"));
});

test("ics: long lines are folded at 75 octets without splitting a Chinese character", () => {
  const long = `SUMMARY:${"預約".repeat(60)}`;
  const folded = foldLine(long);
  for (const part of folded.split("\r\n")) assert.ok(Buffer.byteLength(part) <= 75, `${Buffer.byteLength(part)} octets`);
  assert.equal(folded.replace(/\r\n /g, ""), long);
  assert.equal(escapeText("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
  assert.equal(formatUtc(new Date("2026-12-02T07:00:00.123Z")), "20261202T070000Z");
});

test("event: titles and descriptions in Chinese and English", () => {
  assert.equal(eventTitle(booking), "晨光小舖｜標準服務");
  assert.equal(eventLocation(booking), "晨光小舖, 台北市大安區忠孝東路四段 1 號 3 樓");
  const zh = eventDescription(booking);
  assert.ok(zh.includes("服務：標準服務（60 分鐘）") && zh.includes("15:00–16:00") && zh.includes("店家電話：+886 2 2345 6789") && zh.includes("費用：NT$ 800"));
  const en: BookingDetails = { ...booking, lang: "en", shopName: "Morning Light", serviceName: "Standard service" };
  assert.equal(eventTitle(en), "Standard service at Morning Light");
  assert.ok(eventDescription(en).includes("Service: Standard service (60 min)") && eventDescription(en).includes("3:00 PM–4:00 PM"));
  assert.equal(eventLocation({ ...booking, address: undefined }), "晨光小舖");
});

test("event: the Add to Google Calendar link carries the same times", () => {
  const url = new URL(googleCalendarUrl(booking));
  assert.equal(url.origin + url.pathname, "https://calendar.google.com/calendar/render");
  assert.equal(url.searchParams.get("action"), "TEMPLATE");
  assert.equal(url.searchParams.get("text"), "晨光小舖｜標準服務");
  assert.equal(url.searchParams.get("dates"), "20261202T070000Z/20261202T080000Z");
  assert.throws(() => googleCalendarUrl({ ...booking, timezone: "America/Los_Angeles", date: "2026-03-08", time: "02:30" }), UnschedulableError);
});

test("event: the shop's own calendar entry is in the shop's language and carries the customer's details", () => {
  const [shop] = makeShops();
  const service = shop!.services[0]!;
  const zh = shopCalendarEntry(shop!, service, booking, { name: "王小明", phone: "+886912345678", email: "ming@example.com" });
  assert.equal(zh.summary, "標準服務｜王小明");
  assert.ok(zh.description.includes("顧客：王小明") && zh.description.includes("電話：+886912345678") && zh.description.includes("Email: ming@example.com") && zh.description.includes("預約編號：BK-7F3K9Q"));
  assert.equal(zh.location, "台北市大安區忠孝東路四段 1 號 3 樓");
  const [english] = makeShops((s) => (s.language = "en"));
  const en = shopCalendarEntry(english!, english!.services[0]!, booking, { name: "Ada" });
  assert.equal(en.summary, "Standard service – Ada");
  assert.ok(en.description.includes("Customer: Ada") && !en.description.includes("Phone"));
});

test("event: signed download links round-trip and refuse tampering", () => {
  const url = icsDownloadUrl("", "secret-secret-secret", booking);
  assert.ok(url.startsWith("/api/calendar.ics?d="));
  const params = new URL(url, "http://x").searchParams;
  const back = verifyDownload("secret-secret-secret", params.get("d")!, params.get("s")!);
  assert.deepEqual(back, booking);
  assert.equal(verifyDownload("another-secret-value", params.get("d")!, params.get("s")!), null);
  assert.equal(verifyDownload("secret-secret-secret", params.get("d")! + "x", params.get("s")!), null);
  assert.equal(JSON.stringify(params.get("d")).includes("ming"), false, "no personal data inside");
  const forged = Buffer.from(JSON.stringify({ c: "X", i: "s", n: "n", z: "Mars/Base", s: "a", v: "v", m: 60, d: "2026-12-02", t: "15:00", l: "zh-TW" })).toString("base64url");
  const signed = new URL(icsDownloadUrl("", "k-k-k-k-k-k-k-k-k", { ...booking, timezone: "Mars/Base" }), "http://x").searchParams;
  assert.equal(verifyDownload("k-k-k-k-k-k-k-k-k", forged, signed.get("s")!), null);
});

test("demo calendar: seeded busy blocks follow today, bookings are remembered and writing twice is harmless", async () => {
  const [shop] = makeShops((s) => (s.demoBusy = [{ dayOffset: 1, from: "14:00", to: "17:00" }]));
  const calendar = new DemoCalendar([shop!], () => NOW);
  const target = { shopId: shop!.id, calendarId: "primary", timezone: TZ };
  assert.equal(calendar.kind, "demo");
  assert.deepEqual(await calendar.busy(target, at(TODAY, "00:00"), at("2026-12-04", "00:00")), [{ start: at(TOMORROW, "14:00"), end: at(TOMORROW, "17:00") }]);
  assert.deepEqual(await calendar.busy(target, at(TODAY, "00:00"), at(TOMORROW, "12:00")), [], "outside the window");
  const event = { id: "abc12", summary: "s", description: "d", start: at(TOMORROW, "10:00"), end: at(TOMORROW, "11:00"), timeZone: TZ };
  assert.deepEqual(await calendar.createEvent(target, event), { id: "abc12", existed: false });
  assert.deepEqual(await calendar.createEvent(target, event), { id: "abc12", existed: true });
  assert.equal(calendar.events(shop!.id).length, 1);
  assert.equal((await calendar.busy(target, at(TOMORROW, "00:00"), at("2026-12-03", "00:00"))).length, 2);
  assert.equal((await calendar.ping()).ok, true);
});
