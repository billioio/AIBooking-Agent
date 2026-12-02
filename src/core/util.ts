// Small shared helpers: masking, constant-time comparison, ids.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// "maria@gmail.com" -> "m***@gmail.com": enough for a person to recognise their address, nothing more.
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

// "+6591234567" -> "+65•••4567"
export function maskPhone(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, "");
  return digits.length <= 6 ? "•••" : `${digits.slice(0, 3)}•••${digits.slice(-4)}`;
}

// Compares two strings in constant time (the length is not a secret here).
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const newId = (prefix: string, bytes = 9): string => `${prefix}_${randomBytes(bytes).toString("base64url")}`;

// "BK-7F3K9Q": six characters without look-alikes (no 0/O, 1/I/L, U/V), easy to read out over the phone.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTWXYZ23456789";
export function newBookingCode(): string {
  return `BK-${Array.from(randomBytes(6), (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("")}`;
}

// The id of the calendar event for one booking. The same booking always gets the same id, so a retried request can never
// create a second event. Google allows only a-v and 0-9 in event ids: a hex digest qualifies.
export const calendarEventId = (shopId: string, code: string): string => createHash("sha256").update(`${shopId}:${code}`).digest("hex");

// "Ada Lovelace" -> "Ada Lovelace", control characters and angle brackets removed, whitespace collapsed.
export function cleanName(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f<>"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// "9123 4567" with country code 65 -> "+6591234567"; "+1 (415) 555-0142" -> "+14155550142"; null when it can't be a full number.
export function normalizePhone(input: string, defaultCountryCode?: string): string | null {
  const compact = input.trim().replace(/[\s().-]/g, "");
  if (!/^\+?\d+$/.test(compact)) return null;
  let digits: string;
  if (compact.startsWith("+")) digits = compact.slice(1);
  else if (compact.startsWith("00")) digits = compact.slice(2);
  else if (defaultCountryCode) digits = `${defaultCountryCode}${compact.replace(/^0/, "")}`;
  else return null;
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}
