// Everything the assistant says on its own (the AI model words its own replies): greeting, questions, errors and the booking
// confirmation, in Traditional Chinese (for customers in Taiwan) and English. Dates and times arrive already formatted.
import type { DateProblem, DayPart } from "../core/availability";
import type { Lang } from "../core/types";

export interface ServiceLine {
  name: string;
  durationMinutes: number;
  price?: string;
}

export type InviteState = "sent" | "sending" | "failed" | "skipped";

export interface Messages {
  greeting(shop: string, services: ServiceLine[]): string;
  /** "標準服務・60 分鐘・NT$ 800": one service on one line. */
  serviceLine(service: ServiceLine): string;
  askService: string;
  serviceNotRecognized: string;
  chooseOneService(names: string[]): string;
  askDate(service: string): string;
  dateProblem(problem: DateProblem, date: string, hours: string, lastLabel?: string): string;
  askTime(service: string, date: string, minutes: number): string;
  timeTaken(time: string, date: string, nearest: string[]): string;
  dayFull(date: string, options: string): string;
  dayFullNone(date: string, phone?: string): string;
  proposalReady(service: string, date: string, time: string, minutes: number): string;
  menu(lines: ServiceLine[], all: boolean): string;
  earliest(service: string, minutes: number, options: string): string;
  earliestNone(service: string, phone?: string): string;
  rangeFound(service: string, minutes: number, label: string, options: string): string;
  rangeNone(service: string, label: string, options?: string, phone?: string): string;
  weekendLabel(which: "this" | "next", part?: DayPart): string;
  restart: string;
  cannotChange(phone?: string): string;
  chips: { today: string; tomorrow: string; otherTime: string; otherDay: string; startOver: string };

  sessionExpired: string;
  calendarDown(phone?: string): string;
  aiDown: string;
  fallbackProposal: string;
  fallbackLost: string;
  tooManyTurns: string;
  proposalGone: string;
  proposalExpired: string;
  invalidName: string;
  invalidPhone: string;
  invalidEmail: string;
  slotTaken: string;
  slotTakenSimple: string;
  unknownOutcome(phone?: string): string;
  calendarRejected(phone?: string): string;
  tooManyBookings: string;
  /** The customer closed the confirmation card. A shop with one service has no other service to offer. */
  dismissed(oneService: boolean): string;
  booked(service: string, date: string, time: string, code: string): string;
  invite(state: InviteState, mode: "smtp" | "file" | "script" | "calendar" | undefined, recipients: string[], reason?: string): string;
}

const people = (phone?: string, wrap = true): string => (phone ? (wrap ? `（${phone}）` : phone) : "");
const zhLine = (s: ServiceLine): string => `${s.name}・${s.durationMinutes} 分鐘${s.price ? `・${s.price}` : ""}`;
const enLine = (s: ServiceLine): string => `${s.name} · ${s.durationMinutes} min${s.price ? ` · ${s.price}` : ""}`;
const ZH_PART: Record<DayPart, string> = { morning: "上午", noon: "中午", afternoon: "下午", evening: "晚上" };
const EN_PART: Record<DayPart, string> = { morning: "morning", noon: "lunchtime", afternoon: "afternoon", evening: "evening" };

const zhTW: Messages = {
  greeting: (shop, services) =>
    [
      `您好！歡迎來到「${shop}」。我是 AI 預約助理，會依店家行事曆幫您查詢空檔並完成預約。`,
      `服務項目：${services.map((s) => `${s.name}（${s.durationMinutes} 分鐘${s.price ? `・${s.price}` : ""}）`).join("、")}`,
      services.length === 1 ? "請告訴我想預約的日期與時間，例如：「明天下午三點」。" : `請告訴我想預約的服務與時間，例如：「明天下午三點${services[0]!.name}」。`,
    ].join("\n"),
  serviceLine: zhLine,
  askService: "請問想預約哪一項服務？",
  serviceNotRecognized: "我不確定您想預約哪一項服務。",
  chooseOneService: (names) => `請問您想先預約哪一項：${names.map((n) => `「${n}」`).join("還是")}？一次可以預約一項服務。`,
  askDate: (service) => `想預約哪一天的「${service}」？`,
  dateProblem: (problem, date, hours, lastLabel) => {
    switch (problem.code) {
      case "invalid":
        return "這個日期我看不太懂，請換個說法，例如「12/5」或「下週五」。";
      case "past":
        return `${date} 已經過了，請選擇之後的日期。`;
      case "too_far":
        return `目前只開放預約到 ${lastLabel ?? problem.last}，請選擇較近的日期。`;
      case "closed":
        return `${date} 店休或不開放預約。營業時間：${hours}。請換一天。`;
    }
  },
  askTime: (service, date, minutes) => `${date}「${service}」（${minutes} 分鐘）有以下空檔，請點選或輸入其他時間。`,
  timeTaken: (time, date, nearest) => `${date} ${time} 目前無法預約（已被預約或不在營業時間內）。最接近的空檔：${nearest.join("、")}。請選擇其中一個。`,
  dayFull: (date, options) => `${date} 已經沒有空檔了。最近有空的時段：${options}。請選擇其中一個，或告訴我其他日期。`,
  dayFullNone: (date, phone) => `${date} 已經沒有空檔，近期也找不到可預約的時段。請換一天，或直接致電店家${people(phone)}。`,
  proposalReady: (service, date, time, minutes) => `好的！「${service}」${date} ${time}（${minutes} 分鐘）可以預約。請在下方確認，填寫聯絡方式後按「確認預約」。`,
  menu: (lines, all) =>
    [
      all ? "我們提供以下服務：" : "您問的服務如下：",
      ...lines.map((s) => `• ${zhLine(s)}`),
      lines.length === 1 ? "想預約的話，請告訴我哪一天。" : "想預約哪一項呢？",
    ].join("\n"),
  earliest: (service, minutes, options) => `「${service}」（${minutes} 分鐘）最快可以預約的時段：${options}。請點選一個，或告訴我其他日期。`,
  earliestNone: (service, phone) => `近期找不到「${service}」可以預約的時段。請直接致電店家${people(phone)}。`,
  rangeFound: (service, minutes, label, options) => `${label}「${service}」（${minutes} 分鐘）有以下空檔：${options}。請點選一個。`,
  rangeNone: (service, label, options, phone) =>
    options ? `${label}已經沒有「${service}」的空檔。最近有空的時段：${options}。請選擇其中一個，或告訴我其他日期。` : `${label}已經沒有「${service}」的空檔，近期也找不到可預約的時段。請直接致電店家${people(phone)}。`,
  weekendLabel: (which, part) => `${which === "this" ? "這個" : "下個"}週末${part ? ZH_PART[part] : ""}`,
  restart: "好的，我們重新開始。請問想預約哪一項服務？",
  cannotChange: (phone) => `目前無法在這裡更改或取消預約。請直接致電店家${people(phone)}並告知預約編號。需要新的預約的話，我可以幫您。`,
  chips: { today: "今天", tomorrow: "明天", otherTime: "其他時間", otherDay: "換一天", startOver: "重新開始" },

  sessionExpired: "這次對話已逾時，已為您開啟新的對話。",
  calendarDown: (phone) => `目前無法讀取店家的行事曆，請稍後再試${phone ? `，或直接致電店家（${phone}）` : ""}。`,
  aiDown: "AI 助理目前忙線中，這則訊息先用引導模式回覆。",
  fallbackProposal: "已為您查到可預約的時段，請在下方確認。",
  fallbackLost: "抱歉，我沒能完成這個請求。可以換個說法再試一次嗎？",
  tooManyTurns: "這段對話已經很長了，請按「新對話」重新開始。",
  proposalGone: "這張預約卡片已失效，請再告訴我想預約的時間。",
  proposalExpired: "這個時段的保留時間已過，請再告訴我想預約的時間。",
  invalidName: "請輸入您的姓名（2 到 80 個字）。",
  invalidPhone: "請輸入手機號碼，例如 0912 345 678。",
  invalidEmail: "這個 Email 格式不太對。",
  slotTaken: "很抱歉，這個時段剛剛被預約走了。",
  slotTakenSimple: "很抱歉，這個時段剛剛被預約走了，請選擇其他時段。",
  unknownOutcome: (phone) => `無法確認預約是否已寫入行事曆。請再按一次「確認預約」（不會重複預約）${phone ? `，或致電店家（${phone}）` : ""}。`,
  calendarRejected: (phone) => `店家的行事曆暫時無法接受這筆預約，請直接致電店家${people(phone)}。`,
  tooManyBookings: "這個 Email 今天已經預約太多次了，請明天再試，或直接致電店家。",
  dismissed: (oneService) => (oneService ? "沒問題，我還沒有為您預約。要換其他時間，還是換一天？" : "沒問題，我還沒有為您預約。要換其他時間、換一天，還是換其他服務？"),
  booked: (service, date, time, code) => `預約成功！「${service}」${date} ${time}，預約編號 ${code}。`,
  invite: (state, mode, recipients, reason) => {
    const to = recipients.join("、");
    switch (state) {
      case "sent":
        if (mode === "calendar") return `Google 日曆已將邀請寄到 ${to}，在手機開啟郵件按「是」即可加入行事曆，也可以用下方按鈕加入。`;
        return mode === "file" ? "示範模式：邀請已存成檔案，沒有實際寄出。請用下方按鈕加入行事曆。" : `已將行事曆邀請寄到 ${to}，在手機開啟郵件即可加入行事曆，也可以用下方按鈕加入。`;
      case "sending":
        return `行事曆邀請正在寄送中${to ? `（${to}）` : ""}…也可以先用下方按鈕加入。`;
      case "failed":
        return `邀請信寄送失敗（${reason ?? "未知錯誤"}），請用下方按鈕加入行事曆。`;
      default:
        return "沒有填寫 Email，所以沒有寄送邀請，請用下方按鈕加入行事曆。";
    }
  },
};

const en: Messages = {
  greeting: (shop, services) =>
    [
      `Hi! Welcome to ${shop}. I'm the AI booking assistant: I check the shop's calendar for free times and book your appointment.`,
      `Services: ${services.map((s) => `${s.name} (${s.durationMinutes} min${s.price ? `, ${s.price}` : ""})`).join(", ")}`,
      services.length === 1 ? "Tell me the date and time you'd like, for example “tomorrow at 3pm”." : `Tell me the service and time you'd like, for example “${services[0]!.name} tomorrow at 3pm”.`,
    ].join("\n"),
  serviceLine: enLine,
  askService: "Which service would you like?",
  serviceNotRecognized: "I couldn't tell which service you mean.",
  chooseOneService: (names) => `Which one would you like to book first: ${names.join(" or ")}? I can book one service at a time.`,
  askDate: (service) => `Which day would you like for ${service}?`,
  dateProblem: (problem, date, hours, lastLabel) => {
    switch (problem.code) {
      case "invalid":
        return "I couldn't read that date. Try something like “5 Dec” or “next Friday”.";
      case "past":
        return `${date} has already passed. Please pick a later date.`;
      case "too_far":
        return `Bookings are open until ${lastLabel ?? problem.last}. Please pick an earlier date.`;
      case "closed":
        return `The shop is closed on ${date}. Opening hours: ${hours}. Please pick another day.`;
    }
  },
  askTime: (service, date, minutes) => `${service} (${minutes} min) on ${date}: these times are free. Pick one or type another.`,
  timeTaken: (time, date, nearest) => `${time} on ${date} isn't available (already booked or outside opening hours). The closest free times: ${nearest.join(", ")}. Which would you like?`,
  dayFull: (date, options) => `${date} is fully booked. The next free times: ${options}. Pick one, or tell me another day.`,
  dayFullNone: (date, phone) => `${date} is fully booked and I can't find a free time soon. Please try another day${phone ? ` or call the shop on ${phone}` : ""}.`,
  proposalReady: (service, date, time, minutes) => `Great: ${service} on ${date} at ${time} (${minutes} min) is free. Check the card below, add your details and tap Confirm.`,
  menu: (lines, all) =>
    [
      all ? "Here's what we offer:" : "Here's what you asked about:",
      ...lines.map((s) => `• ${enLine(s)}`),
      lines.length === 1 ? "If you'd like to book it, tell me which day." : "Which one would you like to book?",
    ].join("\n"),
  earliest: (service, minutes, options) => `The earliest free times for ${service} (${minutes} min): ${options}. Pick one, or tell me another day.`,
  earliestNone: (service, phone) => `I can't find a free time for ${service} soon. Please call the shop${phone ? ` on ${phone}` : ""}.`,
  rangeFound: (service, minutes, label, options) => `Free times for ${service} (${minutes} min) ${label}: ${options}. Pick one.`,
  rangeNone: (service, label, options, phone) =>
    options ? `There's no free time for ${service} ${label}. The next free times: ${options}. Pick one, or tell me another day.` : `There's no free time for ${service} ${label}, and I can't find one soon. Please call the shop${phone ? ` on ${phone}` : ""}.`,
  weekendLabel: (which, part) => `${which} weekend${part ? ` ${EN_PART[part]}` : ""}`,
  restart: "No problem, let's start again. Which service would you like?",
  cannotChange: (phone) => `I can't change or cancel a booking from here. Please call the shop${phone ? ` on ${phone}` : ""} and quote your booking code. I can book a new appointment for you, though.`,
  chips: { today: "Today", tomorrow: "Tomorrow", otherTime: "Different time", otherDay: "Different day", startOver: "Start over" },

  sessionExpired: "That chat expired, so I started a new one.",
  calendarDown: (phone) => `I can't read the shop's calendar right now. Please try again in a minute${phone ? `, or call the shop on ${phone}` : ""}.`,
  aiDown: "The AI assistant is busy right now, so I answered this one in guided mode.",
  fallbackProposal: "I found a free time for you. Please check the card below.",
  fallbackLost: "Sorry, I didn't manage to finish that. Could you say it another way?",
  tooManyTurns: "This chat has become very long. Please tap “New chat” to start again.",
  proposalGone: "That booking card is no longer current. Tell me again when you'd like to come.",
  proposalExpired: "That time is no longer being held for you. Tell me again when you'd like to come.",
  invalidName: "Please enter your name (2 to 80 characters).",
  invalidPhone: "Please enter a mobile number, for example 0912 345 678 or with the country code (+886 912 345 678).",
  invalidEmail: "That e-mail address doesn't look right.",
  slotTaken: "Sorry, that time was just taken.",
  slotTakenSimple: "Sorry, that time was just taken. Please pick another one.",
  unknownOutcome: (phone) => `I couldn't tell whether the booking reached the calendar. Tap Confirm again (it can't book twice)${phone ? ` or call the shop on ${phone}` : ""}.`,
  calendarRejected: (phone) => `The shop's calendar couldn't accept this booking. Please call the shop${phone ? ` on ${phone}` : ""}.`,
  tooManyBookings: "This e-mail address has made too many bookings today. Please try again tomorrow or call the shop.",
  dismissed: (oneService) => (oneService ? "No problem, I haven't booked anything. Want a different time or another day?" : "No problem, I haven't booked anything. Want a different time, another day or another service?"),
  booked: (service, date, time, code) => `Booked! ${service}, ${date} at ${time}. Booking code ${code}.`,
  invite: (state, mode, recipients, reason) => {
    const to = recipients.join(", ");
    switch (state) {
      case "sent":
        if (mode === "calendar") return `Google Calendar sent an invitation to ${to}: open it on your phone and tap Yes to add it, or use the buttons below.`;
        return mode === "file" ? "Demo mode: the invite was saved as a file instead of being e-mailed. Use the buttons below to add it to your calendar." : `I e-mailed the calendar invite to ${to}: open it on your phone to add it, or use the buttons below.`;
      case "sending":
        return `The calendar invite is on its way${to ? ` to ${to}` : ""}… You can also add it right now with the buttons below.`;
      case "failed":
        return `The invite e-mail was not sent (${reason ?? "unknown error"}). Use the buttons below to add it to your calendar.`;
      default:
        return "No e-mail address was given, so no invite was sent. Use the buttons below to add it to your calendar.";
    }
  },
};

export const messages: Record<Lang, Messages> = { "zh-TW": zhTW, en };

export const durationText = (minutes: number, lang: Lang): string => (lang === "zh-TW" ? `${minutes} 分鐘` : `${minutes} min`);
