// Sends each booking's e-mails exactly once: the customer's calendar invite and the shop's notice. The ledger decides who may send,
// so a double click, a retry and a slow first attempt can all ask for the same e-mail: only one of them actually sends it.
import { googleEventUid } from "../calendar/event";
import { isEmail, type Config } from "../core/config";
import type { InviteKind, Ledger } from "../core/ledger";
import type { Logger } from "../core/log";
import type { BookingDetails, Guest, ServiceInfo, ShopInfo } from "../core/types";
import { calendarEventId, maskEmail } from "../core/util";
import { composeCustomerInvite, composeShopNotice } from "./invite";
import { explainMailError, type Mailer } from "./mailer";

export type InviteOutcome = "sent" | "failed" | "skipped" | "sending";

export interface InviteResult {
  state: InviteOutcome;
  /** Masked addresses (k***@gmail.com), safe to show and log. */
  recipients: string[];
  message?: string;
  /** Why nothing was sent: the customer gave no e-mail address. */
  reason?: "no_email";
  /** In file mode: where the .eml was written. */
  file?: string;
  /** How the invitation reached (or will reach) the customer: our own mail, or the calendar's own invitation. */
  mode?: Mailer["mode"] | "calendar";
}

export interface InviteInput {
  booking: BookingDetails;
  shop: ShopInfo;
  service: ServiceInfo;
  guest: Guest;
  /** The calendar already e-mailed the customer its own invitation (Apps Script mode): we must not send a second one. */
  invited?: boolean;
}

export interface InviteDeps {
  config: Pick<Config, "invites" | "mail">;
  ledger: Ledger;
  mailer: Mailer;
  log: Logger;
  /** True when the shop's calendar is written through the Google API (then the shop's e-mail carries no invite: it would add a duplicate). */
  calendarIsLive: boolean;
  /** Where the shop's notice goes when the shop names no address: the owner of the Apps Script bridge. */
  ownerEmail?: () => string | undefined;
  now?: () => Date;
  /** How long a request waits for another request that is sending the same e-mail (default 8 s). */
  waitMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The owner's own calendar addresses (OWNER_CALENDAR_EMAIL) that Google Calendar can invite to this shop's events. The organiser is left
 * out: Google never invites it to its own event, and the booking is in its calendar already. That is the account that runs the script
 * when the shop uses its main calendar ("primary"), or else the calendar itself.
 */
export function ownerInvitees(shop: Pick<ShopInfo, "calendarId">, ownerEmails: readonly string[], scriptOwner: string | undefined): string[] {
  const organiser = (shop.calendarId === "primary" ? scriptOwner : shop.calendarId)?.trim().toLowerCase();
  return ownerEmails.filter((email) => email.toLowerCase() !== organiser);
}

/** What `doctor` and the start-up log tell the owner about OWNER_CALENDAR_EMAIL, so that a setting that does nothing is not silent. */
export function ownerInviteNotes(shops: Array<Pick<ShopInfo, "id" | "calendarId">>, ownerEmails: readonly string[], scriptOwner: string | undefined, show: (email: string) => string = (email) => email): Array<{ warn: boolean; text: string }> {
  const notes: Array<{ warn: boolean; text: string }> = [];
  for (const shop of shops) {
    const invited = ownerInvitees(shop, ownerEmails, scriptOwner);
    if (invited.length > 0) notes.push({ warn: false, text: `${shop.id}: every booking also invites ${invited.map(show).join(", ")} (OWNER_CALENDAR_EMAIL), whether or not the customer gives an e-mail address. The event lands on that calendar at once only if the account's "Add invitations to my calendar" setting is "From everyone"; otherwise tap Yes in Google's invitation (DEPLOY.md, part 1)` });
    const left = ownerEmails.filter((email) => !invited.includes(email));
    if (left.length > 0) {
      notes.push({
        warn: true,
        text: `${shop.id}: OWNER_CALENDAR_EMAIL lists ${left.map(show).join(", ")}, the account that runs the script. Google never invites the owner of a calendar to its own event, and the booking is in that calendar already, so it is left out. Use the account of your phone's Calendar app if that is another one`,
      });
    }
  }
  return notes;
}

/** What `doctor` and the start-up log tell the owner about booking.ics in the notice: that it is on, or that Code.gs has to be updated first. */
export function calendarFileNote(carries: boolean, reminderMinutes: number): { warn: boolean; text: string } {
  if (carries) {
    return { warn: false, text: `every notice carries its booking as booking.ics: tap it on your phone to add the booking to the phone's calendar${reminderMinutes > 0 ? `, with a reminder ${reminderMinutes} minutes before (REMINDER_MINUTES)` : ""}` };
  }
  return {
    warn: true,
    text: "your Apps Script is older than this app, so the notice cannot carry booking.ics yet. Paste the newest google-apps-script/Code.gs into your script (keep your SECRET and CALENDAR_IDS lines) and deploy a New version (DEPLOY.md, part 1: Updating the script)",
  };
}

export class InviteService {
  constructor(private readonly deps: InviteDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  // Another request is sending this very e-mail: wait for its outcome and report that, instead of answering "busy".
  private async settled(code: string, kind: InviteKind): Promise<InviteResult> {
    const deadline = Date.now() + (this.deps.waitMs ?? 8000);
    for (;;) {
      const row = this.deps.ledger.get(code, kind);
      if (row && row.state !== "sending") {
        const recipients = row.recipients ? row.recipients.split(", ") : [];
        if (row.state === "sent") return { state: "sent", recipients };
        if (row.state === "failed") return { state: "failed", recipients, message: row.error ?? undefined };
        return { state: "skipped", recipients, message: row.error ?? undefined };
      }
      if (Date.now() >= deadline) return { state: "sending", recipients: [] };
      await sleep(40);
    }
  }

  /** The customer's invite (what the result describes), then the shop's notice (best effort: it never changes the result). */
  async sendConfirmed(input: InviteInput): Promise<InviteResult> {
    const customer = await this.sendOne("customer", input);
    try {
      await this.sendOne("shop", input);
    } catch (error) {
      this.deps.log.error("sending the shop's notice failed unexpectedly", { code: input.booking.code, error });
    }
    return customer;
  }

  /**
   * Who the calendar invites to every booking next to the customer: OWNER_CALENDAR_EMAIL, the account of the owner's phone calendar, so
   * the booking reaches the owner's phone whether or not the customer gave an e-mail address (see ownerInvitees).
   */
  ownerGuests(shop: ShopInfo): Array<{ email: string }> {
    return ownerInvitees(shop, this.deps.config.invites.ownerEmails, this.deps.ownerEmail?.()).map((email) => ({ email }));
  }

  private recipientsFor(kind: InviteKind, input: InviteInput): Array<{ email: string; name?: string }> {
    const seen = new Set<string>();
    const out: Array<{ email: string; name?: string }> = [];
    const add = (email: string | undefined, name?: string): void => {
      const value = email?.trim();
      if (!value || !isEmail(value) || seen.has(value.toLowerCase())) return;
      seen.add(value.toLowerCase());
      out.push({ email: value, name });
    };
    if (kind === "customer") add(input.guest.email, input.guest.name);
    else {
      for (const address of [...input.shop.notifyEmails, ...this.deps.config.mail.copyTo]) add(address);
      if (out.length === 0) add(this.deps.ownerEmail?.()); // nobody named: the owner of the bridge gets it
    }
    return out;
  }

  private async sendOne(kind: InviteKind, input: InviteInput): Promise<InviteResult> {
    const { ledger, mailer, log, config } = this.deps;
    const { booking } = input;
    const recipients = this.recipientsFor(kind, input);
    if (recipients.length === 0) {
      ledger.skip(booking.code, kind, kind === "customer" ? "no e-mail address was given" : "no shop address configured", this.now());
      return { state: "skipped", recipients: [], ...(kind === "customer" ? { reason: "no_email" as const } : {}), message: kind === "customer" ? "No e-mail address was given, so no calendar invite was sent." : undefined };
    }

    const claim = ledger.claim(booking.code, kind, this.now());
    if (claim.outcome === "busy") return this.settled(booking.code, kind);
    if (claim.outcome === "done") {
      const row = claim.row;
      return { state: row.state === "sent" ? "sent" : "skipped", recipients: row.recipients ? row.recipients.split(", ") : [], message: row.state === "skipped" ? (row.error ?? undefined) : undefined };
    }

    const masked = recipients.map((r) => maskEmail(r.email));
    if (kind === "customer" && input.invited) {
      // Google Calendar sent the invitation when the event was created: there is nothing for us to send, only to record.
      ledger.finish(booking.code, kind, { state: "sent", recipients: masked }, this.now());
      log.info("customer invited by the calendar", { code: booking.code });
      return { state: "sent", recipients: masked, mode: "calendar" };
    }
    try {
      let file: string | undefined;
      // The shop's calendar already holds the booking. Where the transport can attach a file, the owner also gets the booking as booking.ics
      // (under Google's UID for that event) to add to a phone calendar that does not show the shop's calendar.
      const calendarFileUid = kind === "shop" && this.deps.calendarIsLive && mailer.carriesCalendarFile?.() ? googleEventUid(calendarEventId(input.shop.id, booking.code)) : undefined;
      for (const recipient of recipients) {
        const context = { config, now: this.now() };
        const mail =
          kind === "customer"
            ? composeCustomerInvite(booking, recipient, context)
            : composeShopNotice({ shop: input.shop, service: input.service, booking, guest: input.guest, attachInvite: !this.deps.calendarIsLive, ...(calendarFileUid ? { calendarFileUid } : {}) }, recipient, context);
        const receipt = await mailer.send(mail);
        file ??= receipt.file;
      }
      ledger.finish(booking.code, kind, { state: "sent", recipients: masked }, this.now());
      log.info("booking e-mail sent", { kind, code: booking.code, transport: mailer.mode, recipients: recipients.length });
      return { state: "sent", recipients: masked, file, mode: mailer.mode };
    } catch (error) {
      const message = explainMailError(error);
      ledger.finish(booking.code, kind, { state: "failed", error: message }, this.now());
      log.warn("booking e-mail failed", { kind, code: booking.code, transport: mailer.mode, error: message });
      return { state: "failed", recipients: masked, message, mode: mailer.mode };
    }
  }
}
