// Picks the calendar and the mailer: the owner's Apps Script bridge, the shops' Google Calendar through our own credentials, or the
// in-memory demo calendar when nothing is set.
import type { Config } from "../core/config";
import { createOutboundFetch } from "../core/net";
import type { ShopInfo } from "../core/types";
import { createMailer, type Mailer } from "../mail/mailer";
import { ScriptMailer } from "../mail/script";
import { createAppsScript } from "./appsscript";
import { DemoCalendar } from "./demo";
import { createGoogleCalendar } from "./google";
import type { CalendarSource } from "./source";

export interface Backends {
  calendar: CalendarSource;
  mailer: Mailer;
  /** The Gmail address of the bridge's owner, known once the bridge has answered: the shop's notice goes there when no address is set. */
  ownerEmail: () => string | undefined;
}

// Local addresses are accepted outside production only (the configuration refuses them in production as well).
const scriptOptions = (config: Config) => ({ ...config.calendar.script!, allowLocalhost: config.env !== "production", fetch: createOutboundFetch(config.proxy) });

export function createBackends(config: Config, shops: ShopInfo[], now?: () => Date): Backends {
  const script = config.calendar.mode === "script" && config.calendar.script ? createAppsScript(scriptOptions(config)) : undefined;
  const calendar: CalendarSource = script ? script.calendar : createCalendar(config, shops, now);
  const mailer = config.mail.transport === "script" && script ? new ScriptMailer(script.client) : createMailer(config.mail);
  return { calendar, mailer, ownerEmail: () => script?.client.ownerEmail() };
}

export function createCalendar(config: Config, shops: ShopInfo[], now?: () => Date): CalendarSource {
  if (config.calendar.mode === "demo") return new DemoCalendar(shops, now);
  if (config.calendar.mode === "script" && config.calendar.script) return createAppsScript(scriptOptions(config)).calendar;
  const { serviceAccountJson, oauth, apiBase, tokenUrl, timeoutMs } = config.calendar.google;
  return createGoogleCalendar({ serviceAccountJson, oauth, apiBase, tokenUrl, timeoutMs, fetch: createOutboundFetch(config.proxy) });
}

// Mistakes in the shops file that would otherwise go unnoticed. With a service account, "primary" is the service account's own empty
// calendar: every time would look free and the bookings would land where the shop never looks.
export function calendarProblems(config: Config, shops: ShopInfo[]): string[] {
  if (config.calendar.mode !== "google" || !config.calendar.google.serviceAccountJson) return [];
  return shops
    .filter((shop) => shop.calendarId === "primary")
    .map((shop) => `${shop.id}: calendarId "primary" means the service account's own (empty) calendar. Use the shop calendar's address instead: the owner's Gmail address for their main calendar, or the Calendar ID from Google Calendar > Settings > Integrate calendar.`);
}
