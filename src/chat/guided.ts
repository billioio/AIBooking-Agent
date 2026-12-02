// Guided booking without an AI model: a small dialogue that reads what it can from each message (service, date, time), asks for the
// next missing piece and offers tap-able answers. Same shop calendar, same confirmation card as the AI mode.
import { dateProblem, DAY_PARTS, inWindow, nearestSlots, spread, type DayPart, type DaySlots } from "../core/availability";
import { describeHours, serviceName, servicePrice, shopName } from "../core/shops";
import { addDays, formatClock, formatDate } from "../core/time";
import type { Lang, ServiceInfo, ShopInfo } from "../core/types";
import { findService, type BookingService } from "../booking/service";
import { messages } from "./messages";
import { toTraditional } from "./chinese";
import { isChangeIntent, isEarliestIntent, isGreeting, isMenuIntent, isResetIntent, matchService, parseDate, parseDayPart, parseTime, parseWeekend, resolveTime, timeCandidates, type ParsedTime, type Weekend } from "./parse";
import { buildProposal, dayChips, dayOptionsText, type Proposal } from "./proposals";

export interface GuidedState {
  serviceId?: string;
  date?: string;
  time?: string;
  /** A time the customer mentioned before the date was known. */
  wanted?: ParsedTime;
  awaiting?: "service" | "date" | "time";
  /** The customer asked for the soonest free time and has not named a day. */
  earliest?: boolean;
  /** The customer asked for a weekend. */
  weekend?: Weekend;
  /** "afternoon" and the like: narrows the soonest-time and weekend answers. */
  part?: DayPart;
}

export interface GuidedContext {
  shop: ShopInfo;
  booking: BookingService;
  lang: Lang;
  now: () => Date;
}

export interface GuidedReply {
  text: string;
  suggestions: string[];
  proposal?: Proposal;
}

export const greetingFor = (shop: ShopInfo, lang: Lang): string =>
  messages[lang].greeting(
    shopName(shop, lang),
    shop.services.map((s) => ({ name: serviceName(s, lang), durationMinutes: s.durationMinutes, price: servicePrice(s, lang) })),
  );

export const serviceChips = (shop: ShopInfo, lang: Lang): string[] => shop.services.map((s) => serviceName(s, lang));

/** The first few days the shop is open, as tap targets: "今天", "明天", then "12/5（週六）". */
export function dateChips(shop: ShopInfo, booking: BookingService, lang: Lang, max = 6): string[] {
  const today = booking.today(shop);
  const M = messages[lang];
  const chips: string[] = [];
  for (let offset = 0; offset <= 14 && chips.length < max; offset += 1) {
    const date = addDays(today, offset);
    if (dateProblem(shop, date, today)) continue;
    chips.push(offset === 0 ? M.chips.today : offset === 1 ? M.chips.tomorrow : formatDate(date, lang));
  }
  return chips;
}

const isChip = (text: string, key: "otherTime" | "otherDay" | "startOver"): boolean => messages["zh-TW"].chips[key] === text || messages.en.chips[key] === text;
const OTHER_TIME = /^(?:(?:different|another|other) times?|show other times)\b/i;
const OTHER_DAY = /^(?:different|another|other) (?:day|date)\b/i;

// "What do you offer / what does it cost / how long": answered from the shop's own list, without touching the booking in progress
// except that naming exactly one service selects it.
function menuReply(state: GuidedState, named: ServiceInfo[], ctx: GuidedContext): GuidedReply {
  const { shop, booking, lang } = ctx;
  const M = messages[lang];
  const list = named.length ? named : shop.services;
  const lines = list.map((s) => ({ name: serviceName(s, lang), durationMinutes: s.durationMinutes, price: servicePrice(s, lang) }));
  if (list.length === 1) {
    state.serviceId = list[0]!.id;
    state.time = undefined;
    state.awaiting = "date";
    return { text: M.menu(lines, named.length === 0), suggestions: dateChips(shop, booking, lang) };
  }
  state.awaiting = "service";
  return { text: M.menu(lines, named.length === 0), suggestions: list.map((s) => serviceName(s, lang)) };
}

// "What is the soonest I can come?": the earliest times of the first days that have room.
async function earliestReply(state: GuidedState, service: ServiceInfo, ctx: GuidedContext): Promise<GuidedReply> {
  const { shop, booking, lang } = ctx;
  const M = messages[lang];
  const label = serviceName(service, lang);
  const days = await booking.suggest(shop, service, booking.today(shop), { days: 2, perDay: 4, horizon: 30, earliest: true, window: state.part ? DAY_PARTS[state.part] : undefined });
  state.awaiting = "date";
  if (days.length === 0) return { text: M.earliestNone(label, shop.phone), suggestions: dateChips(shop, booking, lang) };
  return { text: M.earliest(label, service.durationMinutes, dayOptionsText(days, lang)), suggestions: dayChips(days, lang) };
}

// "Is there room this weekend afternoon?": the free times of the weekend's days, narrowed to the part of the day when one was named.
async function weekendReply(state: GuidedState, weekend: Weekend, service: ServiceInfo, ctx: GuidedContext): Promise<GuidedReply> {
  const { shop, booking, lang } = ctx;
  const M = messages[lang];
  const label = serviceName(service, lang);
  const window = state.part ? DAY_PARTS[state.part] : undefined;
  const days: DaySlots[] = [];
  for (const date of weekend.dates) {
    const free = await booking.slots(shop, service, date);
    if (!free.ok) continue;
    const slots = window ? inWindow(free.slots, window) : free.slots;
    if (slots.length) days.push({ date, slots: spread(slots, 4) });
  }
  state.awaiting = "date";
  const when = M.weekendLabel(weekend.which, state.part);
  if (days.length) return { text: M.rangeFound(label, service.durationMinutes, when, dayOptionsText(days, lang)), suggestions: dayChips(days, lang) };
  const after = addDays(weekend.dates[weekend.dates.length - 1] ?? booking.today(shop), 1);
  const next = await booking.suggest(shop, service, after, { window });
  if (next.length === 0) return { text: M.rangeNone(label, when, undefined, shop.phone), suggestions: dateChips(shop, booking, lang) };
  return { text: M.rangeNone(label, when, dayOptionsText(next, lang)), suggestions: dayChips(next, lang) };
}

export async function guidedTurn(state: GuidedState, input: string, ctx: GuidedContext): Promise<GuidedReply> {
  const { shop, booking, lang } = ctx;
  const M = messages[lang];
  // A customer may type Simplified Chinese (标准服务, 预约, 2点30分): everything below is written for the traditional forms.
  const text = toTraditional(input.trim());
  const single = shop.services.length === 1 ? shop.services[0]! : undefined;

  if (isChip(text, "startOver") || isResetIntent(text)) {
    for (const key of Object.keys(state) as Array<keyof GuidedState>) delete state[key];
    if (single) state.serviceId = single.id;
    state.awaiting = single ? "date" : "service";
    return { text: single ? M.askDate(serviceName(single, lang)) : M.restart, suggestions: single ? dateChips(shop, booking, lang) : serviceChips(shop, lang) };
  }
  if (isChip(text, "otherTime") || OTHER_TIME.test(text)) {
    state.time = undefined;
    state.awaiting = "time";
  } else if (isChip(text, "otherDay") || OTHER_DAY.test(text)) {
    state.date = undefined;
    state.time = undefined;
    state.earliest = false;
    state.weekend = undefined;
    state.part = undefined;
    state.awaiting = "date";
  } else if (isChangeIntent(text)) {
    return { text: M.cannotChange(shop.phone), suggestions: [] };
  }

  // What did the message ask for?
  const today = booking.today(shop);
  const dateInText = parseDate(text, today);
  const clockInText = parseTime(text, state.awaiting === "time");
  // A shop with one service has nothing to choose: its words are not looked for, whatever the customer names is that service.
  const named = single ? [] : matchService(text, shop.services);
  const asksEarliest = isEarliestIntent(text);
  const weekend = parseWeekend(text, today);
  const part = clockInText ? undefined : parseDayPart(text);

  // A plain question about services, prices or durations is answered first and starts nothing.
  if (isMenuIntent(text) && !dateInText && !clockInText && !weekend && !asksEarliest) return menuReply(state, named, ctx);

  if (dateInText) {
    state.earliest = false;
    state.weekend = undefined;
    state.part = undefined;
  } else {
    if (asksEarliest) {
      state.earliest = true;
      state.weekend = undefined;
    }
    if (weekend) {
      state.weekend = weekend;
      state.earliest = false;
    }
    if (asksEarliest || weekend) {
      state.date = undefined;
      state.time = undefined;
      state.part = part;
    } else if (part && (state.earliest || state.weekend)) state.part = part;
  }

  // Which service?
  if (single) state.serviceId = single.id;
  if (named.length === 1) {
    if (state.serviceId !== named[0]!.id) {
      state.serviceId = named[0]!.id;
      state.time = undefined;
    }
  } else if (named.length > 1) {
    state.serviceId = undefined;
    state.awaiting = "service";
    const names = named.map((s) => serviceName(s, lang));
    return { text: M.chooseOneService(names), suggestions: names };
  }
  const service = findService(shop, state.serviceId);

  // What else did the message say?
  if (dateInText) state.date = dateInText;
  const wanted = clockInText ?? state.wanted;
  state.wanted = undefined;

  if (!service) {
    state.awaiting = "service";
    state.wanted = wanted;
    const lost = text.length > 1 && !isGreeting(text) && !dateInText && !wanted && !asksEarliest && !weekend && !part;
    return { text: `${lost ? `${M.serviceNotRecognized}${lang === "zh-TW" ? "" : " "}` : ""}${M.askService}`, suggestions: serviceChips(shop, lang) };
  }
  const label = serviceName(service, lang);

  if (!state.date) {
    if (state.weekend) return weekendReply(state, state.weekend, service, ctx);
    if (state.earliest) return earliestReply(state, service, ctx);
    state.awaiting = "date";
    state.wanted = wanted;
    return { text: M.askDate(label), suggestions: dateChips(shop, booking, lang) };
  }

  const dateLabel = formatDate(state.date, lang);
  const free = await booking.slots(shop, service, state.date);
  if (!free.ok) {
    const problem = free.problem;
    state.date = undefined;
    state.awaiting = "date";
    state.wanted = wanted;
    return { text: M.dateProblem(problem, dateLabel, describeHours(shop, lang), problem.code === "too_far" ? formatDate(problem.last, lang) : undefined), suggestions: dateChips(shop, booking, lang) };
  }

  const preferred = wanted ? timeCandidates(wanted)[0] : undefined;
  if (free.slots.length === 0) {
    const next = await booking.suggest(shop, service, addDays(state.date, 1), { preferred });
    state.date = undefined;
    state.time = undefined;
    state.awaiting = "date";
    state.wanted = wanted;
    if (next.length === 0) return { text: M.dayFullNone(dateLabel, shop.phone), suggestions: dateChips(shop, booking, lang) };
    return { text: M.dayFull(dateLabel, dayOptionsText(next, lang)), suggestions: dayChips(next, lang) };
  }

  if (wanted) {
    const resolved = resolveTime(wanted, free.slots);
    if (resolved) state.time = resolved;
    else {
      const guess = timeCandidates(wanted)[0]!;
      const near = nearestSlots(free.slots, guess, 4).map((t) => formatClock(t, lang));
      state.time = undefined;
      state.awaiting = "time";
      return { text: M.timeTaken(formatClock(guess, lang), dateLabel, near), suggestions: near };
    }
  }
  if (!state.time || !free.slots.includes(state.time)) {
    state.time = undefined;
    state.awaiting = "time";
    return { text: M.askTime(label, dateLabel, service.durationMinutes), suggestions: spread(free.slots, 8).map((t) => formatClock(t, lang)) };
  }

  const built = await buildProposal(booking, shop, service, state.date, state.time, ctx.now().getTime());
  if (!built.ok) {
    const time = state.time;
    state.time = undefined;
    state.awaiting = "time";
    if (built.reason === "taken") {
      const near = built.slots.map((t) => formatClock(t, lang));
      return { text: near.length ? M.timeTaken(formatClock(time, lang), dateLabel, near) : M.dayFull(dateLabel, dayOptionsText(built.next, lang)), suggestions: near.length ? near : dayChips(built.next, lang) };
    }
    state.date = undefined;
    state.awaiting = "date";
    return { text: M.askDate(label), suggestions: dateChips(shop, booking, lang) };
  }
  state.awaiting = undefined;
  state.earliest = false;
  state.weekend = undefined;
  state.part = undefined;
  return { text: M.proposalReady(label, dateLabel, formatClock(state.time, lang), service.durationMinutes), suggestions: [], proposal: built.proposal };
}
