// The tools the AI model may call. None of them accepts or returns personal data: the customer's name, phone and e-mail are typed
// into the confirmation card and go straight to the booking, never through the model.
import { DAY_PARTS, inWindow, isDayPart, nearestSlots, type DaySlots } from "../core/availability";
import type { Logger } from "../core/log";
import { describeHours, serviceName } from "../core/shops";
import { addDays, isValidDate, parseHm, weekdayName } from "../core/time";
import type { Lang, ServiceInfo, ShopInfo } from "../core/types";
import { CalendarUnavailableError, findService, type BookingService } from "../booking/service";
import type { ToolSpec } from "./llm";
import { buildProposal, type Proposal } from "./proposals";

export interface TurnState {
  proposal?: Proposal;
  /** The last availability the model looked at this turn: lets the app offer the times as tap targets. */
  availability?: { serviceId: string; date: string; slots: string[] };
  /** Free times on later days the model looked at this turn. */
  suggestions?: DaySlots[];
}

export interface ToolContext {
  shop: ShopInfo;
  booking: BookingService;
  lang: Lang;
  now: () => Date;
  turn: TurnState;
  log?: Logger;
}

const PART_OF_DAY = {
  type: "string",
  enum: ["morning", "noon", "afternoon", "evening"],
  description: "Optional: only times in this part of the day (morning: before 12:00, noon: 11:00-14:00, afternoon: 12:00-18:00, evening: from 18:00). Use it for \"this afternoon\", \"in the evening\" and the like.",
};

// Plain schemas only (no additionalProperties, $ref, ...): Gemini's OpenAI-compatible endpoint has rejected such keywords. The handlers below check every argument themselves.
export const TOOL_SPECS: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description:
        "List the free start times of one service on one date, from the shop's Google Calendar, opening hours and the service's duration. Call this before offering times to the customer (it is not needed before propose_booking, which checks the calendar itself). If the day is full or closed it also returns the next days that have free times.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string", description: "The id of the service, from the service list." },
          date: { type: "string", description: "YYYY-MM-DD, in the shop's time zone." },
          preferred_time: { type: "string", description: "Optional HH:MM (24-hour) the customer asked for; the result then also lists the nearest free times." },
          part_of_day: PART_OF_DAY,
        },
        required: ["service_id", "date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "suggest_slots",
      description: "Find the next free times across the coming days. Use it when the customer has no fixed date (\"any time next week\", \"the earliest possible\") or wants other days.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string" },
          from_date: { type: "string", description: "Optional YYYY-MM-DD to start looking from (default: today)." },
          preferred_time: { type: "string", description: "Optional HH:MM (24-hour): prefer times close to it." },
          part_of_day: PART_OF_DAY,
          earliest_first: { type: "boolean", description: "True for \"the earliest / soonest\": list the earliest times of each day instead of spreading them over the day." },
        },
        required: ["service_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_booking",
      description:
        "Show the customer a confirmation card for one time. Call it as soon as the customer has agreed on service, date and time: it checks the calendar itself, so check_availability first is not needed. If the time is not free it shows no card and returns the nearest free times to offer instead. The customer confirms on the card; nothing is booked until then.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD, in the shop's time zone." },
          time: { type: "string", description: "HH:MM (24-hour), one of the times returned by check_availability." },
        },
        required: ["service_id", "date", "time"],
      },
    },
  },
];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const dayView = (day: DaySlots) => ({ date: day.date, weekday: weekdayName(day.date), times: day.slots });

function problemResult(shop: ShopInfo, problem: { code: string; last?: string }): Record<string, unknown> {
  const messages: Record<string, string> = {
    invalid: "The date must be a real calendar date written as YYYY-MM-DD.",
    past: "That date has already passed.",
    too_far: `The shop takes bookings up to ${shop.maxAdvanceDays} days ahead (until ${problem.last}).`,
    closed: "The shop is closed or not taking bookings that day.",
  };
  return { error: `date_${problem.code}`, message: messages[problem.code], opening_hours: describeHours(shop, "en") };
}

function unknownService(shop: ShopInfo, id: string | undefined): Record<string, unknown> {
  return { error: "unknown_service", message: `There is no service with id "${id ?? ""}".`, valid_service_ids: shop.services.map((s) => s.id) };
}

// A shop with one service has nothing to choose: whatever id the model passes, or leaves out, it is that service.
const pickService = (shop: ShopInfo, id: string | undefined): ServiceInfo | undefined => (shop.services.length === 1 ? shop.services[0] : findService(shop, id));

const serviceView = (service: ServiceInfo, lang: Lang) => ({ id: service.id, name: serviceName(service, lang), duration_minutes: service.durationMinutes });

async function checkAvailability(args: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown>> {
  const service = pickService(ctx.shop, str(args.service_id));
  if (!service) return unknownService(ctx.shop, str(args.service_id));
  const date = str(args.date);
  if (!date) return { error: "missing_arguments", message: "date (YYYY-MM-DD) is required." };
  const free = await ctx.booking.slots(ctx.shop, service, date);
  if (!free.ok) return problemResult(ctx.shop, free.problem);
  const part = isDayPart(args.part_of_day) ? args.part_of_day : undefined;
  const open = part ? inWindow(free.slots, DAY_PARTS[part]) : free.slots;
  ctx.turn.availability = { serviceId: service.id, date, slots: open };
  const preferred = str(args.preferred_time);
  const result: Record<string, unknown> = {
    service: serviceView(service, ctx.lang),
    date,
    weekday: weekdayName(date),
    ...(part ? { part_of_day: part } : {}),
    open_times: open,
  };
  if (part && open.length === 0 && free.slots.length) {
    result.message = `No free time in the ${part}.`;
    result.open_times_other_parts_of_day = free.slots;
  }
  if (preferred && parseHm(preferred) !== null && open.length) result.nearest_to_preferred = nearestSlots(open, preferred, 4);
  if (free.slots.length === 0) {
    const next = await ctx.booking.suggest(ctx.shop, service, addDays(date, 1), { preferred });
    ctx.turn.suggestions = next;
    result.message = "No free time on this day.";
    result.next_available = next.map(dayView);
  }
  return result;
}

async function suggestSlots(args: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown>> {
  const service = pickService(ctx.shop, str(args.service_id));
  if (!service) return unknownService(ctx.shop, str(args.service_id));
  const from = str(args.from_date) ?? ctx.booking.today(ctx.shop);
  if (!isValidDate(from)) return { error: "date_invalid", message: "from_date must be a real calendar date written as YYYY-MM-DD." };
  const preferred = str(args.preferred_time);
  const part = isDayPart(args.part_of_day) ? args.part_of_day : undefined;
  const days = await ctx.booking.suggest(ctx.shop, service, from, {
    preferred: preferred && parseHm(preferred) !== null ? preferred : undefined,
    ...(part ? { window: DAY_PARTS[part] } : {}),
    ...(args.earliest_first === true ? { earliest: true, perDay: 4, horizon: 30 } : {}),
  });
  ctx.turn.suggestions = days;
  return { service: serviceView(service, ctx.lang), from_date: from, ...(part ? { part_of_day: part } : {}), days: days.map(dayView), ...(days.length ? {} : { message: "No free time was found in the coming days." }) };
}

async function proposeBooking(args: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown>> {
  const service = pickService(ctx.shop, str(args.service_id));
  if (!service) return unknownService(ctx.shop, str(args.service_id));
  const date = str(args.date);
  const time = str(args.time);
  if (!date || !time) return { error: "missing_arguments", message: "date (YYYY-MM-DD) and time (HH:MM) are required." };
  const built = await buildProposal(ctx.booking, ctx.shop, service, date, time, ctx.now().getTime());
  if (built.ok) {
    ctx.turn.proposal = built.proposal;
    return {
      status: "awaiting_customer_confirmation",
      card: { service: serviceView(service, ctx.lang), date, weekday: weekdayName(date), time },
      next: "A confirmation card is now on the customer's screen. Tell them to check it and tap Confirm. Do not say the booking is made yet.",
    };
  }
  if (built.reason === "date") return problemResult(ctx.shop, built.problem);
  if (built.reason === "invalid_time") return { error: "invalid_time", message: "The time must be written as HH:MM (24-hour clock)." };
  // The nearest free times of that day become tap targets; when the whole day is full, the next days do.
  if (built.slots.length) ctx.turn.availability = { serviceId: service.id, date, slots: built.slots };
  else ctx.turn.suggestions = built.next;
  return { error: "not_available", message: "That time is not free.", nearest_open_times: built.slots, next_available: built.next.map(dayView) };
}

export async function executeTool(name: string, rawArguments: string, ctx: ToolContext): Promise<Record<string, unknown>> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArguments.trim() ? JSON.parse(rawArguments) : {};
    if (!isRecord(parsed)) throw new Error("not an object");
    args = parsed;
  } catch {
    return { error: "invalid_arguments", message: "The arguments must be one JSON object." };
  }
  try {
    switch (name) {
      case "check_availability":
        return await checkAvailability(args, ctx);
      case "suggest_slots":
        return await suggestSlots(args, ctx);
      case "propose_booking":
        return await proposeBooking(args, ctx);
      default:
        return { error: "unknown_tool", message: `There is no tool called ${name}.` };
    }
  } catch (error) {
    if (error instanceof CalendarUnavailableError) {
      return { error: "calendar_unavailable", message: "The shop's calendar cannot be read right now. Apologise, and suggest trying again in a minute or calling the shop." };
    }
    ctx.log?.error("tool failed", { tool: name, error });
    return { error: "tool_failed", message: "That lookup failed unexpectedly." };
  }
}
