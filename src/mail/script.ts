// Mail through the shop owner's Google Apps Script (google-apps-script/Code.gs): the script sends it from the owner's own Gmail with
// MailApp, over https, so it works on a host that blocks outgoing SMTP. The script only mails the owner's own address (and the
// addresses the owner lists in EXTRA_RECIPIENTS), which suits the shop's notice; a customer's invitation comes from Google Calendar.
// The notice can carry the booking as booking.ics (a plain calendar file) once the script says it can attach one (see `features`).
import { AppsScriptClient } from "../calendar/appsscript";
import type { Mailer, OutgoingMail, SendReceipt } from "./mailer";

export class ScriptMailer implements Mailer {
  readonly mode = "script" as const;

  constructor(private readonly client: AppsScriptClient) {}

  async send(mail: OutgoingMail): Promise<SendReceipt> {
    // Only a plain calendar file (PUBLISH) is attached. REQUEST and CANCEL are invitations for SMTP's own calendar part, which the script
    // cannot send: in this mode the customer's invitation comes from Google Calendar itself.
    const ics = mail.ics?.method === "PUBLISH" ? mail.ics.content : undefined;
    const params = {
      to: [mail.to],
      subject: mail.subject.replace(/[\r\n]+/g, " "),
      text: mail.text,
      ...(mail.html ? { html: mail.html } : {}),
      ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
      ...(mail.fromName ? { name: mail.fromName } : {}),
      ...(ics ? { ics } : {}),
    };
    const hide = [mail.to, mail.subject, mail.text, mail.html, mail.replyTo ?? "", mail.fromName, ics ?? ""];
    // The script reports where the e-mail goes only by the owner's address: the receipt has no message id.
    await this.client.call("sendMail", params, { unclear: "the e-mail may or may not have been sent", hide });
    return { id: "", mode: "script" };
  }

  carriesCalendarFile(): boolean {
    return this.client.supports("ics");
  }

  async verify(): Promise<void> {
    await this.client.ping();
  }

  close(): void {}
}
