// Shop configuration: who the shop is, which services it sells, when it is open and which Google Calendar holds its appointments.
// Read from a JSON file (SHOPS_FILE, default config/shops.json); without one a sample shop is used so the app runs out of the box.
import { existsSync, readFileSync } from "node:fs";
import { isEmail } from "./config";
import { formatHm, isValidDate, isValidTimeZone, parseHm } from "./time";
import { isLang, type DemoBusyRule, type Lang, type OpenRange, type ServiceInfo, type ShopInfo, type StarterConfig } from "./types";

export class ShopsError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid shop configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ShopsError";
  }
}

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const serviceName = (service: ServiceInfo, lang: Lang): string => (lang === "en" && service.nameEn ? service.nameEn : service.name);
export const servicePrice = (service: ServiceInfo, lang: Lang): string | undefined => (lang === "en" && service.priceEn ? service.priceEn : service.price);
export const shopName = (shop: ShopInfo, lang: Lang): string => (lang === "en" && shop.nameEn ? shop.nameEn : shop.name);
export const shopTagline = (shop: ShopInfo, lang: Lang): string | undefined => (lang === "en" && shop.taglineEn ? shop.taglineEn : shop.tagline);

// ---------- parsing ----------

function parseRanges(value: unknown, at: string, problems: string[]): OpenRange[] {
  if (!Array.isArray(value)) {
    problems.push(`${at} must be a list such as ["10:00-13:00", "14:00-19:00"] (an empty list = closed)`);
    return [];
  }
  const ranges: OpenRange[] = [];
  for (const item of value) {
    const match = typeof item === "string" ? /^\s*(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\s*$/.exec(item) : null;
    const open = match ? parseHm(match[1]!) : null;
    const close = match ? (match[2] === "24:00" ? 1440 : parseHm(match[2]!)) : null;
    if (open === null || close === null || close <= open) {
      problems.push(`${at} has an invalid range ${JSON.stringify(item)}: write it as "HH:MM-HH:MM" with the closing time after the opening time`);
      continue;
    }
    ranges.push({ open, close });
  }
  ranges.sort((a, b) => a.open - b.open);
  for (let i = 1; i < ranges.length; i += 1) if (ranges[i]!.open < ranges[i - 1]!.close) problems.push(`${at} has overlapping ranges`);
  return ranges;
}

function parseHours(raw: unknown, at: string, problems: string[]): OpenRange[][] {
  const hours: OpenRange[][] = Array.from({ length: 7 }, () => []);
  if (raw === undefined) {
    problems.push(`${at} is required: for example {"default": ["10:00-19:00"], "mon": []}`);
    return hours;
  }
  if (!isRecord(raw)) {
    problems.push(`${at} must be an object with the keys default, sun, mon, tue, wed, thu, fri, sat`);
    return hours;
  }
  for (const key of Object.keys(raw)) if (key !== "default" && !(DAY_KEYS as readonly string[]).includes(key)) problems.push(`${at}.${key} is not a day: use default, sun, mon, tue, wed, thu, fri or sat`);
  const fallback = raw.default !== undefined ? parseRanges(raw.default, `${at}.default`, problems) : [];
  DAY_KEYS.forEach((key, index) => {
    hours[index] = raw[key] !== undefined ? parseRanges(raw[key], `${at}.${key}`, problems) : fallback;
  });
  return hours;
}

function parseService(raw: unknown, at: string, problems: string[]): ServiceInfo | undefined {
  if (!isRecord(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  const text = (key: string, required: boolean, max = 80): string | undefined => {
    const value = raw[key];
    if (value === undefined || value === null || value === "") {
      if (required) problems.push(`${at}.${key} is required`);
      return undefined;
    }
    if (typeof value !== "string" || value.trim().length > max) {
      problems.push(`${at}.${key} must be text of at most ${max} characters`);
      return undefined;
    }
    return value.trim();
  };
  const id = text("id", true, 31);
  if (id && !/^[a-z0-9][a-z0-9_-]{0,30}$/.test(id)) problems.push(`${at}.id "${id}" may only contain lower-case letters, digits, "-" and "_"`);
  const name = text("name", true);
  const duration = raw.durationMinutes;
  if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 5 || duration > 480) problems.push(`${at}.durationMinutes must be a whole number of minutes between 5 and 480`);
  const aliases = Array.isArray(raw.aliases) ? raw.aliases : raw.aliases === undefined ? [] : null;
  if (aliases === null || aliases.some((a) => typeof a !== "string" || !a.trim() || a.length > 40)) problems.push(`${at}.aliases must be a list of short words customers use for this service`);
  if (problems.length > before || !id || !name) return undefined;
  return {
    id,
    name,
    nameEn: text("nameEn", false),
    durationMinutes: duration as number,
    price: text("price", false, 60),
    priceEn: text("priceEn", false, 60),
    description: text("description", false, 300),
    aliases: (aliases as string[]).map((a) => a.trim()),
  };
}

function parseDemoBusy(raw: unknown, at: string, problems: string[]): DemoBusyRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${at} must be a list of {"dayOffset": 1, "from": "14:00", "to": "17:00"}`);
    return [];
  }
  const rules: DemoBusyRule[] = [];
  for (const item of raw) {
    const ok = isRecord(item) && Number.isInteger(item.dayOffset) && (item.dayOffset as number) >= 0 && (item.dayOffset as number) <= 60 && typeof item.from === "string" && typeof item.to === "string";
    const from = ok ? parseHm(item.from as string) : null;
    const to = ok ? parseHm(item.to as string) : null;
    if (!ok || from === null || to === null || to <= from) problems.push(`${at} has an invalid entry ${JSON.stringify(item)}`);
    else rules.push({ dayOffset: item.dayOffset as number, from: item.from as string, to: item.to as string });
  }
  return rules;
}

function parseStarters(raw: unknown, at: string, problems: string[]): StarterConfig[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) {
    problems.push(`${at} must list 1 to 4 cards such as {"title": "最快時段", "text": "最快什麼時候可以預約？"}`);
    return undefined;
  }
  const cards: StarterConfig[] = [];
  raw.forEach((item, index) => {
    const text = (key: string, required: boolean, max: number): string | undefined => {
      const value = isRecord(item) ? item[key] : undefined;
      if (value === undefined || value === "") {
        if (required) problems.push(`${at}[${index}].${key} is required`);
        return undefined;
      }
      if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
        problems.push(`${at}[${index}].${key} must be text of at most ${max} characters`);
        return undefined;
      }
      return value.trim();
    };
    const info = isRecord(item) ? item.info : undefined;
    if (info !== undefined && typeof info !== "boolean") problems.push(`${at}[${index}].info must be true or false`);
    const title = text("title", true, 30);
    // Only an information card may leave the text out; that it then has one service to take it from is checked with the services.
    const body = text("text", info !== true, 120);
    const titleEn = text("titleEn", false, 30);
    const bodyEn = text("textEn", false, 120);
    if (title && (body || info === true)) cards.push({ title, ...(body ? { text: body } : {}), ...(titleEn ? { titleEn } : {}), ...(bodyEn ? { textEn: bodyEn } : {}), ...(info === true ? { info: true } : {}) });
  });
  return cards;
}

function parseShop(raw: unknown, at: string, problems: string[]): ShopInfo | undefined {
  if (!isRecord(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  const text = (key: string, required: boolean, max = 200): string | undefined => {
    const value = raw[key];
    if (value === undefined || value === null || value === "") {
      if (required) problems.push(`${at}.${key} is required`);
      return undefined;
    }
    if (typeof value !== "string" || value.trim().length > max) {
      problems.push(`${at}.${key} must be text of at most ${max} characters`);
      return undefined;
    }
    return value.trim();
  };
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      problems.push(`${at}.${key} must be a whole number between ${min} and ${max}`);
      return fallback;
    }
    return value;
  };

  const id = text("id", true, 40);
  if (id && !/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) problems.push(`${at}.id "${id}" is the end of the shop's link: use lower-case letters, digits and "-" (2 to 40 characters)`);
  const name = text("name", true, 80);
  const language = raw.language === undefined ? "zh-TW" : raw.language;
  if (!isLang(language)) problems.push(`${at}.language must be "zh-TW" or "en"`);
  const timezone = text("timezone", true, 64);
  if (timezone && !isValidTimeZone(timezone)) problems.push(`${at}.timezone "${timezone}" is not a time zone name such as Asia/Taipei`);
  const logoUrl = text("logoUrl", false, 300);
  if (logoUrl && !/^https:\/\/[^\s]+$/i.test(logoUrl)) problems.push(`${at}.logoUrl must be an https:// address`);
  const avatar = text("avatar", false, 16);
  if (avatar && Array.from(avatar).length > 4) problems.push(`${at}.avatar must be one emoji or at most 4 characters`);
  const themeColor = text("themeColor", false, 7);
  if (themeColor && !/^#[0-9a-f]{6}$/i.test(themeColor)) problems.push(`${at}.themeColor must be a colour written #rrggbb, for example #d6336c`);
  const starters = parseStarters(raw.starters, `${at}.starters`, problems);
  const countryRaw = text("countryCode", false, 5)?.replace(/^\+/, "");
  if (countryRaw && !/^\d{1,3}$/.test(countryRaw)) problems.push(`${at}.countryCode must be 1-3 digits such as 886`);

  const closedRaw = raw.closedDates === undefined ? [] : raw.closedDates;
  const closedDates = Array.isArray(closedRaw) ? closedRaw.filter((d): d is string => typeof d === "string") : [];
  if (!Array.isArray(closedRaw) || closedDates.length !== closedRaw.length || closedDates.some((d) => !isValidDate(d))) problems.push(`${at}.closedDates must be a list of dates written YYYY-MM-DD`);

  const notifyRaw = raw.notifyEmail ?? raw.notifyEmails;
  const notifyList = notifyRaw === undefined ? [] : Array.isArray(notifyRaw) ? notifyRaw : [notifyRaw];
  if (notifyList.some((e) => typeof e !== "string" || !isEmail(e.trim()))) problems.push(`${at}.notifyEmail must be an e-mail address (or a list of them)`);

  const servicesRaw = raw.services;
  const services: ServiceInfo[] = [];
  if (!Array.isArray(servicesRaw) || servicesRaw.length === 0 || servicesRaw.length > 30) problems.push(`${at}.services must list 1 to 30 services`);
  else {
    const seen = new Set<string>();
    servicesRaw.forEach((item, index) => {
      const service = parseService(item, `${at}.services[${index}]`, problems);
      if (!service) return;
      if (seen.has(service.id)) problems.push(`${at}.services[${index}].id "${service.id}" is used twice`);
      seen.add(service.id);
      services.push(service);
    });
  }
  const bareCard = starters?.findIndex((card) => !card.text) ?? -1;
  if (bareCard >= 0 && Array.isArray(servicesRaw) && servicesRaw.length !== 1) {
    problems.push(`${at}.starters[${bareCard}].text is required: only an "info" card of a shop with exactly one service may leave it out (it then shows that service's name, minutes and price)`);
  }

  const hours = parseHours(raw.hours, `${at}.hours`, problems);
  const slotStepMinutes = int("slotStepMinutes", 30, 5, 240);
  const bufferMinutes = int("bufferMinutes", 0, 0, 120);
  const minNoticeMinutes = int("minNoticeMinutes", 120, 0, 10080);
  const maxAdvanceDays = int("maxAdvanceDays", 30, 1, 180);
  const demoBusy = parseDemoBusy(raw.demoBusy, `${at}.demoBusy`, problems);

  if (problems.length > before || !id || !name || !timezone) return undefined;
  return {
    id,
    name,
    nameEn: text("nameEn", false, 80),
    tagline: text("tagline", false, 120),
    taglineEn: text("taglineEn", false, 120),
    ...(avatar ? { avatar } : {}),
    ...(themeColor ? { themeColor: themeColor.toLowerCase() } : {}),
    ...(starters ? { starters } : {}),
    language: language as Lang,
    timezone,
    phone: text("phone", false, 40),
    address: text("address", false, 300),
    countryCode: countryRaw || undefined,
    logoUrl,
    hours,
    closedDates,
    services,
    slotStepMinutes,
    bufferMinutes,
    minNoticeMinutes,
    maxAdvanceDays,
    calendarId: text("calendarId", false, 200) ?? "primary",
    notifyEmails: (notifyList as string[]).map((e) => e.trim()),
    demoBusy,
  };
}

export function parseShops(raw: unknown, origin = "shops"): ShopInfo[] {
  const list = isRecord(raw) && Array.isArray(raw.shops) ? raw.shops : Array.isArray(raw) ? raw : undefined;
  if (!list || list.length === 0) throw new ShopsError([`${origin}: expected {"shops": [ ... ]} with at least one shop`]);
  const problems: string[] = [];
  const seen = new Set<string>();
  const shops: ShopInfo[] = [];
  list.forEach((item, index) => {
    const shop = parseShop(item, `${origin}: shops[${index}]`, problems);
    if (!shop) return;
    if (seen.has(shop.id)) problems.push(`${origin}: shops[${index}].id "${shop.id}" is used twice`);
    seen.add(shop.id);
    shops.push(shop);
  });
  if (problems.length) throw new ShopsError(problems);
  return shops;
}

// ---------- sample and loading ----------

// Mirrors config/shops.example.json (a test keeps the two identical). Open every day so the demo never lands on a closed day.
export const SAMPLE_SHOPS = {
  shops: [
    {
      id: "morning-light",
      name: "晨光小舖",
      nameEn: "Morning Light Shop",
      tagline: "線上預約・即時確認",
      taglineEn: "Online booking · instant confirmation",
      avatar: "🛍️",
      themeColor: "#d6336c",
      language: "zh-TW",
      timezone: "Asia/Taipei",
      phone: "+886 2 2345 6789",
      address: "台北市大安區忠孝東路四段 1 號 3 樓",
      countryCode: "886",
      calendarId: "primary",
      hours: { default: ["10:00-20:00"] },
      closedDates: [],
      slotStepMinutes: 30,
      bufferMinutes: 0,
      minNoticeMinutes: 120,
      maxAdvanceDays: 30,
      services: [
        { id: "standard", name: "標準服務", nameEn: "Standard service", durationMinutes: 60, price: "NT$ 800", aliases: ["標準方案", "standard"] },
        { id: "extended", name: "加長服務", nameEn: "Extended service", durationMinutes: 120, price: "NT$ 2,400 起", priceEn: "NT$ 2,400+", aliases: ["加長方案", "extended", "long session"] },
        { id: "advisory", name: "專屬顧問", nameEn: "Advisory session", durationMinutes: 45, price: "NT$ 1,200", aliases: ["顧問", "advisory", "advisor"] },
        { id: "premium", name: "尊榮服務", nameEn: "Premium service", durationMinutes: 150, price: "NT$ 3,000 起", priceEn: "NT$ 3,000+", aliases: ["尊榮方案", "premium"] },
      ],
      demoBusy: [
        { dayOffset: 1, from: "14:00", to: "17:00" },
        { dayOffset: 2, from: "10:00", to: "13:00" },
      ],
    },
  ],
};

export const sampleShops = (): ShopInfo[] => parseShops(SAMPLE_SHOPS, "built-in sample");

export const DEFAULT_SHOPS_FILE = "config/shops.json";

/**
 * `inline` (the SHOPS_JSON setting): the shops written straight into the environment, for hosts without files; it wins over `path`.
 * `path` undefined: use config/shops.json when it exists, else the built-in sample.
 */
export function loadShops(path?: string, inline?: string): { shops: ShopInfo[]; source: string } {
  if (inline) {
    let raw: unknown;
    try {
      raw = JSON.parse(inline);
    } catch (error) {
      throw new ShopsError([`SHOPS_JSON is not valid JSON: ${error instanceof Error ? error.message : String(error)}`]);
    }
    return { shops: parseShops(raw, "SHOPS_JSON"), source: "the SHOPS_JSON setting" };
  }
  const file = path ?? (existsSync(DEFAULT_SHOPS_FILE) ? DEFAULT_SHOPS_FILE : undefined);
  if (!file) return { shops: sampleShops(), source: "built-in sample shop (create config/shops.json to use your own)" };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ShopsError([`${file}: ${error instanceof Error ? error.message : String(error)}`]);
  }
  return { shops: parseShops(raw, file), source: file };
}

// ---------- describing opening hours ----------

const DAY_NAMES: Record<Lang, string[]> = {
  "zh-TW": ["週日", "週一", "週二", "週三", "週四", "週五", "週六"],
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
};
const rangeText = (ranges: OpenRange[]): string => ranges.map((r) => `${formatHm(r.open)}–${formatHm(r.close)}`).join(", ");

// "週二至週日 10:00–20:00；週一公休" / "Tue–Sun 10:00–20:00; closed Mon" (Monday first, equal consecutive days merged).
export function describeHours(shop: ShopInfo, lang: Lang): string {
  const order = [1, 2, 3, 4, 5, 6, 0];
  const names = DAY_NAMES[lang];
  const groups: Array<{ days: number[]; text: string }> = [];
  for (const day of order) {
    const text = rangeText(shop.hours[day]!);
    const last = groups[groups.length - 1];
    if (last && last.text === text) last.days.push(day);
    else groups.push({ days: [day], text });
  }
  const label = (days: number[]): string => (days.length === 1 ? names[days[0]!]! : `${names[days[0]!]}${lang === "zh-TW" ? "至" : "–"}${names[days[days.length - 1]!]}`);
  const open = groups.filter((g) => g.text);
  if (open.length === 0) return lang === "zh-TW" ? "目前未開放預約" : "not open for booking";
  const closed = groups.filter((g) => !g.text);
  const parts = open.map((g) => `${label(g.days)} ${g.text}`);
  if (closed.length) parts.push(lang === "zh-TW" ? `${closed.map((g) => label(g.days)).join("、")}公休` : `closed ${closed.map((g) => label(g.days)).join(", ")}`);
  return parts.join(lang === "zh-TW" ? "；" : "; ");
}
