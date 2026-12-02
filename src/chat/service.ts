// The conversation engine: sessions bound to one shop, the AI (or guided) brain, the confirmation card, and the confirm step that
// writes the booking to the shop's calendar and sends the invite. The model never sees the customer's contact details: they arrive
// with the Confirm tap.
import { endTime, googleCalendarUrl, icsDownloadUrl, mapUrl } from "../calendar/event";
import { nearestSlots, spread } from "../core/availability";
import { isEmail, type Config } from "../core/config";
import type { Logger } from "../core/log";
import { describeHours, serviceName, servicePrice, shopName, shopTagline } from "../core/shops";
import { addToHm, formatClock, formatDate, isValidTimeZone, zoneAbbreviation } from "../core/time";
import { isLang, type BookingDetails, type Guest, type Lang, type ServiceInfo, type ShopInfo } from "../core/types";
import { cleanName, newId, normalizePhone } from "../core/util";
import { CalendarUnavailableError, findService, type BookingService } from "../booking/service";
import type { InviteResult, InviteService } from "../mail/service";
import { RateLimiter } from "../server/security";
import { dateChips, greetingFor, guidedTurn, serviceChips, type GuidedState } from "./guided";
import { LlmError, type ChatMessage, type LlmClient } from "./llm";
import { messages } from "./messages";
import { dayChips, type Proposal } from "./proposals";
import { systemPrompt } from "./prompt";
import { starterCards } from "./starters";
import { executeTool, TOOL_SPECS, type TurnState } from "./tools";
import type { Brain, BookingView, ConfirmResult, ProposalView, SessionStart, ShopView, TurnResult } from "./views";

const SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_SESSIONS = 500;
const MAX_TOOL_ROUNDS = 6;
const MAX_HISTORY_TURNS = 16;
const MAX_INPUT_CHARS = 800;
const MAX_TURNS_PER_CHAT = 60;
const INVITE_WAIT_MS = 8000;
const DAY_MS = 86_400_000;
// After the AI service has failed once, chats are answered in guided mode for this long before the AI is tried again.
const AI_PAUSE_MS = 60_000;

export interface ChatDeps {
  config: Config;
  shops: ShopInfo[];
  booking: BookingService;
  llm: LlmClient | null;
  invites: InviteService;
  signingSecret: string;
  log: Logger;
  now?: () => Date;
}

interface BookedEntry {
  details: BookingDetails;
  guest: Guest;
  service: ServiceInfo;
  /** The calendar already invited the customer by e-mail. */
  invited: boolean;
}

interface Session {
  id: string;
  shop: ShopInfo;
  lang: Lang;
  lastSeen: number;
  brain: Brain;
  history: ChatMessage[];
  guided: GuidedState;
  proposal?: Proposal;
  bookings: Map<string, BookedEntry>;
  timeZone: string;
  turns: number;
  queue: Promise<unknown>;
}

const defaultTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function trimHistory(history: ChatMessage[]): void {
  const userTurns = history.flatMap((m, i) => (m.role === "user" ? [i] : []));
  if (userTurns.length > MAX_HISTORY_TURNS) history.splice(0, userTurns[userTurns.length - MAX_HISTORY_TURNS]);
}

export function shopView(shop: ShopInfo, lang: Lang): ShopView {
  const tagline = shopTagline(shop, lang);
  return {
    id: shop.id,
    name: shopName(shop, lang),
    names: { "zh-TW": shopName(shop, "zh-TW"), en: shopName(shop, "en") },
    ...(tagline ? { tagline, taglines: { "zh-TW": shopTagline(shop, "zh-TW") ?? tagline, en: shopTagline(shop, "en") ?? tagline } } : {}),
    ...(shop.address ? { address: shop.address } : {}),
    ...(shop.phone ? { phone: shop.phone } : {}),
    language: shop.language,
    services: shop.services.map((s) => ({ id: s.id, name: serviceName(s, lang), durationMinutes: s.durationMinutes, ...(servicePrice(s, lang) ? { price: servicePrice(s, lang)! } : {}) })),
    avatar: shop.avatar ?? Array.from(shop.name)[0] ?? "約",
    ...(shop.themeColor ? { themeColor: shop.themeColor } : {}),
    starters: { "zh-TW": starterCards(shop, "zh-TW"), en: starterCards(shop, "en") },
    hours: { "zh-TW": describeHours(shop, "zh-TW"), en: describeHours(shop, "en") },
  };
}

export class ChatService {
  private readonly sessions = new Map<string, Session>();
  private readonly emailLimiter: RateLimiter;
  private readonly llmLimiter: RateLimiter;
  private llmCapLogged = "";
  private aiPausedUntil = 0;

  constructor(private readonly deps: ChatDeps) {
    this.emailLimiter = new RateLimiter(deps.config.rateLimit.bookingsPerEmailPerDay, DAY_MS);
    this.llmLimiter = new RateLimiter(deps.config.llm.maxTurnsPerDay, DAY_MS);
  }

  get brain(): Brain {
    return this.deps.llm ? "llm" : "guided";
  }

  shop(id: string): ShopInfo | undefined {
    return this.deps.shops.find((s) => s.id === id);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private prune(): void {
    const cutoff = this.now().getTime() - SESSION_TTL_MS;
    for (const [id, session] of this.sessions) if (session.lastSeen < cutoff) this.sessions.delete(id);
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private get(id: string): Session | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (this.now().getTime() - session.lastSeen > SESSION_TTL_MS) {
      this.sessions.delete(id);
      return undefined;
    }
    session.lastSeen = this.now().getTime();
    return session;
  }

  // One request at a time per chat, so a double tap can never run two turns (or two bookings) side by side.
  private serialized<T>(session: Session, task: () => Promise<T>): Promise<T> {
    const run = session.queue.then(task, task);
    session.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  hasSession(id: string): boolean {
    return this.get(id) !== undefined;
  }

  async createSession(shopId: string, options: { timeZone?: string; lang?: Lang } = {}): Promise<SessionStart | { error: "unknown_shop" }> {
    const shop = this.shop(shopId);
    if (!shop) return { error: "unknown_shop" };
    this.prune();
    const lang = options.lang ?? shop.language;
    const session: Session = {
      id: newId("ses", 18),
      shop,
      lang,
      lastSeen: this.now().getTime(),
      brain: this.brain,
      history: [],
      guided: {},
      bookings: new Map(),
      timeZone: options.timeZone && isValidTimeZone(options.timeZone) ? options.timeZone : defaultTimeZone(),
      turns: 0,
      queue: Promise.resolve(),
    };
    if (shop.services.length === 1) session.guided.serviceId = shop.services[0]!.id;
    this.sessions.set(session.id, session);
    const ping = await this.deps.booking.ping(shop).catch(() => ({ ok: false, detail: "" }));
    return {
      sessionId: session.id,
      text: greetingFor(shop, lang),
      suggestions: shop.services.length === 1 ? dateChips(shop, this.deps.booking, lang) : serviceChips(shop, lang),
      brain: session.brain,
      lang,
      shop: shopView(shop, lang),
      demo: this.deps.booking.kind === "demo",
      ...(ping.ok ? {} : { notice: messages[lang].calendarDown(shop.phone) }),
    };
  }

  // ---------- a chat message ----------

  async message(sessionId: string, input: string, lang?: Lang): Promise<TurnResult | { error: "session_expired" }> {
    const session = this.get(sessionId);
    if (!session) return { error: "session_expired" };
    if (lang && isLang(lang)) session.lang = lang;
    const text = input.trim().slice(0, MAX_INPUT_CHARS);
    return this.serialized(session, async () => {
      const M = messages[session.lang];
      session.turns += 1;
      if (session.turns > MAX_TURNS_PER_CHAT) return { text: M.tooManyTurns, suggestions: [], brain: session.brain };
      const started = Date.now();
      let result: TurnResult;
      try {
        if (session.brain === "llm" && this.deps.llm && this.aiReady()) {
          const mark = session.history.length;
          try {
            result = await this.llmTurn(session, this.deps.llm, text);
          } catch (error) {
            if (!(error instanceof LlmError)) throw error;
            session.history.length = mark; // the half-finished AI turn is forgotten: the guided answer takes its place
            this.pauseAi(error);
            result = { ...(await this.guidedReply(session, text)), notice: M.aiDown };
            this.rememberGuided(session, text, result.text);
          }
        } else {
          result = await this.guidedReply(session, text);
          this.rememberGuided(session, text, result.text);
        }
      } catch (error) {
        if (!(error instanceof CalendarUnavailableError)) throw error;
        result = { text: M.calendarDown(session.shop.phone), suggestions: [], brain: session.brain };
      }
      this.deps.log.info("chat turn", { session: session.id.slice(0, 8), shop: session.shop.id, brain: result.brain, proposal: Boolean(result.proposal), ms: Date.now() - started });
      return result;
    });
  }

  private ctx(session: Session) {
    return { shop: session.shop, booking: this.deps.booking, lang: session.lang, now: () => this.now() };
  }

  // The AI model costs money (or free-tier quota) per message and the link is public: past the daily cap the chat carries on in
  // guided mode, without any notice to the customer, until the window has moved on.
  private llmBudgetLeft(): boolean {
    if (this.llmLimiter.check("all", this.now().getTime()) === 0) return true;
    const day = this.now().toISOString().slice(0, 10);
    if (this.llmCapLogged !== day) {
      this.llmCapLogged = day;
      this.deps.log.warn("the daily limit of AI answers is used up: chats continue in guided mode (LLM_MAX_TURNS_PER_DAY)", { limit: this.deps.config.llm.maxTurnsPerDay });
    }
    return false;
  }

  // The pause comes first so that a message answered in guided mode does not use up one of the day's AI answers.
  private aiReady(): boolean {
    return this.now().getTime() >= this.aiPausedUntil && this.llmBudgetLeft();
  }

  // One failed call means the AI service is overloaded or down. For a minute every chat is answered in guided mode at once, instead of
  // each customer waiting for a call that is likely to fail as well.
  private pauseAi(error: LlmError): void {
    this.aiPausedUntil = this.now().getTime() + AI_PAUSE_MS;
    this.deps.log.warn("AI service failed: guided mode for the next minute", { error: error.message });
  }

  // Keeps the AI's picture of the conversation complete: it will know what was said, and answered, while it was not asked.
  private rememberGuided(session: Session, text: string, answer: string): void {
    if (!this.deps.llm || session.brain !== "llm") return;
    session.history.push({ role: "user", content: text }, { role: "assistant", content: answer });
    trimHistory(session.history);
  }

  private async guidedReply(session: Session, text: string): Promise<TurnResult> {
    const reply = await guidedTurn(session.guided, text, this.ctx(session));
    if (reply.proposal) session.proposal = reply.proposal;
    return { text: reply.text, suggestions: reply.suggestions, ...(reply.proposal ? { proposal: this.proposalView(session, reply.proposal) } : {}), brain: "guided" };
  }

  private async llmTurn(session: Session, llm: LlmClient, text: string): Promise<TurnResult> {
    const M = messages[session.lang];
    session.history.push({ role: "user", content: text });
    trimHistory(session.history);
    const turn: TurnState = {};
    const toolContext = { ...this.ctx(session), turn, log: this.deps.log };
    // One customer message may take the model several calls; together they get this long, then the message is answered in guided mode.
    const signal = AbortSignal.timeout(this.deps.config.llm.turnTimeoutMs);
    let answer: string | undefined;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const reply = await llm.complete([{ role: "system", content: systemPrompt(session.shop, this.now(), session.lang) }, ...session.history], TOOL_SPECS, { signal });
      session.history.push(reply);
      if (!reply.tool_calls?.length) {
        answer = reply.content?.trim() || undefined;
        break;
      }
      for (const call of reply.tool_calls) {
        const result = await executeTool(call.function.name, call.function.arguments, toolContext);
        session.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
      if (turn.proposal) {
        // The confirmation card is on the screen and the customer's next step is to tap Confirm: one more model call only to word the
        // sentence above the card would just make them wait.
        const card = this.proposalView(session, turn.proposal);
        answer = M.proposalReady(card.serviceName, card.dateLabel, card.timeLabel, card.durationMinutes);
        session.history.push({ role: "assistant", content: answer });
        break;
      }
    }
    if (turn.proposal) session.proposal = turn.proposal;
    const suggestions = turn.proposal ? [] : turn.suggestions?.length ? dayChips(turn.suggestions, session.lang) : turn.availability ? spread(turn.availability.slots, 6).map((t) => formatClock(t, session.lang)) : [];
    return { text: answer ?? (turn.proposal ? M.fallbackProposal : M.fallbackLost), suggestions, ...(turn.proposal ? { proposal: this.proposalView(session, turn.proposal) } : {}), brain: "llm" };
  }

  // ---------- views ----------

  private zoneIfDifferent(session: Session, details: { timezone: string; date: string; time: string }): string | undefined {
    return session.timeZone === details.timezone ? undefined : zoneAbbreviation(details.timezone, details.date, details.time);
  }

  private proposalView(session: Session, proposal: Proposal): ProposalView {
    const { shop, lang } = session;
    const service = findService(shop, proposal.serviceId)!;
    const zone = this.zoneIfDifferent(session, { timezone: shop.timezone, date: proposal.date, time: proposal.time });
    return {
      id: proposal.id,
      shopName: shopName(shop, lang),
      serviceName: serviceName(service, lang),
      durationMinutes: service.durationMinutes,
      ...(servicePrice(service, lang) ? { price: servicePrice(service, lang)! } : {}),
      address: shop.address ?? "",
      phone: shop.phone ?? "",
      timezone: shop.timezone,
      date: proposal.date,
      dateLabel: formatDate(proposal.date, lang),
      time: proposal.time,
      timeLabel: formatClock(proposal.time, lang),
      endLabel: formatClock(addToHm(proposal.time, service.durationMinutes), lang),
      ...(zone ? { zone } : {}),
      ...(proposal.locked ? { locked: proposal.locked } : {}),
    };
  }

  private bookingView(session: Session, details: BookingDetails): BookingView {
    const { signingSecret } = this.deps;
    let googleUrl = "";
    try {
      googleUrl = googleCalendarUrl(details);
    } catch {
      // a time the calendar cannot express: the booking itself is fine, only this button is left out
    }
    const zone = this.zoneIfDifferent(session, details);
    return {
      code: details.code,
      shopName: details.shopName,
      serviceName: details.serviceName,
      durationMinutes: details.durationMinutes,
      ...(details.price ? { price: details.price } : {}),
      address: details.address ?? "",
      phone: details.shopPhone ?? "",
      date: details.date,
      dateLabel: formatDate(details.date, details.lang),
      time: details.time,
      timeLabel: formatClock(details.time, details.lang),
      endLabel: formatClock(endTime(details), details.lang),
      ...(zone ? { zone } : {}),
      timezone: details.timezone,
      googleUrl,
      // Relative on purpose: it opens on whatever address the phone used to reach this page.
      icsUrl: icsDownloadUrl("", signingSecret, details),
      mapUrl: mapUrl(details),
    };
  }

  // ---------- the confirmation card ----------

  private validateGuest(session: Session, input: { name?: unknown; phone?: unknown; email?: unknown }): { ok: true; guest: Guest & { phone: string } } | { ok: false; field: "name" | "phone" | "email"; message: string } {
    const M = messages[session.lang];
    const name = cleanName(typeof input.name === "string" ? input.name : "");
    if (name.length < 2 || name.length > 80) return { ok: false, field: "name", message: M.invalidName };
    const phone = normalizePhone(typeof input.phone === "string" ? input.phone : "", session.shop.countryCode ?? this.deps.config.defaultPhoneCountryCode);
    if (!phone) return { ok: false, field: "phone", message: M.invalidPhone };
    const email = typeof input.email === "string" ? input.email.trim() : "";
    if (email && !isEmail(email)) return { ok: false, field: "email", message: M.invalidEmail };
    return { ok: true, guest: { name, phone, ...(email ? { email } : {}) } };
  }

  // Never throws: the booking is already in the calendar by now, so a problem with the e-mail must not turn into an error for the customer.
  private async sendInvite(entry: BookedEntry, shop: ShopInfo): Promise<InviteResult> {
    const task = this.deps.invites.sendConfirmed({ booking: entry.details, shop, service: entry.service, guest: entry.guest, invited: entry.invited }).catch((error: unknown): InviteResult => {
      this.deps.log.error("sending the invite failed unexpectedly", { code: entry.details.code, error });
      return { state: "failed", recipients: [], message: "an unexpected error" };
    });
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<InviteResult>((resolve) => {
      timer = setTimeout(() => resolve({ state: "sending", recipients: [] }), INVITE_WAIT_MS);
    });
    try {
      return await Promise.race([task, slow]); // a slow send keeps going in the background
    } finally {
      clearTimeout(timer);
    }
  }

  private inviteText(lang: Lang, invite: InviteResult): string {
    const reason = lang === "zh-TW" ? "郵件服務暫時無法使用" : "the mail service is unavailable";
    return messages[lang].invite(invite.state, invite.mode, invite.recipients, invite.state === "failed" ? reason : undefined);
  }

  async confirm(sessionId: string, proposalId: string, input: { name?: unknown; phone?: unknown; email?: unknown }, lang?: Lang): Promise<ConfirmResult> {
    const session = this.get(sessionId);
    if (!session) return { ok: false, code: "session_expired", message: messages["zh-TW"].sessionExpired, next: "expired" };
    if (lang && isLang(lang)) session.lang = lang;
    return this.serialized(session, async (): Promise<ConfirmResult> => {
      const { shop, lang } = session;
      const M = messages[lang];
      const proposal = session.proposal;
      if (!proposal || proposal.id !== proposalId) return { ok: false, code: "proposal_not_found", message: M.proposalGone, next: "closed" };
      if (this.now().getTime() > proposal.expiresAt) {
        session.proposal = undefined;
        return { ok: false, code: "proposal_expired", message: M.proposalExpired, next: "closed" };
      }
      const service = findService(shop, proposal.serviceId);
      if (!service) return { ok: false, code: "proposal_not_found", message: M.proposalGone, next: "closed" };

      let guest: Guest & { phone: string };
      if (proposal.locked) guest = proposal.locked;
      else {
        const checked = this.validateGuest(session, input);
        if (!checked.ok) return { ok: false, code: "invalid_input", message: checked.message, field: checked.field, next: "fix" };
        guest = checked.guest;
        if (guest.email && this.emailLimiter.check(guest.email.toLowerCase()) > 0) return { ok: false, code: "too_many_bookings", message: M.tooManyBookings, field: "email", next: "fix" };
      }

      const result = await this.deps.booking.book({ shop, service, date: proposal.date, time: proposal.time, guest, proposalId: proposal.id, lang, ownerGuests: this.deps.invites.ownerGuests(shop) });
      if (!result.ok) {
        this.deps.log.warn("booking not made", { shop: shop.id, code: result.code, definite: result.definite });
        if (!result.definite) {
          // The event may or may not be in the calendar: freeze the details so that "Confirm again" repeats the identical request.
          proposal.locked = guest;
          return { ok: false, code: result.code, message: M.unknownOutcome(shop.phone), next: "retry" };
        }
        if (result.code === "calendar_unavailable") return { ok: false, code: result.code, message: M.calendarDown(shop.phone), next: "fix" };
        session.proposal = undefined;
        session.guided.time = undefined;
        session.guided.awaiting = "time";
        if (result.code === "slot_taken") return this.slotTaken(session, service, proposal);
        return { ok: false, code: result.code, message: M.calendarRejected(shop.phone), next: "closed" };
      }

      const entry: BookedEntry = { details: result.booking, guest, service, invited: result.invited };
      session.proposal = undefined;
      session.guided = shop.services.length === 1 ? { serviceId: shop.services[0]!.id } : {};
      session.bookings.set(entry.details.code, entry);

      const invite = await this.sendInvite(entry, shop);
      const booking = this.bookingView(session, entry.details);
      const text = `${M.booked(booking.serviceName, booking.dateLabel, booking.timeLabel, booking.code)}${lang === "zh-TW" ? "" : " "}${this.inviteText(lang, invite)}`;
      session.history.push({ role: "user", content: `[app] The customer tapped Confirm. Booked: ${service.id}, ${entry.details.date} ${entry.details.time}, booking code ${entry.details.code}.` });
      session.history.push({ role: "assistant", content: text });
      this.deps.log.info("booking made", { code: entry.details.code, shop: shop.id, invite: invite.state });
      return { ok: true, booking, invite, text };
    });
  }

  // The slot went to someone else between the card and the tap: say so and offer the nearest free times right away.
  private async slotTaken(session: Session, service: ServiceInfo, proposal: Proposal): Promise<ConfirmResult> {
    const { shop, lang } = session;
    const M = messages[lang];
    let suggestions: string[] = [];
    try {
      const free = await this.deps.booking.slots(shop, service, proposal.date);
      const near = free.ok ? nearestSlots(free.slots, proposal.time, 4) : [];
      suggestions = near.length ? near.map((t) => formatClock(t, lang)) : dayChips(await this.deps.booking.suggest(shop, service, proposal.date, { preferred: proposal.time }), lang);
    } catch (error) {
      if (!(error instanceof CalendarUnavailableError)) throw error;
    }
    const message = suggestions.length ? M.slotTakenSimple : M.slotTaken;
    session.history.push({ role: "user", content: `[app] The customer tapped Confirm but the time was just taken by someone else.` });
    session.history.push({ role: "assistant", content: message });
    return { ok: false, code: "slot_taken", message, next: "closed", suggestions: suggestions.length ? suggestions : [M.chips.otherTime, M.chips.otherDay] };
  }

  /** The customer closed the card: forget the proposal but keep what was agreed so far. */
  dismiss(sessionId: string, proposalId: string): { ok: boolean; text: string; suggestions: string[] } {
    const session = this.get(sessionId);
    if (!session || session.proposal?.id !== proposalId) return { ok: false, text: "", suggestions: [] };
    const M = messages[session.lang];
    const text = M.dismissed(session.shop.services.length === 1);
    session.proposal = undefined;
    session.guided.time = undefined;
    session.guided.awaiting = "time";
    session.history.push({ role: "user", content: "[app] The customer closed the confirmation card without booking." });
    session.history.push({ role: "assistant", content: text });
    return { ok: true, text, suggestions: [M.chips.otherTime, M.chips.otherDay, M.chips.startOver] };
  }

  /** Sends a failed invite again (a sent one is never sent twice). */
  async resend(sessionId: string, code: string): Promise<InviteResult | { error: "not_found" }> {
    const session = this.get(sessionId);
    const entry = session?.bookings.get(code);
    if (!session || !entry) return { error: "not_found" };
    return this.serialized(session, () => this.sendInvite(entry, session.shop));
  }
}
