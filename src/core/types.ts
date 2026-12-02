// Domain types shared by the shop configuration, the availability engine, the chat, the calendar and the e-mail code.

export type Lang = "zh-TW" | "en";
export const isLang = (value: unknown): value is Lang => value === "zh-TW" || value === "en";

/** One bookable service of a shop, for example a 60-minute session. */
export interface ServiceInfo {
  id: string;
  name: string;
  nameEn?: string;
  durationMinutes: number;
  /** Free text shown to the customer, for example "NT$ 800". */
  price?: string;
  /** The same for English-speaking customers ("NT$ 2,400+"); without it `price` is shown. */
  priceEn?: string;
  description?: string;
  /** Other words customers use for it ("標準方案", "standard"): read by the guided mode and shown to the AI. */
  aliases: string[];
}

/** Minutes after midnight; close > open. */
export interface OpenRange {
  open: number;
  close: number;
}

/** A fixed busy block in the demo calendar, relative to today (0 = today, 1 = tomorrow ...). */
export interface DemoBusyRule {
  dayOffset: number;
  from: string;
  to: string;
}

/**
 * A card on the chat's first screen: its title and a line of text. Tapping it sends the text as the customer's message, unless it is
 * an information card, which only shows the text. An information card of a shop with one service may leave the text out: it then
 * shows that service's name, minutes and price, so the card can never disagree with the service.
 */
export interface StarterConfig {
  title: string;
  titleEn?: string;
  text?: string;
  textEn?: string;
  info?: boolean;
}

export interface ShopInfo {
  /** URL slug: the shop's link is /s/<id>. */
  id: string;
  name: string;
  nameEn?: string;
  tagline?: string;
  taglineEn?: string;
  /** One emoji (or character) in the round avatar of the chat page; without it the first character of the name. */
  avatar?: string;
  /** Accent colour of the chat page, "#rrggbb". */
  themeColor?: string;
  /** The cards on the chat's first screen (at most 4). Without them the cards are made from the services. */
  starters?: StarterConfig[];
  language: Lang;
  timezone: string;
  phone?: string;
  address?: string;
  /** Digits of the shop's country calling code ("886"): added when a customer types a local number such as 0912 345 678. */
  countryCode?: string;
  logoUrl?: string;
  /** Opening ranges by weekday, index 0 = Sunday. An empty list means closed. */
  hours: OpenRange[][];
  /** YYYY-MM-DD dates the shop is closed. */
  closedDates: string[];
  services: ServiceInfo[];
  /** Bookable start times are multiples of this many minutes after opening. */
  slotStepMinutes: number;
  /** Free time kept before and after every appointment. */
  bufferMinutes: number;
  minNoticeMinutes: number;
  /** Customers can book up to this many days ahead. */
  maxAdvanceDays: number;
  /** Google Calendar id ("primary" or "xxx@group.calendar.google.com"). */
  calendarId: string;
  /** Addresses that receive a copy of every booking. */
  notifyEmails: string[];
  demoBusy: DemoBusyRule[];
}

/** Milliseconds since the epoch; end is exclusive. */
export interface Interval {
  start: number;
  end: number;
}

/** A confirmed booking in the shop's local time. */
export interface BookingDetails {
  code: string;
  shopId: string;
  shopName: string;
  shopPhone?: string;
  address?: string;
  timezone: string;
  serviceId: string;
  serviceName: string;
  durationMinutes: number;
  price?: string;
  /** YYYY-MM-DD, shop local time */
  date: string;
  /** HH:MM, shop local time */
  time: string;
  /** Language of the customer's chat: used for the invite e-mail and the calendar entry they receive. */
  lang: Lang;
}

export interface Guest {
  name: string;
  phone?: string;
  email?: string;
}
