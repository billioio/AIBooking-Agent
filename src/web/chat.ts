// The booking chat (plain DOM, no framework). Everything the server says is inserted as text nodes, never as HTML.
import type { BookingView, ConfirmResult, ProposalView, SessionStart, ShopView, TurnResult } from "../chat/views";
import { isLang, type Lang } from "../core/types";
import type { InviteResult } from "../mail/service";
import { UI } from "./i18n";

// ---------- tiny DOM helpers ----------

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | EventListener | undefined>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(name.slice(2), value);
    else el.setAttribute(name, value === true ? "" : value);
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const safeHref = (url: string): string => (/^(https:\/\/|\/api\/|tel:\+?\d+$)/.test(url) ? url : "#");

// ---------- state ----------

type Entry =
  | { kind: "user"; text: string }
  | { kind: "bot"; text: string; notice?: string }
  | { kind: "proposal"; proposal: ProposalView }
  | { kind: "booking"; booking: BookingView; invite: InviteResult };

interface Profile {
  name: string;
  phone: string;
  email: string;
}

// One shop per link: /s/<slug>. Everything remembered on this device is kept per shop, except the customer's own details and language.
const slug = /^\/s\/([a-z0-9-]+)/.exec(location.pathname)?.[1] ?? "";
const KEY = {
  session: `tb.${slug}.session`,
  transcript: `tb.${slug}.transcript`,
  shop: `tb.${slug}.shop`,
  demo: `tb.${slug}.demo`,
  profile: "tb.profile",
  code: "tb.code",
  lang: "tb.lang",
};
const read = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode or full storage: the chat still works, it just won't survive a reload
  }
};

// The page language: ?lang=, then the customer's own choice, then their phone's language; otherwise the server's page language.
function chooseLanguage(): Lang {
  const asked = new URLSearchParams(location.search).get("lang");
  if (isLang(asked)) return asked;
  const stored = read<string>(KEY.lang, "");
  if (isLang(stored)) return stored;
  const phone = (navigator.language || "").toLowerCase();
  if (phone.startsWith("zh")) return "zh-TW";
  if (phone.startsWith("en")) return "en";
  return isLang(document.documentElement.lang) ? document.documentElement.lang : "zh-TW";
}

// The server writes the shop into the page, so the first screen is complete before the chat has asked for anything. It also beats the
// copy remembered from an earlier visit, which may be out of date (the shop's cards and services can change between visits).
function shopInPage(): ShopView | undefined {
  try {
    const raw = document.body.dataset.shop;
    return raw ? (JSON.parse(raw) as ShopView) : undefined;
  } catch {
    return undefined;
  }
}

let lang = chooseLanguage();
let sessionId = read<string>(KEY.session, "");
let accessCode = read<string>(KEY.code, "");
let transcript = read<Entry[]>(KEY.transcript, []);
let shop = shopInPage() ?? read<ShopView | undefined>(KEY.shop, undefined);
let demo = read<boolean>(KEY.demo, false);
let busy = false;
const S = () => UI[lang];

const logEl = $("log");
const chipsEl = $("chips");
const input = $<HTMLTextAreaElement>("input");
const sendButton = $<HTMLButtonElement>("send");
const composer = $<HTMLFormElement>("composer");
const bannerEl = $("banner");
const demoEl = $("demo");
const gateForm = $<HTMLFormElement>("gate");
const appEl = $("app");
const heroEl = $("hero");
const startersEl = $("starters");
const drawerEl = $("drawer");
const scrimEl = $("scrim");
const menuButton = $<HTMLButtonElement>("menu-button");

// ---------- server calls ----------

async function api<T>(path: string, body: unknown): Promise<{ status: number; data: T }> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(accessCode ? { authorization: `Bearer ${accessCode}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T;
  return { status: response.status, data };
}

// ---------- page chrome ----------

// The shop's accent colour; text on it is white on dark colours and near-black on light ones.
function applyTheme(color?: string): void {
  const root = document.documentElement;
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) {
    root.style.removeProperty("--brand");
    root.style.removeProperty("--on-brand");
    return;
  }
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  root.style.setProperty("--brand", color);
  root.style.setProperty("--on-brand", 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.4 ? "#1a1a1a" : "#ffffff");
}

// A shop with one service has nothing to choose: its page asks for a date and a time only.
const oneService = (): boolean => shop?.services.length === 1;

// "一對一服務・60 分鐘・NT$ 800": on a narrow screen the line breaks between its parts, never inside one ("NT$" apart from "800").
const inParts = (text: string): Child[] => text.split(/(\s*[・·]\s*)/).map((part, index) => (index % 2 ? part : h("span", { class: "part" }, part)));

// A name remembered from an earlier booking on this device: "John Smith" greets as "John", a Chinese name stays whole.
function rememberedName(): string | undefined {
  const name = read<Partial<Profile>>(KEY.profile, {}).name?.trim();
  if (!name) return undefined;
  return /^[\x20-\x7e]+$/.test(name) ? name.split(/\s+/)[0] : name;
}

// The first screen: avatar, greeting, the shop's cards and its tagline. It goes away with the first message.
function renderHero(): void {
  const show = transcript.length === 0 && gateForm.hidden;
  heroEl.hidden = !show;
  appEl.classList.toggle("chatting", !show);
  if (!show) return;
  const t = S();
  const words = oneService() ? t.oneService : t;
  $("hero-title").textContent = words.heroTitle(rememberedName());
  $("hero-intro").textContent = words.heroIntro(shop?.names[lang] ?? $("drawer-shop").textContent ?? "");
  const cards = shop?.starters?.[lang] ?? [];
  // An information card (a service and its price) is shown, not tapped; the other cards send their text as the customer's message.
  startersEl.replaceChildren(
    ...cards.map((card, index) => {
      const look = index === 0 ? "starter primary" : "starter";
      if (card.info) return h("div", { class: `${look} info` }, h("strong", {}, card.title), h("span", {}, ...inParts(card.text)));
      return h("button", { type: "button", class: look, onclick: () => void submit(card.text) }, h("strong", {}, card.title), h("span", {}, card.text));
    }),
  );
  const tagline = shop?.taglines?.[lang] ?? shop?.tagline;
  $("hero-tagline").hidden = !tagline;
  $("hero-tagline-text").textContent = tagline ?? "";
}

function renderShopInfo(): void {
  const t = S();
  const panel = $("shop-info");
  if (!shop) return panel.replaceChildren();
  const row = (label: string, value: Child): HTMLElement => h("div", {}, h("dt", {}, label), h("dd", {}, value));
  const hours = shop.hours?.[lang];
  const nodes: Node[] = [
    h(
      "dl",
      {},
      shop.address ? row(t.drawer.address, shop.address) : null,
      shop.phone ? row(t.drawer.phone, h("a", { href: safeHref(`tel:${shop.phone.replace(/[^\d+]/g, "")}`) }, shop.phone)) : null,
      hours ? row(t.drawer.hours, hours) : null,
    ),
  ];
  if (shop.address) nodes.push(h("p", {}, h("a", { href: safeHref(`https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: shop.address })}`), target: "_blank", rel: "noopener noreferrer" }, t.drawer.map)));
  panel.replaceChildren(...nodes);
}

function applyLanguage(): void {
  const t = S();
  document.documentElement.lang = t.htmlLang;
  input.placeholder = oneService() ? t.oneService.placeholder : t.placeholder;
  $("input-label").textContent = t.message;
  sendButton.setAttribute("aria-label", t.send);
  logEl.setAttribute("aria-label", t.conversation);
  chipsEl.setAttribute("aria-label", t.quickReplies);
  $("gate-label").textContent = t.gate.label;
  $("gate-submit").textContent = t.gate.unlock;
  $("product").textContent = t.product;
  $("drawer-product").textContent = t.product;
  menuButton.setAttribute("aria-label", t.menu);
  drawerEl.setAttribute("aria-label", t.menu);
  $("drawer-close").setAttribute("aria-label", t.close);
  $("disclaimer").textContent = t.disclaimer;
  $("drawer-new").textContent = t.newChat;
  $("drawer-services").textContent = t.drawer.services;
  $("drawer-info").textContent = t.drawer.info;
  $("drawer-lang").textContent = t.switchTo;
  $("drawer-privacy").textContent = t.drawer.privacy;
  $("privacy-text").textContent = t.drawer.privacyText;
  demoEl.hidden = !demo;
  demoEl.textContent = demo ? t.demo : "";
  if (shop) {
    const name = shop.names[lang];
    $("drawer-shop").textContent = name;
    document.title = `${name}｜${t.product}`;
    const avatar = shop.avatar ?? (Array.from(name)[0] ?? "約");
    for (const id of ["logo", "hero-avatar", "drawer-avatar"]) $(id).textContent = avatar;
    applyTheme(shop.themeColor);
    renderShopInfo();
  }
  renderHero();
}

function setDrawer(open: boolean): void {
  drawerEl.classList.toggle("open", open);
  drawerEl.setAttribute("aria-hidden", String(!open));
  scrimEl.hidden = !open;
  menuButton.setAttribute("aria-expanded", String(open));
  appEl.inert = open;
  if (open) $("drawer-close").focus();
  else menuButton.focus();
}

function togglePanel(button: HTMLElement, panel: HTMLElement): void {
  const open = panel.hidden;
  panel.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
}

// ---------- transcript ----------

const save = (): void => write(KEY.transcript, transcript.slice(-80));
const scrollDown = (): void => {
  logEl.scrollTop = logEl.scrollHeight;
};

function setChips(options: string[]): void {
  chipsEl.replaceChildren(...options.map((label) => h("button", { type: "button", class: "chip", onclick: () => void submit(label) }, label)));
}

function showBanner(message: string | null): void {
  bannerEl.hidden = !message;
  bannerEl.textContent = message ?? "";
}

// A card that has served its purpose (booked, dismissed, replaced, refused) leaves the chat; what happened stays in the messages.
function dropProposals(): void {
  for (const card of logEl.querySelectorAll(".card.proposal")) card.closest(".msg")?.remove();
  transcript = transcript.filter((entry) => entry.kind !== "proposal");
  save();
}

function bookingCard(booking: BookingView, invite: InviteResult): HTMLElement {
  const t = S();
  const line = h("p", { class: `invite ${invite.state}` }, t.invite(invite));
  const resend = h(
    "button",
    {
      type: "button",
      class: "btn",
      onclick: async () => {
        resend.disabled = true;
        try {
          const { data } = await api<InviteResult>(`/api/bookings/${encodeURIComponent(booking.code)}/resend`, { sessionId });
          if ("state" in data) {
            line.className = `invite ${data.state}`;
            line.textContent = S().invite(data);
            if (data.state === "sent") resend.remove();
          }
        } finally {
          resend.disabled = false;
        }
      },
    },
    t.booked.resend,
  );
  const actions = h(
    "div",
    { class: "actions" },
    booking.googleUrl ? h("a", { class: "btn primary", href: safeHref(booking.googleUrl), target: "_blank", rel: "noopener noreferrer" }, t.booked.google) : null,
    h("a", { class: "btn", href: safeHref(booking.icsUrl) }, t.booked.ics),
    booking.address ? h("a", { class: "btn", href: safeHref(booking.mapUrl), target: "_blank", rel: "noopener noreferrer" }, t.booked.directions) : null,
    booking.phone ? h("a", { class: "btn", href: safeHref(`tel:${booking.phone.replace(/[^\d+]/g, "")}`) }, t.booked.call) : null,
    invite.state === "failed" ? resend : null,
  );
  return h(
    "section",
    { class: "card booking" },
    h("div", { class: "badge" }, `${t.booked.badge} · ${booking.code}`),
    h("h3", {}, booking.shopName),
    h("p", {}, t.summary(booking)),
    booking.price ? h("p", { class: "muted" }, booking.price) : null,
    booking.address ? h("p", { class: "muted" }, booking.address) : null,
    line,
    actions,
  );
}

function proposalCard(proposal: ProposalView): HTMLElement {
  const t = S();
  const profile = read<Partial<Profile>>(KEY.profile, {});
  const locked = proposal.locked;
  const field = (name: keyof Profile, label: string, attrs: Attrs): HTMLElement =>
    h("label", {}, h("span", {}, label), h("input", { name, value: locked?.[name] ?? profile[name] ?? "", readonly: Boolean(locked), ...attrs }));
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const submitButton = h("button", { type: "submit", class: "btn primary" }, locked ? t.proposal.confirmAgain : t.proposal.confirm);
  const remember = h("input", { type: "checkbox", name: "remember", checked: true });
  const fields = h(
    "fieldset",
    {},
    field("name", t.proposal.name, { autocomplete: "name", required: true, maxlength: "80" }),
    field("phone", t.proposal.phone, { type: "tel", autocomplete: "tel", placeholder: t.proposal.phonePlaceholder, required: true, inputmode: "tel" }),
    field("email", t.proposal.email, { type: "email", autocomplete: "email", placeholder: t.proposal.emailPlaceholder, inputmode: "email" }),
    locked ? null : h("label", { class: "check" }, remember, h("span", {}, t.proposal.remember)),
  );
  const form = h("form", { novalidate: true }, fields, h("p", { class: "privacy" }, t.proposal.privacy), error, h("div", { class: "actions" }, submitButton, h("button", { type: "button", class: "btn ghost", "data-dismiss": true }, t.proposal.notNow)));
  const card = h(
    "section",
    { class: "card proposal" },
    h("h3", {}, t.proposal.title),
    h(
      "dl",
      { class: "facts" },
      h("div", {}, h("dt", {}, t.proposal.shop), h("dd", {}, proposal.shopName)),
      h("div", {}, h("dt", {}, t.proposal.service), h("dd", {}, `${proposal.serviceName}（${t.minutes(proposal.durationMinutes)}）`)),
      h(
        "div",
        {},
        h("dt", {}, t.proposal.when),
        h("dd", {}, `${proposal.dateLabel} · ${proposal.timeLabel}–${proposal.endLabel}${proposal.zone ? ` ${proposal.zone}` : ""}`, proposal.zone ? h("small", {}, ` ${t.proposal.localTime}`) : null),
      ),
      proposal.price ? h("div", {}, h("dt", {}, t.proposal.price), h("dd", {}, proposal.price)) : null,
      proposal.address ? h("div", {}, h("dt", {}, t.proposal.where), h("dd", {}, proposal.address)) : null,
    ),
    form,
  );

  const showError = (message: string, name?: string): void => {
    error.textContent = message;
    error.hidden = false;
    if (name) form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.focus();
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      const data = new FormData(form);
      const guest = { name: String(data.get("name") ?? ""), phone: String(data.get("phone") ?? ""), email: String(data.get("email") ?? "") };
      error.hidden = true;
      fields.disabled = true;
      submitButton.disabled = true;
      submitButton.textContent = S().proposal.booking;
      try {
        const { status, data: result } = await api<ConfirmResult>(`/api/proposals/${encodeURIComponent(proposal.id)}/confirm`, { sessionId, lang, ...guest });
        if (status === 401) return needCode();
        if (status === 429) {
          fields.disabled = false;
          submitButton.disabled = false;
          submitButton.textContent = S().proposal.confirm;
          return showError(S().tooManyBookings);
        }
        if (result.ok) {
          if (remember.checked) write(KEY.profile, guest);
          else localStorage.removeItem(KEY.profile);
          dropProposals();
          addEntry({ kind: "bot", text: result.text });
          addEntry({ kind: "booking", booking: result.booking, invite: result.invite });
          setChips([]);
          return;
        }
        fields.disabled = false;
        submitButton.disabled = false;
        submitButton.textContent = S().proposal.confirm;
        if (result.next === "fix") showError(result.message, result.field);
        else if (result.next === "retry") {
          for (const el of form.querySelectorAll<HTMLInputElement>("input[type=text], input:not([type]), input[type=tel], input[type=email]")) el.readOnly = true;
          submitButton.textContent = S().proposal.confirmAgain;
          showError(result.message);
        } else if (result.next === "expired") {
          await newSession(S().expired);
        } else {
          dropProposals();
          addEntry({ kind: "bot", text: result.message });
          setChips(result.suggestions ?? []);
        }
      } catch {
        fields.disabled = false;
        submitButton.disabled = false;
        submitButton.textContent = locked ? S().proposal.confirmAgain : S().proposal.confirm;
        showError(S().proposal.retryOffline);
      }
    })();
  });
  form.querySelector("[data-dismiss]")?.addEventListener("click", () => {
    void (async () => {
      const { data } = await api<{ ok: boolean; text: string; suggestions: string[] }>(`/api/proposals/${encodeURIComponent(proposal.id)}/dismiss`, { sessionId });
      dropProposals();
      if (data.ok) {
        addEntry({ kind: "bot", text: data.text });
        setChips(data.suggestions);
      }
    })();
  });
  return card;
}

// Everything in the conversation goes; the first screen (the hero) stays where it is.
function clearLog(): void {
  for (const el of Array.from(logEl.children)) if (el !== heroEl) el.remove();
}

function render(entry: Entry): void {
  heroEl.hidden = true;
  appEl.classList.add("chatting");
  switch (entry.kind) {
    case "user":
      logEl.append(h("div", { class: "msg user" }, h("div", { class: "bubble" }, entry.text)));
      break;
    case "bot":
      logEl.append(h("div", { class: "msg bot" }, entry.notice ? h("div", { class: "notice" }, entry.notice) : null, h("div", { class: "bubble" }, entry.text)));
      break;
    case "proposal":
      logEl.append(h("div", { class: "msg bot wide" }, proposalCard(entry.proposal)));
      break;
    case "booking":
      logEl.append(h("div", { class: "msg bot wide" }, bookingCard(entry.booking, entry.invite)));
      break;
  }
  scrollDown();
}

function addEntry(entry: Entry): void {
  if (entry.kind === "proposal") dropProposals();
  transcript.push(entry);
  save();
  render(entry);
}

function showTyping(): HTMLElement {
  const typing = h("div", { class: "msg bot typing", "aria-label": S().typing }, h("div", { class: "bubble" }, h("span"), h("span"), h("span")));
  logEl.append(typing);
  scrollDown();
  return typing;
}

// ---------- flows ----------

function setBusy(value: boolean): void {
  busy = value;
  sendButton.disabled = value || !input.value.trim();
  input.disabled = value;
}

function needCode(error?: string): void {
  gateForm.hidden = false;
  composer.hidden = true;
  renderHero();
  const message = $("gate-error");
  message.textContent = error ?? "";
  message.hidden = !error;
  $("gate-code").focus();
}

// One chat is opened at a time. A message sent while the first screen is still waiting for its chat joins that request: a second chat
// would replace the first one when it arrived, and take the message with it.
let opening: Promise<void> | undefined;
function newSession(notice?: string): Promise<void> {
  if (!opening) {
    opening = openSession(notice).finally(() => {
      opening = undefined;
    });
  }
  return opening;
}

async function openSession(notice?: string): Promise<void> {
  const { status, data } = await api<SessionStart & { error?: string }>("/api/sessions", { shop: slug, lang, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (status === 401) {
    const hadCode = Boolean(accessCode);
    accessCode = "";
    localStorage.removeItem(KEY.code);
    return needCode(hadCode ? S().gate.wrong : undefined);
  }
  if (status === 404 || status === 429 || !data.sessionId) {
    addEntry({ kind: "bot", text: status === 404 ? S().unknownShop : status === 429 ? S().tooFast : S().cannotStart });
    return;
  }
  sessionId = data.sessionId;
  write(KEY.session, sessionId);
  shop = data.shop;
  demo = data.demo;
  write(KEY.shop, shop);
  write(KEY.demo, demo);
  transcript = [];
  clearLog();
  applyLanguage();
  if (notice) addEntry({ kind: "bot", text: notice });
  setChips([]);
  showBanner(data.notice ?? null);
}

async function submit(text: string): Promise<void> {
  const message = text.trim();
  if (busy || !message) return;
  setBusy(true);
  input.value = "";
  input.style.height = "";
  setChips([]);
  if (!sessionId) await newSession();
  addEntry({ kind: "user", text: message });
  const typing = showTyping();
  try {
    let { status, data } = await api<TurnResult & { error?: string }>("/api/chat", { sessionId, message, lang });
    if (status === 404) {
      await newSession(S().expired);
      addEntry({ kind: "user", text: message });
      ({ status, data } = await api<TurnResult & { error?: string }>("/api/chat", { sessionId, message, lang }));
    }
    typing.remove();
    if (status === 401) {
      input.value = message;
      return needCode();
    }
    if (status === 429) addEntry({ kind: "bot", text: S().tooFast });
    else if (status !== 200 || !data.text) addEntry({ kind: "bot", text: S().serverError });
    else {
      addEntry({ kind: "bot", text: data.text, notice: data.notice });
      if (data.proposal) addEntry({ kind: "proposal", proposal: data.proposal });
      setChips(data.suggestions ?? []);
    }
  } catch {
    typing.remove();
    addEntry({ kind: "bot", text: S().offline });
  } finally {
    setBusy(false);
    if (!composer.hidden) input.focus();
  }
}

async function init(): Promise<void> {
  applyLanguage();
  if (sessionId && transcript.length) {
    for (const entry of transcript) render(entry);
    return;
  }
  await newSession();
}

// ---------- wiring ----------

function startNewChat(): void {
  if (busy) return;
  sessionId = "";
  transcript = [];
  write(KEY.transcript, []);
  void newSession();
}

function toggleLanguage(): void {
  lang = lang === "zh-TW" ? "en" : "zh-TW";
  write(KEY.lang, lang);
  applyLanguage();
  clearLog();
  for (const entry of transcript) render(entry);
}

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void submit(input.value);
});
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!sendButton.disabled) composer.requestSubmit();
  }
});
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  sendButton.disabled = busy || !input.value.trim();
});

menuButton.addEventListener("click", () => setDrawer(true));
$("drawer-close").addEventListener("click", () => setDrawer(false));
scrimEl.addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && drawerEl.classList.contains("open")) setDrawer(false);
});
$("drawer-new").addEventListener("click", () => {
  setDrawer(false);
  startNewChat();
});
$("drawer-services").addEventListener("click", () => {
  setDrawer(false);
  void submit(S().servicesQuestion);
});
$("drawer-info").addEventListener("click", () => togglePanel($("drawer-info"), $("shop-info")));
$("drawer-privacy").addEventListener("click", () => togglePanel($("drawer-privacy"), $("privacy-text")));
$("drawer-lang").addEventListener("click", toggleLanguage);

gateForm.addEventListener("submit", (event) => {
  event.preventDefault();
  accessCode = $<HTMLInputElement>("gate-code").value.trim();
  write(KEY.code, accessCode);
  gateForm.hidden = true;
  composer.hidden = false;
  clearLog();
  transcript = [];
  sessionId = "";
  void init();
});

void init();
