// Builds the e-mails of a booking: the customer's calendar invite (text, HTML and the iCalendar attachment) and the shop's notice.
import { buildIcs } from "../calendar/ics";
import { endTime, googleCalendarUrl, icsEventFor, mapUrl, shopIcsEvent } from "../calendar/event";
import type { Config } from "../core/config";
import { serviceName, shopName } from "../core/shops";
import { formatClock, formatDate, zoneAbbreviation } from "../core/time";
import type { BookingDetails, Guest, ServiceInfo, ShopInfo } from "../core/types";
import type { OutgoingMail } from "./mailer";

export interface Recipient {
  email: string;
  name?: string;
}

export interface ComposeContext {
  config: Pick<Config, "invites" | "mail">;
  now: Date;
}

const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

interface Copy {
  heading: string;
  lead: string;
  rows: Array<[string, string]>;
  buttons: Array<{ href: string; label: string; primary: boolean }>;
  notes: string[];
  preheader: string;
  subject: string;
}

function renderHtml(copy: Copy, headingColor: string): string {
  const rows = copy.rows
    .map(([label, value]) => `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;font-size:14px;white-space:nowrap;vertical-align:top">${esc(label)}</td><td style="padding:6px 0;font-size:15px;color:#111827">${esc(value)}</td></tr>`)
    .join("");
  const buttons = copy.buttons
    .map(
      (b) =>
        `<a href="${esc(b.href)}" style="display:inline-block;margin:0 8px 8px 0;padding:11px 18px;border-radius:10px;font-size:15px;font-weight:600;text-decoration:none;${b.primary ? "background:#1a73e8;color:#ffffff" : "background:#eef2f7;color:#1f2937"}">${esc(b.label)}</a>`,
    )
    .join("");
  return (
    `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,'Noto Sans TC','PingFang TC','Microsoft JhengHei',Segoe UI,Roboto,Helvetica,Arial,sans-serif">` +
    `<div style="display:none;max-height:0;overflow:hidden">${esc(copy.preheader)}</div>` +
    `<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:24px;border:1px solid #e5e7eb">` +
    `<h1 style="margin:0 0 4px;font-size:20px;color:${headingColor}">${esc(copy.heading)}</h1>` +
    `<p style="margin:0 0 16px;color:#4b5563;font-size:14px">${esc(copy.lead)}</p>` +
    `<table role="presentation" style="border-collapse:collapse;width:100%">${rows}</table>` +
    (buttons ? `<div style="margin-top:16px">${buttons}</div>` : "") +
    copy.notes.map((n) => `<p style="margin:12px 0 0;color:#6b7280;font-size:13px">${esc(n)}</p>`).join("") +
    `</div></body></html>`
  );
}

function renderText(copy: Copy): string {
  return [copy.heading, copy.lead, "", ...copy.rows.map(([label, value]) => `${label}: ${value}`), "", ...copy.buttons.map((b) => `${b.label}: ${b.href}`), "", ...copy.notes].join("\n");
}

/** What the customer receives: a calendar invite that lands in their phone's calendar. */
export function composeCustomerInvite(booking: BookingDetails, to: Recipient, ctx: ComposeContext): OutgoingMail {
  const zh = booking.lang === "zh-TW";
  const fromName = ctx.config.mail.fromName ?? booking.shopName;
  const { fromEmail } = ctx.config.mail;
  const when = `${formatDate(booking.date, booking.lang)} ${formatClock(booking.time, booking.lang)}`;
  const range = `${formatDate(booking.date, booking.lang, false)} ${formatClock(booking.time, booking.lang)}–${formatClock(endTime(booking), booking.lang)}`;
  const zone = zoneAbbreviation(booking.timezone, booking.date, booking.time);

  const ics = buildIcs(
    icsEventFor(booking, {
      method: "REQUEST",
      now: ctx.now,
      reminderMinutes: ctx.config.invites.reminderMinutes,
      uidDomain: ctx.config.invites.uidDomain,
      organizer: { name: fromName, email: fromEmail },
      attendees: [{ name: to.name, email: to.email }],
    }),
  );

  const rows: Array<[string, string]> = zh
    ? [
        ["店家", booking.shopName],
        ["服務", `${booking.serviceName}（${booking.durationMinutes} 分鐘）`],
        ["時間", `${range} ${zone}`],
        ["預約編號", booking.code],
      ]
    : [
        ["Shop", booking.shopName],
        ["Service", `${booking.serviceName} (${booking.durationMinutes} min)`],
        ["When", `${range} ${zone}`],
        ["Booking code", booking.code],
      ];
  if (booking.price) rows.push([zh ? "費用" : "Price", booking.price]);
  if (booking.address) rows.push([zh ? "地址" : "Address", booking.address]);
  if (booking.shopPhone) rows.push([zh ? "電話" : "Phone", booking.shopPhone]);

  const copy: Copy = {
    heading: zh ? "預約成功" : "Booking confirmed",
    lead: zh ? "您的預約已完成，行事曆邀請已附上，開啟即可加入手機行事曆。" : "Your appointment is booked. The calendar invite is attached: open it to add the appointment to your phone's calendar.",
    rows,
    buttons: [
      { href: googleCalendarUrl(booking), label: zh ? "加入 Google 日曆" : "Add to Google Calendar", primary: true },
      { href: mapUrl(booking), label: zh ? "在地圖開啟" : "Open in Maps", primary: false },
    ],
    notes: [
      zh ? "附件 booking.ics 也可加入 Apple 行事曆、Outlook 等應用程式。" : "The attached booking.ics also works with Apple Calendar, Outlook and other calendar apps.",
      zh ? `如需更改或取消，請${booking.shopPhone ? `致電 ${booking.shopPhone} ` : "聯絡店家"}並告知預約編號 ${booking.code}。` : `To change or cancel, ${booking.shopPhone ? `call ${booking.shopPhone}` : "contact the shop"} and quote ${booking.code}.`,
    ],
    preheader: `${booking.shopName}｜${booking.serviceName}｜${when}`,
    subject: zh ? `預約成功：${oneLine(booking.shopName)}｜${oneLine(booking.serviceName)}｜${when}` : `Booking confirmed: ${oneLine(booking.serviceName)} at ${oneLine(booking.shopName)} · ${when}`,
  };
  return { fromName, fromEmail, to: to.email, subject: copy.subject, text: renderText(copy), html: renderHtml(copy, "#047857"), ics: { method: "REQUEST", content: ics } };
}

export interface ShopNoticeInput {
  shop: ShopInfo;
  service: ServiceInfo;
  booking: BookingDetails;
  guest: Guest;
  /** True when the shop's calendar is NOT written through the Google API: the notice then carries the invite, which puts the booking on the shop's calendar. */
  attachInvite: boolean;
  /**
   * The booking is already on the shop's live calendar under this iCalUID and the mail transport can attach a file: the notice then also
   * carries the booking as booking.ics, a plain calendar file the owner can add to a phone calendar that does not show the shop's
   * calendar. The shop's own UID keeps a calendar that already has the event from getting a second one. Ignored with `attachInvite`.
   */
  calendarFileUid?: string;
}

/** What the shop receives: who booked what, in the shop's own language. */
export function composeShopNotice(input: ShopNoticeInput, to: Recipient, ctx: ComposeContext): OutgoingMail {
  const { shop, service, guest } = input;
  const lang = shop.language;
  const zh = lang === "zh-TW";
  // The booking as the shop reads it: its own language, whatever language the customer chatted in.
  const booking: BookingDetails = { ...input.booking, lang, shopName: shopName(shop, lang), serviceName: serviceName(service, lang) };
  const fromName = ctx.config.mail.fromName ?? booking.shopName;
  const { fromEmail } = ctx.config.mail;
  const when = `${formatDate(booking.date, lang)} ${formatClock(booking.time, lang)}`;
  const range = `${formatDate(booking.date, lang, false)} ${formatClock(booking.time, lang)}–${formatClock(endTime(booking), lang)}`;
  const fileUid = input.attachInvite ? undefined : input.calendarFileUid;
  const reminder = ctx.config.invites.reminderMinutes;

  const rows: Array<[string, string]> = zh
    ? [
        ["服務", `${booking.serviceName}（${booking.durationMinutes} 分鐘）`],
        ["時間", range],
        ["顧客", guest.name],
        ...(guest.phone ? ([["電話", guest.phone]] as Array<[string, string]>) : []),
        ...(guest.email ? ([["Email", guest.email]] as Array<[string, string]>) : []),
        ["預約編號", booking.code],
      ]
    : [
        ["Service", `${booking.serviceName} (${booking.durationMinutes} min)`],
        ["When", range],
        ["Customer", guest.name],
        ...(guest.phone ? ([["Phone", guest.phone]] as Array<[string, string]>) : []),
        ...(guest.email ? ([["E-mail", guest.email]] as Array<[string, string]>) : []),
        ["Booking code", booking.code],
      ];
  const copy: Copy = {
    heading: zh ? "新預約" : "New booking",
    lead: input.attachInvite
      ? zh
        ? "AI 預約助理收到一筆新預約。附件的行事曆邀請開啟後，即可加入店家行事曆。"
        : "The AI booking assistant took a new booking. Open the attached invite to add it to the shop's calendar."
      : zh
        ? "AI 預約助理收到一筆新預約，已寫入店家 Google 行事曆。"
        : "The AI booking assistant took a new booking. It is already in the shop's Google Calendar.",
    rows,
    buttons: [],
    notes: fileUid
      ? [
          zh
            ? `手機行事曆沒有這筆預約？請開啟附件 booking.ics，再選「加入行事曆」${reminder > 0 ? `（檔案內含預約前 ${reminder} 分鐘的提醒）` : ""}。已經在手機行事曆裡的預約，不必理會附件。`
            : `Not in your phone's calendar? Open the attached booking.ics and choose “Add to calendar”${reminder > 0 ? ` (the file includes a reminder ${reminder} minutes before)` : ""}. A booking that is already in your phone's calendar needs no action.`,
        ]
      : [],
    preheader: `${booking.serviceName}｜${guest.name}｜${when}`,
    subject: zh ? `新預約：${oneLine(booking.serviceName)}｜${oneLine(guest.name)}｜${when}` : `New booking: ${oneLine(booking.serviceName)} · ${oneLine(guest.name)} · ${when}`,
  };

  const mail: OutgoingMail = { fromName, fromEmail, to: to.email, ...(guest.email ? { replyTo: guest.email } : {}), subject: copy.subject, text: renderText(copy), html: renderHtml(copy, "#1d4ed8") };
  if (input.attachInvite) {
    const ics = buildIcs(
      icsEventFor(
        { ...booking, shopPhone: shop.phone },
        { method: "REQUEST", now: ctx.now, reminderMinutes: ctx.config.invites.reminderMinutes, uidDomain: ctx.config.invites.uidDomain, organizer: { name: fromName, email: fromEmail }, attendees: [{ name: to.name, email: to.email }] },
      ),
    );
    mail.ics = { method: "REQUEST", content: ics };
  } else if (fileUid) {
    mail.ics = { method: "PUBLISH", content: buildIcs(shopIcsEvent(shop, service, booking, guest, { uid: fileUid, now: ctx.now, reminderMinutes: reminder })) };
  }
  return mail;
}
