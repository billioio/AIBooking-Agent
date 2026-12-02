// The shapes the web page and the server exchange (types only: the browser bundle imports them without pulling in server code).
import type { Lang } from "../core/types";
import type { InviteResult } from "../mail/service";

export type Brain = "llm" | "guided";

export interface StarterView {
  title: string;
  text: string;
  /** An information card: its text is shown, and tapping it sends nothing. */
  info?: boolean;
}

export interface ShopView {
  id: string;
  /** The name in the session's language. */
  name: string;
  /** The name in each language (English falls back to the main name), so the header can follow a language switch. */
  names: Record<Lang, string>;
  tagline?: string;
  /** The tagline in each language (English falls back to the main tagline). */
  taglines?: Record<Lang, string>;
  address?: string;
  phone?: string;
  language: Lang;
  services: Array<{ id: string; name: string; durationMinutes: number; price?: string }>;
  /** One emoji or character for the round avatar. */
  avatar: string;
  /** "#rrggbb": the accent colour of the page. */
  themeColor?: string;
  /** The first-screen cards in each language, so the page can follow a language switch without asking the server. */
  starters: Record<Lang, StarterView[]>;
  /** "週二至週日 10:00–20:00；週一公休" in each language. */
  hours: Record<Lang, string>;
}

export interface SessionStart {
  sessionId: string;
  text: string;
  suggestions: string[];
  brain: Brain;
  lang: Lang;
  shop: ShopView;
  /** True when bookings are not written to a real Google Calendar (no credentials configured): the page says so. */
  demo: boolean;
  notice?: string;
}

export interface ProposalView {
  id: string;
  shopName: string;
  serviceName: string;
  durationMinutes: number;
  price?: string;
  address: string;
  phone: string;
  timezone: string;
  date: string;
  dateLabel: string;
  time: string;
  timeLabel: string;
  endLabel: string;
  /** The shop's time zone ("GMT+8"), only when the customer's own time zone is a different one. */
  zone?: string;
  locked?: { name: string; phone: string; email?: string };
}

export interface BookingView {
  code: string;
  shopName: string;
  serviceName: string;
  durationMinutes: number;
  price?: string;
  address: string;
  phone: string;
  date: string;
  dateLabel: string;
  time: string;
  timeLabel: string;
  endLabel: string;
  zone?: string;
  timezone: string;
  googleUrl: string;
  icsUrl: string;
  mapUrl: string;
}

export interface TurnResult {
  text: string;
  suggestions: string[];
  proposal?: ProposalView;
  brain: Brain;
  /** A short system remark shown apart from the assistant's answer (for example "switched to guided mode"). */
  notice?: string;
}

export type ConfirmResult =
  | { ok: true; booking: BookingView; invite: InviteResult; text: string }
  | {
      ok: false;
      code: string;
      message: string;
      field?: "name" | "phone" | "email";
      /** fix: edit the details and try again; retry: send the identical request again; closed: the card is gone; expired: the chat is gone. */
      next: "fix" | "retry" | "closed" | "expired";
      suggestions?: string[];
    };
