// Reads dates, times and the wanted service out of free text: Traditional and Simplified Chinese, and English.
// Used by the guided mode, the dialogue that works without an AI model. Pure functions: no I/O, no state.
import { addDays, isValidDate, weekdayOf } from "../core/time";
import type { DayPart } from "../core/availability";
import type { ServiceInfo } from "../core/types";
import { matchForm } from "./chinese";

const pad = (n: number): string => String(n).padStart(2, "0");

// ---------- Chinese numbers ----------

const ZH_DIGITS: Record<string, number> = { 〇: 0, 零: 0, 一: 1, 二: 2, 兩: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// Only well-formed numerals (十, 十二, 二十, 二十五, 七), so that "週五三點" is read as 五 + 三點 and not as one number "五三".
const ZH_INT = "(?:[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[〇零一二兩两三四五六七八九])";
const NUM = `(?:\\d{1,2}|${ZH_INT})`;

/** "十二" -> 12, "二十五" -> 25, "兩" -> 2; undefined when it is not a number from 0 to 99. */
export function zhToInt(text: string): number | undefined {
  const s = text.trim();
  if (/^\d{1,2}$/.test(s)) return Number(s);
  if (s.length === 1 && Object.hasOwn(ZH_DIGITS, s)) return ZH_DIGITS[s];
  const tens = /^([一二兩两三四五六七八九])?十([一二三四五六七八九])?$/.exec(s);
  if (!tens) return undefined;
  return (tens[1] ? ZH_DIGITS[tens[1]]! : 1) * 10 + (tens[2] ? ZH_DIGITS[tens[2]]! : 0);
}

// ---------- dates ----------

const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY = /\b(?:(this|next|on)\s+)?(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\b/;
const WEEKDAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ZH_WEEKDAY = /(下下|下|這|这|本)?(?:個|个)?\s*(?:週|周|星期|禮拜|礼拜)\s*([一二三四五六日天1-7])/;
const ZH_WEEKDAY_INDEX: Record<string, number> = { 日: 0, 天: 0, 7: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6 };

// The first date with this month and day that is today or later (looking a few years ahead for 29 February). Undefined when no year has it.
function nextOccurrence(month: number, day: number, today: string): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const year = Number(today.slice(0, 4));
  for (let y = year; y <= year + 4; y += 1) {
    const candidate = `${y}-${pad(month)}-${pad(day)}`;
    if (isValidDate(candidate) && candidate >= today) return candidate;
  }
  return undefined;
}

// "5號": that day of this month, or of the next month that has it when it has passed.
function nextDayOfMonth(day: number, today: string, skipThisMonth: boolean): string | undefined {
  if (day < 1 || day > 31) return undefined;
  let year = Number(today.slice(0, 4));
  let month = Number(today.slice(5, 7));
  if (skipThisMonth) month += 1;
  for (let i = 0; i < 14; i += 1) {
    if (month > 12) {
      month = 1;
      year += 1;
    }
    const candidate = `${year}-${pad(month)}-${pad(day)}`;
    if (isValidDate(candidate) && candidate >= today) return candidate;
    month += 1;
  }
  return undefined;
}

// "today" is the date to count from (the shop's own today). Returns YYYY-MM-DD.
export function parseDate(text: string, today: string): string | undefined {
  const lower = text.toLowerCase();
  const iso = /\b\d{4}-\d{2}-\d{2}\b/.exec(lower);
  if (iso) return isValidDate(iso[0]) ? iso[0] : undefined;

  const full = /(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*(?:日|號|号)?/.exec(text);
  if (full) {
    const candidate = `${full[1]}-${pad(Number(full[2]))}-${pad(Number(full[3]))}`;
    return isValidDate(candidate) ? candidate : undefined;
  }

  if (/大[後后]天/.test(text)) return addDays(today, 3);
  if (/[後后]天/.test(text)) return addDays(today, 2);
  if (/明(?:天|日|晚|早)/.test(text)) return addDays(today, 1);
  if (/今(?:天|日|晚|早)/.test(text)) return today;

  // an explicit date wins over a weekday written next to it: "12/5（週五）" is the 5th, whatever the bracket says
  const monthDay = new RegExp(`(${NUM})\\s*月\\s*(${NUM})\\s*(?:日|號|号)?`).exec(text);
  if (monthDay) return nextOccurrence(zhToInt(monthDay[1]!) ?? 0, zhToInt(monthDay[2]!) ?? 0, today);
  const slash = /(?<![\d:/])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d:/])/.exec(text);
  if (slash) return nextOccurrence(Number(slash[1]), Number(slash[2]), today);

  const zhWeekday = ZH_WEEKDAY.exec(text);
  if (zhWeekday) {
    const target = ZH_WEEKDAY_INDEX[zhWeekday[2]!]!;
    const prefix = zhWeekday[1];
    const todayIndex = weekdayOf(today);
    if (prefix === "下" || prefix === "下下") {
      // weeks start on Monday: 下週五 is the Friday of the week that begins after this Sunday
      const monday = addDays(today, -((todayIndex + 6) % 7));
      return addDays(monday, (prefix === "下下" ? 14 : 7) + ((target + 6) % 7));
    }
    const delta = (target - todayIndex + 7) % 7;
    return addDays(today, prefix ? delta : delta === 0 ? 7 : delta); // 這/本 may mean today; the bare form never does
  }

  const nextMonth = new RegExp(`下[個个]?月\\s*(${NUM})\\s*(?:日|號|号)`).exec(text);
  if (nextMonth) return nextDayOfMonth(zhToInt(nextMonth[1]!) ?? 0, today, true);
  const dayOnly = new RegExp(`(${NUM})\\s*(?:號|号|日)`).exec(text);
  if (dayOnly) return nextDayOfMonth(zhToInt(dayOnly[1]!) ?? 0, today, false);

  if (/\bday after tomorrow\b/.test(lower)) return addDays(today, 2);
  if (/\b(?:tomorrow|tmrw|tmr)\b/.test(lower)) return addDays(today, 1);
  if (/\b(?:today|tonight|this evening)\b/.test(lower)) return today;

  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`).exec(lower);
  const monthFirst = new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(lower);
  const named = dayFirst ? { day: Number(dayFirst[1]), month: dayFirst[2]! } : monthFirst ? { day: Number(monthFirst[2]), month: monthFirst[1]! } : undefined;
  if (named) return nextOccurrence(MONTH_NAMES.indexOf(named.month.slice(0, 3)) + 1, named.day, today);

  const weekday = WEEKDAY.exec(lower);
  if (weekday) {
    let delta = (WEEKDAY_INDEX[weekday[2]!.slice(0, 3)]! - weekdayOf(today) + 7) % 7;
    if (delta === 0) delta = weekday[1] === "this" ? 0 : 7;
    return addDays(today, delta);
  }
  return undefined;
}

// ---------- times ----------

export interface ParsedTime {
  hour: number;
  minute: number;
  meridiem?: "am" | "pm";
}

type Period = "am" | "pm" | "noon" | "night";

const PERIOD = "(凌晨|清晨|早上|早晨|上午|中午|下午|午後|午后|傍晚|晚上|晚間|晚间|今晚|明晚|早|晚)";
const ZH_CLOCK = new RegExp(`${PERIOD}?\\s*(${NUM})\\s*(?:點鐘|點钟|點|点钟|点|時|时)(?![點点])\\s*(?:(半|整)|(${NUM})\\s*分|(一刻|三刻))?`);
const COLON_CLOCK = new RegExp(`${PERIOD}?\\s*(?<![\\d:])(\\d{1,2})\\s*[:：]\\s*([0-5]\\d)(?!\\d)`);

function periodOf(word: string | undefined): Period | undefined {
  if (!word) return undefined;
  if (/^(?:凌晨|清晨|早上|早晨|上午|早)$/.test(word)) return "am";
  if (word === "中午") return "noon";
  if (/^(?:晚上|晚間|晚间|今晚|明晚|晚)$/.test(word)) return "night";
  return "pm"; // 下午, 午後, 傍晚
}

function clock(hour: number, minute: number, period?: Period): ParsedTime | undefined {
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59 || hour < 0) return undefined;
  if (!period) {
    if (hour > 24) return undefined;
    return { hour: hour === 24 ? 0 : hour, minute };
  }
  if (hour > 23) return undefined;
  switch (period) {
    case "am":
      return hour > 12 ? undefined : { hour, minute, meridiem: "am" };
    case "noon":
      return { hour, minute, meridiem: hour === 10 || hour === 11 ? "am" : "pm" }; // 中午11點 is 11:00, 中午12點 is 12:00, 中午1點 is 13:00
    case "night":
      return hour === 12 ? { hour, minute, meridiem: "am" } : { hour, minute, meridiem: "pm" }; // 晚上12點 is midnight
    case "pm":
      return { hour, minute, meridiem: "pm" };
  }
}

// bare = the whole answer may be just a number ("7" in reply to "what time?").
export function parseTime(text: string, bare = false): ParsedTime | undefined {
  const lower = text.toLowerCase().replace(/\./g, "");
  if (/\bnoon\b/.test(lower)) return { hour: 12, minute: 0, meridiem: "pm" };
  const meridiem = /\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\b/.exec(lower);
  if (meridiem) {
    const hour = Number(meridiem[1]);
    return hour >= 1 && hour <= 12 ? { hour, minute: Number(meridiem[2] ?? 0), meridiem: meridiem[3] as "am" | "pm" } : undefined;
  }

  const zh = ZH_CLOCK.exec(text);
  if (zh) {
    const minute = zh[3] === "半" ? 30 : zh[3] === "整" ? 0 : zh[5] ? (zh[5] === "一刻" ? 15 : 45) : zh[4] ? zhToInt(zh[4]) : 0;
    const hour = zhToInt(zh[2]!);
    return hour === undefined || minute === undefined ? undefined : clock(hour, minute, periodOf(zh[1]));
  }
  const colon = COLON_CLOCK.exec(text);
  if (colon) return clock(Number(colon[2]), Number(colon[3]), periodOf(colon[1]));

  const at = /\bat\s+(\d{1,2})\b(?!\s*(?:people|persons?|pax|guests?))/.exec(lower);
  if (at && Number(at[1]) <= 23) return { hour: Number(at[1]), minute: 0 };
  if (bare) {
    const alone = /^\s*(\d{1,2})\s*$/.exec(lower);
    if (alone) return clock(Number(alone[1]), 0);
    const word = zhToInt(text);
    if (word !== undefined && /^[〇零一二兩两三四五六七八九十]+$/.test(text.trim())) return clock(word, 0);
  }
  return undefined;
}

const hm = (hour: number, minute: number): string => `${pad(hour)}:${pad(minute)}`;

// The HH:MM readings of a typed time, most likely first. A shop's customers say "3點" for 15:00 and "10點" for 10:00.
export function timeCandidates(parsed: ParsedTime): string[] {
  const { hour, minute } = parsed;
  if (parsed.meridiem) return [hm((hour % 12) + (parsed.meridiem === "pm" ? 12 : 0), minute)];
  if (hour === 0 || hour >= 13) return [hm(hour, minute)];
  if (hour === 12) return [hm(12, minute), hm(0, minute)];
  if (hour >= 9) return [hm(hour, minute), hm(hour + 12, minute)];
  return [hm(hour + 12, minute), hm(hour, minute)];
}

export const resolveTime = (parsed: ParsedTime, slots: string[]): string | undefined => timeCandidates(parsed).find((t) => slots.includes(t));

// ---------- services ----------

/** Lower case, full-width forms folded, punctuation and spaces collapsed. */
export const normalizeText = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const hasCjk = (text: string): boolean => /[\u3400-\u9fff]/.test(text);

// The words of a Latin term occur in the text one after another; "check up" also counts as "checkup".
function latinMatch(textWords: string[], term: string): boolean {
  const words = term.split(" ");
  for (let i = 0; i + words.length <= textWords.length; i += 1) if (words.every((w, k) => textWords[i + k] === w)) return true;
  const joined = words.join("");
  for (let i = 0; i < textWords.length; i += 1) for (let n = 2; n <= 4 && i + n <= textWords.length; n += 1) if (textWords.slice(i, i + n).join("") === joined) return true;
  return false;
}

/** The services the text names (by name, English name or alias). Only the ones matched by the longest term are returned. */
export function matchService(text: string, services: ServiceInfo[]): ServiceInfo[] {
  const normalized = normalizeText(text);
  // Chinese is compared in one script (and 剪發 counts as 剪髮), on both sides: a customer may type 剪发 for a shop that writes 剪髮, or the other way round.
  const squashed = matchForm(normalized.replace(/\s+/g, ""));
  const words = normalized.split(" ").filter(Boolean);
  const found: Array<{ service: ServiceInfo; length: number }> = [];
  for (const service of services) {
    let best = 0;
    for (const raw of [service.name, service.nameEn, ...service.aliases]) {
      const term = raw ? normalizeText(raw) : "";
      if (!term) continue;
      const compact = matchForm(term.replace(/\s+/g, ""));
      const hit = hasCjk(term) ? squashed.includes(compact) : latinMatch(words, term);
      if (hit) best = Math.max(best, compact.length);
    }
    if (best > 0) found.push({ service, length: best });
  }
  const longest = Math.max(0, ...found.map((f) => f.length));
  return found.filter((f) => f.length === longest).map((f) => f.service);
}

// ---------- what the customer wants to do ----------

const squash = (text: string): string => normalizeText(text).replace(/\s+/g, "");
const RESET_ZH = /^(?:我想|我要|我|請|麻煩|那就|還是|那)?(?:重來一次|重來|重新開始|重新預約|重新來|算了|不用了|先不要|清除|取消)(?:吧|啦|喔|哦|了|一下|謝謝|谢谢)?$/;
const RESET_EN = /^(?:please )?(?:start over|start again|restart|reset|never ?mind|forget it|new booking|cancel that|cancel it)$/;

/** "start over", "重新開始", "算了", and a bare "取消": the whole message, not a word inside a longer sentence. */
export const isResetIntent = (text: string): boolean => RESET_ZH.test(squash(text)) || RESET_EN.test(normalizeText(text));

const CHANGE_ZH = /取消|更改|修改|[變变]更|改期|改時間|改时间|[換换]時間|[換换]时间|[換换]日期|延期|[退]訂|退订|改預約|改预约|改訂位|改订位|改約/;
const CHANGE_EN = /\b(?:cancel|reschedule|rebook|change|amend|modify|move|postpone)\b.{0,30}\b(?:booking|appointment|reservation|slot)\b|\breschedule\b/;

/** The customer wants to cancel or move a booking that already exists (this chat cannot do that). */
export const isChangeIntent = (text: string): boolean => CHANGE_ZH.test(text.normalize("NFKC")) || CHANGE_EN.test(normalizeText(text));

const GREETING_ZH = /^(?:你好|您好|哈囉|哈啰|哈嘍|嗨|安安|早安|午安|晚安)$/;
const GREETING_EN = /^(?:hi|hello|hey|hiya|yo|good (?:morning|afternoon|evening))$/;

export const isGreeting = (text: string): boolean => GREETING_ZH.test(squash(text)) || GREETING_EN.test(normalizeText(text));

// ---------- a part of the day, a weekend, "the soonest", "what do you offer" ----------

const PART_PATTERNS: Array<[DayPart, RegExp]> = [
  ["noon", /中午|午間|午间|\bnoon\b|\bmidday\b|\blunch ?time\b/],
  ["morning", /凌晨|清晨|早上|早晨|上午|早間|早间|\bmornings?\b/],
  ["afternoon", /下午|午後|午后|\bafternoons?\b/],
  ["evening", /晚上|晚間|晚间|傍晚|今晚|明晚|下班後|下班后|\bevenings?\b|\btonight\b|\bafter work\b/],
];

/** "下午", "this afternoon", "晚上": a part of the day. Callers use it only when the message has no exact clock time. */
export function parseDayPart(text: string): DayPart | undefined {
  const normalized = text.normalize("NFKC").toLowerCase();
  return PART_PATTERNS.find(([, pattern]) => pattern.test(normalized))?.[0];
}

export interface Weekend {
  which: "this" | "next";
  /** The Saturday and Sunday that are still ahead (today counts), YYYY-MM-DD. */
  dates: string[];
}

const ZH_WEEKEND = /(?:(下下|下|這|这|本)(?:個|个)?\s*)?(?:週末|周末|週休|周休|禮拜末|礼拜末)/;
const EN_WEEKEND = /\b(?:(this|next|coming|upcoming)\s+)?weekends?\b/;

/** "這個週末", "下週末", "this weekend", "next weekend". */
export function parseWeekend(text: string, today: string): Weekend | undefined {
  const normalized = text.normalize("NFKC").toLowerCase();
  const zh = ZH_WEEKEND.exec(normalized);
  const en = zh ? null : EN_WEEKEND.exec(normalized);
  if (!zh && !en) return undefined;
  const prefix = zh ? zh[1] : en![1];
  const weeks = prefix === "下下" ? 2 : prefix === "下" || prefix === "next" ? 1 : 0;
  const index = weekdayOf(today);
  const saturday = addDays(index === 0 ? addDays(today, -1) : addDays(today, 6 - index), weeks * 7);
  return { which: weeks > 0 ? "next" : "this", dates: [saturday, addDays(saturday, 1)].filter((date) => date >= today) };
}

const EARLIEST_ZH = /最快|最早|[盡儘尽]快|越快越好|馬上|立刻|立即|最近(?:的)?(?:時段|时段|空檔|空档|時間|时间|一[個个次天])|最近有空|(?:什麼|甚麼|什么|哪)(?:時候|时候|天|一天)有空|何[時时]有空|有空檔的時間/;
const EARLIEST_EN = /\b(?:earliest|soonest|asap|as soon as (?:possible|you can)|first (?:available|free|open)|next (?:available|free|open)|any ?time soon|right away|right now|nearest (?:slot|time|appointment))\b/;

/** The customer wants the soonest free time rather than a particular day. */
export const isEarliestIntent = (text: string): boolean => {
  const normalized = text.normalize("NFKC").toLowerCase();
  return EARLIEST_ZH.test(normalized) || EARLIEST_EN.test(normalized);
};

const MENU_ZH = /有(?:哪些|什麼|甚麼|什么|哪幾|哪几)(?:服務|服务|項目|项目|療程|疗程)|服[務务](?:項目|项目|內容|内容|清單|清单|與價格|与价格|和價格|和价格)|[價价]目|[價价]格|[價价][錢钱]|[價价]位|收費|收费|[費费]用|多少[錢钱]|[幾几][錢钱]|[菜][單单]|多久|多長時間|多长时间|[幾几]分鐘|[几幾]分钟/;
const MENU_EN = /\b(?:prices?|pricing|price list|how much|costs?|menu|what services|which services|services? (?:and|&) prices?|what do you (?:offer|do|have)|what can i (?:book|get)|how long)\b/;

/** The customer asks what the shop offers, what it costs or how long it takes. */
export const isMenuIntent = (text: string): boolean => {
  const normalized = text.normalize("NFKC").toLowerCase();
  return MENU_ZH.test(normalized) || MENU_EN.test(normalized);
};
