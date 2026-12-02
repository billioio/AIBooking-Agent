// Proposals: a booking the assistant has lined up and the customer still has to confirm. Shared by the AI tools and the guided mode.
import { nearestSlots, type DateProblem, type DaySlots } from "../core/availability";
import { addDays, formatClock, formatDate, parseHm } from "../core/time";
import type { Lang, ServiceInfo, ShopInfo } from "../core/types";
import { newId } from "../core/util";
import type { BookingService } from "../booking/service";

export const PROPOSAL_TTL_MS = 15 * 60_000;

export interface Proposal {
  id: string;
  shopId: string;
  serviceId: string;
  date: string;
  time: string;
  expiresAt: number;
  /** Set once an attempt had an unknown outcome: the details can no longer change, so a retry can never book twice. */
  locked?: { name: string; phone: string; email?: string };
}

export type ProposeResult =
  | { ok: true; proposal: Proposal }
  | { ok: false; reason: "date"; problem: DateProblem }
  | { ok: false; reason: "invalid_time" }
  | { ok: false; reason: "taken"; slots: string[]; next: DaySlots[] };

/** Checks the request against the live calendar and, if the time is free, builds the proposal (the caller stores it). */
export async function buildProposal(booking: BookingService, shop: ShopInfo, service: ServiceInfo, date: string, time: string, nowMs: number): Promise<ProposeResult> {
  if (parseHm(time) === null) return { ok: false, reason: "invalid_time" };
  const free = await booking.slots(shop, service, date);
  if (!free.ok) return { ok: false, reason: "date", problem: free.problem };
  if (!free.slots.includes(time)) {
    const next = free.slots.length ? [] : await booking.suggest(shop, service, addDays(date, 1), { preferred: time });
    return { ok: false, reason: "taken", slots: nearestSlots(free.slots, time, 4), next };
  }
  return { ok: true, proposal: { id: newId("prp", 12), shopId: shop.id, serviceId: service.id, date, time, expiresAt: nowMs + PROPOSAL_TTL_MS } };
}

/** "12/5（週五）14:00、17:30；12/6（週六）10:00" */
export function dayOptionsText(days: DaySlots[], lang: Lang): string {
  return days.map((d) => `${formatDate(d.date, lang)} ${d.slots.map((t) => formatClock(t, lang)).join(lang === "zh-TW" ? "、" : ", ")}`).join(lang === "zh-TW" ? "；" : "; ");
}

/** One tap target per suggested time: "12/5（週五） 14:00". Tapping sends this text back, and the parser reads date and time from it. */
export function dayChips(days: DaySlots[], lang: Lang, max = 8): string[] {
  return days.flatMap((d) => d.slots.map((t) => `${formatDate(d.date, lang)} ${formatClock(t, lang)}`)).slice(0, max);
}
