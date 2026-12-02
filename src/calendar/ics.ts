// iCalendar (RFC 5545 / iTIP RFC 5546) writer. Times are written in UTC so no VTIMEZONE block is needed and every
// calendar app (Google, Apple, Outlook) interprets them the same way.

const CRLF = "\r\n";

export type IcsMethod = "REQUEST" | "CANCEL" | "PUBLISH";

export interface IcsPerson {
  name?: string;
  email: string;
}

export interface IcsEvent {
  method: IcsMethod;
  uid: string;
  sequence: number;
  start: Date;
  end: Date;
  stamp: Date;
  summary: string;
  description?: string;
  location?: string;
  url?: string;
  organizer?: IcsPerson;
  attendees?: IcsPerson[];
  /** Minutes before the start for a display alarm; 0 or undefined for none. Never added to cancellations. */
  reminderMinutes?: number;
}

// TEXT values: backslash, semicolon, comma and line breaks are escaped (RFC 5545 section 3.3.11).
export const escapeText = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

// Parameter values containing ":", ";" or "," must be quoted, and a quoted value cannot contain a double quote.
const quoteParam = (value: string): string => `"${value.replace(/["\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()}"`;

export const formatUtc = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

// Content lines are limited to 75 octets; longer ones continue on the next line after one space. Never splits a UTF-8 character.
export function foldLine(line: string): string {
  if (Buffer.byteLength(line) <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let used = 0;
  let limit = 75;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (used + size > limit) {
      parts.push(current);
      current = "";
      used = 0;
      limit = 74; // the continuation's leading space takes one octet
    }
    current += char;
    used += size;
  }
  parts.push(current);
  return parts.join(`${CRLF} `);
}

const safeUri = (value: string): string | undefined => (/^https?:\/\/[^\s]+$/i.test(value) ? value : undefined);
const mailbox = (email: string): string => email.replace(/[\s<>"]/g, "");

export function buildIcs(event: IcsEvent): string {
  const cancelled = event.method === "CANCEL";
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ai-booking-chatbot//Reservations//EN",
    "CALSCALE:GREGORIAN",
    `METHOD:${event.method}`,
    "BEGIN:VEVENT",
    `UID:${event.uid.replace(/[\r\n]/g, "")}`,
    `DTSTAMP:${formatUtc(event.stamp)}`,
    `SEQUENCE:${event.sequence}`,
    `DTSTART:${formatUtc(event.start)}`,
    `DTEND:${formatUtc(event.end)}`,
    `SUMMARY:${escapeText(event.summary)}`,
  ];
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
  const url = event.url ? safeUri(event.url) : undefined;
  if (url) lines.push(`URL:${url}`);
  lines.push(`STATUS:${cancelled ? "CANCELLED" : "CONFIRMED"}`, "TRANSP:OPAQUE");
  if (event.organizer) lines.push(`ORGANIZER${event.organizer.name ? `;CN=${quoteParam(event.organizer.name)}` : ""}:mailto:${mailbox(event.organizer.email)}`);
  for (const person of event.attendees ?? []) {
    const params = ["CUTYPE=INDIVIDUAL", "ROLE=REQ-PARTICIPANT", "PARTSTAT=ACCEPTED", "RSVP=FALSE"];
    if (person.name) params.push(`CN=${quoteParam(person.name)}`);
    lines.push(`ATTENDEE;${params.join(";")}:mailto:${mailbox(person.email)}`);
  }
  if (!cancelled && event.reminderMinutes && event.reminderMinutes > 0) {
    lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(event.summary)}`, `TRIGGER:-PT${event.reminderMinutes}M`, "END:VALARM");
  }
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map(foldLine).join(CRLF) + CRLF;
}
