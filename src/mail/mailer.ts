// Outgoing e-mail. SMTP (Gmail with an app password, or any other SMTP server) or, when no SMTP account is configured,
// a folder of .eml files you can open in any mail app: nothing leaves the machine.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTransport, type Transporter } from "nodemailer";
import { CalendarError } from "../calendar/source";
import { isLoopbackHost, type Config } from "../core/config";
import { newId } from "../core/util";

export interface OutgoingMail {
  fromName: string;
  fromEmail: string;
  to: string;
  /** Where a reply goes (the shop's notice points it at the customer). */
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  /** iCalendar content for the invite; its METHOD must match `method`. PUBLISH is a plain calendar file for the owner's phone ("add this event"). */
  ics?: { method: "REQUEST" | "CANCEL" | "PUBLISH"; content: string };
}

export interface SendReceipt {
  id: string;
  mode: "smtp" | "file" | "script";
  file?: string;
}

export interface Mailer {
  /** "script": sent by the shop owner's Google Apps Script bridge (their own Gmail), over https. */
  readonly mode: "smtp" | "file" | "script";
  send(mail: OutgoingMail): Promise<SendReceipt>;
  /**
   * True when the shop's notice should carry the booking as a calendar file (booking.ics) that this transport can attach: the Apps Script
   * bridge, once its script has said it can. Left out by the other transports: their notice never carried one.
   */
  carriesCalendarFile?(): boolean;
  /** SMTP: connects and logs in. File: checks the folder can be written. Script: asks the bridge. Throws with a readable message when it can't. */
  verify(): Promise<void>;
  close(): void;
}

const toMessage = (mail: OutgoingMail) => ({
  from: { name: mail.fromName, address: mail.fromEmail },
  to: mail.to,
  ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
  subject: mail.subject.replace(/[\r\n]+/g, " "),
  text: mail.text,
  html: mail.html,
  ...(mail.ics ? { icalEvent: { method: mail.ics.method, content: mail.ics.content, filename: "booking.ics" } } : {}),
});

export class SmtpMailer implements Mailer {
  readonly mode = "smtp" as const;
  private readonly transport: Transporter;

  constructor(options: Pick<Config["mail"], "host" | "port" | "secure" | "user" | "pass" | "timeoutMs">) {
    this.transport = createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      // Credentials must never travel in clear text: require STARTTLS unless the connection is already TLS or stays on this machine.
      requireTLS: !options.secure && !isLoopbackHost(options.host),
      auth: options.user && options.pass ? { user: options.user, pass: options.pass } : undefined,
      connectionTimeout: options.timeoutMs,
      greetingTimeout: options.timeoutMs,
      socketTimeout: options.timeoutMs,
    });
  }

  async send(mail: OutgoingMail): Promise<SendReceipt> {
    const info = await this.transport.sendMail(toMessage(mail));
    if (info.rejected?.length) throw new Error("the mail server rejected the recipient address");
    return { id: String(info.messageId ?? ""), mode: "smtp" };
  }

  async verify(): Promise<void> {
    await this.transport.verify();
  }

  close(): void {
    this.transport.close();
  }
}

export class FileMailer implements Mailer {
  readonly mode = "file" as const;
  private readonly transport = createTransport({ streamTransport: true, buffer: true, newline: "unix" });

  constructor(private readonly dir: string) {}

  async send(mail: OutgoingMail): Promise<SendReceipt> {
    const info = await this.transport.sendMail(toMessage(mail));
    if (!Buffer.isBuffer(info.message)) throw new Error("the message could not be rendered");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${newId("m", 4)}.eml`);
    writeFileSync(file, info.message, { mode: 0o600 });
    return { id: String(info.messageId ?? ""), mode: "file", file };
  }

  async verify(): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  close(): void {
    this.transport.close();
  }
}

export function createMailer(config: Config["mail"]): Mailer {
  return config.transport === "smtp" ? new SmtpMailer(config) : new FileMailer(config.outboxDir);
}

// Gmail's refusals are cryptic ("535-5.7.8 Username and Password not accepted"): say what to do about the common ones.
export function explainMailError(error: unknown): string {
  // The Apps Script bridge's own errors already say what is wrong; SMTP advice would send the operator the wrong way.
  if (error instanceof CalendarError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  if (/535|534|Invalid login|Username and Password not accepted|application-specific password/i.test(message)) {
    return "Gmail refused the login. Use an app password (Google Account > Security > 2-Step Verification > App passwords), not your normal password.";
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ESOCKET|timeout|Greeting never received/i.test(message)) {
    return "Cannot reach the mail server (a firewall may block outgoing SMTP on this network).";
  }
  return message.length > 200 ? `${message.slice(0, 200)}…` : message;
}
