// Turns a booking into calendar content: the iCalendar event the customer receives, the entry written to the shop's own calendar,
// the "Add to Google Calendar" link and a signed .ics download link.
import { createHmac } from "node:crypto";
import { serviceName, servicePrice } from "../core/shops";
import { addToHm, formatClock, formatDate, isValidDate, isValidTimeZone, parseHm, zonedInstant } from "../core/time";
import { isLang, type BookingDetails, type Guest, type Lang, type ServiceInfo, type ShopInfo } from "../core/types";
import { safeEqual } from "../core/util";
import { formatUtc, type IcsEvent, type IcsMethod, type IcsPerson } from "./ics";

export class UnschedulableError extends Error {}

export function eventTimes(booking: BookingDetails): { start: Date; end: Date } {
  const minutes = parseHm(booking.time);
  const instant = minutes === null ? null : zonedInstant(booking.timezone, booking.date, minutes);
  if (instant === null) throw new UnschedulableError(`${booking.date} ${booking.time} is not a valid time in ${booking.timezone}`);
  return { start: new Date(instant), end: new Date(instant + booking.durationMinutes * 60_000) };
}

export const endTime = (booking: BookingDetails): string => addToHm(booking.time, booking.durationMinutes);

// ---------- what the customer's calendar shows ----------

export const eventTitle = (b: BookingDetails): string => (b.lang === "zh-TW" ? `${b.shopName}｜${b.serviceName}` : `${b.serviceName} at ${b.shopName}`);

export const eventLocation = (b: BookingDetails): string => (b.address ? `${b.shopName}, ${b.address}` : b.shopName);

export function eventDescription(b: BookingDetails): string {
  const zh = b.lang === "zh-TW";
  const lines = [
    zh ? `預約編號：${b.code}` : `Booking code: ${b.code}`,
    zh ? `服務：${b.serviceName}（${b.durationMinutes} 分鐘）` : `Service: ${b.serviceName} (${b.durationMinutes} min)`,
    zh ? `時間：${formatDate(b.date, b.lang, false)} ${formatClock(b.time, b.lang)}–${formatClock(endTime(b), b.lang)}（${b.timezone}）` : `When: ${formatDate(b.date, b.lang, false)}, ${formatClock(b.time, b.lang)}–${formatClock(endTime(b), b.lang)} (${b.timezone})`,
  ];
  if (b.price) lines.push(zh ? `費用：${b.price}` : `Price: ${b.price}`);
  if (b.shopPhone) lines.push(zh ? `店家電話：${b.shopPhone}` : `Shop phone: ${b.shopPhone}`);
  if (b.address) lines.push(zh ? `地址：${b.address}` : `Address: ${b.address}`);
  return lines.join("\n");
}

export interface IcsEventInput {
  method: IcsMethod;
  now: Date;
  reminderMinutes: number;
  uidDomain: string;
  organizer?: IcsPerson;
  attendees?: IcsPerson[];
  url?: string;
}

// SEQUENCE must grow for an update of the same UID to replace the earlier version: 0 when booked, 1 when cancelled.
export function icsEventFor(booking: BookingDetails, input: IcsEventInput): IcsEvent {
  const { start, end } = eventTimes(booking);
  return {
    method: input.method,
    uid: `${booking.code}@${input.uidDomain}`,
    sequence: input.method === "CANCEL" ? 1 : 0,
    start,
    end,
    stamp: input.now,
    summary: eventTitle(booking),
    description: eventDescription(booking),
    location: eventLocation(booking),
    url: input.url,
    organizer: input.organizer,
    attendees: input.attendees,
    reminderMinutes: input.reminderMinutes,
  };
}

export function googleCalendarUrl(booking: BookingDetails): string {
  const { start, end } = eventTimes(booking);
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: eventTitle(booking),
    dates: `${formatUtc(start)}/${formatUtc(end)}`,
    details: eventDescription(booking),
    location: eventLocation(booking),
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export const mapUrl = (booking: BookingDetails): string => `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: eventLocation(booking) }).toString()}`;

// ---------- what the shop's own calendar shows (in the shop's language) ----------

export function shopCalendarEntry(shop: ShopInfo, service: ServiceInfo, booking: BookingDetails, guest: Guest): { summary: string; description: string; location?: string } {
  const zh = shop.language === "zh-TW";
  const label = serviceName(service, shop.language);
  const lines = [
    zh ? `服務：${label}（${service.durationMinutes} 分鐘）` : `Service: ${label} (${service.durationMinutes} min)`,
    zh ? `顧客：${guest.name}` : `Customer: ${guest.name}`,
  ];
  if (guest.phone) lines.push(zh ? `電話：${guest.phone}` : `Phone: ${guest.phone}`);
  if (guest.email) lines.push(`Email: ${guest.email}`);
  const price = servicePrice(service, shop.language);
  if (price) lines.push(zh ? `費用：${price}` : `Price: ${price}`);
  lines.push(zh ? `預約編號：${booking.code}` : `Booking code: ${booking.code}`, zh ? "來源：AI 預約助理（網頁連結）" : "Source: AI booking assistant (web link)");
  return { summary: zh ? `${label}｜${guest.name}` : `${label} – ${guest.name}`, description: lines.join("\n"), ...(shop.address ? { location: shop.address } : {}) };
}

// ---------- the owner's copy of a booking, as a calendar file for their phone ----------

/** The iCalUID Google gives an event created with this id: a calendar that already has the event recognises a file with this UID as the same event. */
export const googleEventUid = (eventId: string): string => `${eventId}@google.com`;

/** What the shop's own calendar shows (see shopCalendarEntry), as a plain calendar file (PUBLISH, "add this event") with a reminder. */
export function shopIcsEvent(shop: ShopInfo, service: ServiceInfo, booking: BookingDetails, guest: Guest, input: { uid: string; now: Date; reminderMinutes: number }): IcsEvent {
  const { start, end } = eventTimes(booking);
  const entry = shopCalendarEntry(shop, service, booking, guest);
  return {
    method: "PUBLISH",
    uid: input.uid,
    sequence: 0,
    start,
    end,
    stamp: input.now,
    summary: entry.summary,
    description: entry.description,
    ...(entry.location ? { location: entry.location } : {}),
    reminderMinutes: input.reminderMinutes,
  };
}

// ---------- signed download links: stateless, no personal data inside ----------

const sign = (secret: string, payload: string): string => createHmac("sha256", secret).update(payload).digest("base64url");

// With an empty origin the link is relative, so it opens on whatever address the page itself was reached at.
export function icsDownloadUrl(origin: string, secret: string, booking: BookingDetails): string {
  const payload = Buffer.from(
    JSON.stringify({
      c: booking.code,
      i: booking.shopId,
      n: booking.shopName,
      p: booking.shopPhone,
      a: booking.address,
      z: booking.timezone,
      s: booking.serviceId,
      v: booking.serviceName,
      m: booking.durationMinutes,
      r: booking.price,
      d: booking.date,
      t: booking.time,
      l: booking.lang,
    }),
  ).toString("base64url");
  return `${origin}/api/calendar.ics?d=${payload}&s=${sign(secret, payload)}`;
}

const str = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);

export function verifyDownload(secret: string, payload: string, signature: string): BookingDetails | null {
  if (!safeEqual(sign(secret, payload), signature)) return null;
  try {
    const v = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const code = str(v.c, 40);
    const shopId = str(v.i, 40);
    const shopName = str(v.n, 200);
    const timezone = str(v.z, 64);
    const serviceId = str(v.s, 40);
    const service = str(v.v, 200);
    const date = str(v.d, 10);
    const time = str(v.t, 5);
    const duration = v.m;
    const lang: Lang | undefined = isLang(v.l) ? v.l : undefined;
    if (!code || !shopId || !shopName || !timezone || !serviceId || !service || !date || !time || !lang) return null;
    if (!isValidTimeZone(timezone) || !isValidDate(date) || parseHm(time) === null) return null;
    if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 5 || duration > 480) return null;
    return { code, shopId, shopName, shopPhone: str(v.p, 40), address: str(v.a, 300), timezone, serviceId, serviceName: service, durationMinutes: duration, price: str(v.r, 60), date, time, lang };
  } catch {
    return null;
  }
}
