// Everything the page itself says (labels, buttons, errors). What the assistant says comes from the server, in the chat's language.
import type { BookingView, ProposalView } from "../chat/views";
import type { Lang } from "../core/types";
import type { InviteResult } from "../mail/service";

export interface Strings {
  htmlLang: string;
  product: string;
  demoTag: string;
  demo: string;
  newChat: string;
  /** The label of the language button: the language it switches TO. */
  switchTo: string;
  placeholder: string;
  send: string;
  message: string;
  conversation: string;
  quickReplies: string;
  typing: string;
  menu: string;
  close: string;
  /** "嗨，王小明！想預約什麼？" (the name is known from an earlier booking on this device) or "嗨！想預約什麼？". */
  heroTitle(name?: string): string;
  heroIntro(shop: string): string;
  /** The first screen of a shop with one service: there is nothing to choose, only a date and a time to give. */
  oneService: { heroTitle(name?: string): string; heroIntro(shop: string): string; placeholder: string };
  disclaimer: string;
  /** What the menu's "services and prices" entry sends. */
  servicesQuestion: string;
  drawer: { services: string; info: string; privacy: string; privacyText: string; address: string; phone: string; hours: string; map: string; call: string };
  gate: { label: string; unlock: string; wrong: string };
  cannotStart: string;
  unknownShop: string;
  expired: string;
  tooFast: string;
  tooManyBookings: string;
  serverError: string;
  offline: string;
  proposal: {
    title: string;
    shop: string;
    service: string;
    when: string;
    price: string;
    where: string;
    localTime: string;
    name: string;
    phone: string;
    phonePlaceholder: string;
    email: string;
    emailPlaceholder: string;
    remember: string;
    privacy: string;
    confirm: string;
    confirmAgain: string;
    booking: string;
    notNow: string;
    retryOffline: string;
  };
  booked: { badge: string; google: string; ics: string; directions: string; call: string; resend: string };
  minutes(n: number): string;
  summary(item: Pick<ProposalView | BookingView, "serviceName" | "dateLabel" | "timeLabel" | "endLabel" | "zone">): string;
  invite(invite: InviteResult): string;
}

const zhTW: Strings = {
  htmlLang: "zh-TW",
  product: "AI 預約助理",
  demoTag: "示範",
  demo: "示範模式：目前使用示範行事曆，預約不會寫入店家的 Google 行事曆。",
  newChat: "新對話",
  switchTo: "English",
  placeholder: "詢問空檔、預約服務……",
  send: "傳送",
  message: "訊息",
  conversation: "對話",
  quickReplies: "快速回覆",
  typing: "助理正在輸入",
  menu: "選單",
  close: "關閉",
  heroTitle: (name) => (name ? `嗨，${name}！想預約什麼？` : "嗨！想預約什麼？"),
  heroIntro: (shop) => `我是「${shop}」的 AI 預約助理。告訴我想預約的服務、日期與時間，我會即時查詢店家行事曆，有空檔就幫您預約。`,
  oneService: {
    heroTitle: (name) => (name ? `嗨，${name}！想預約什麼時候？` : "嗨！想預約什麼時候？"),
    heroIntro: (shop) => `我是「${shop}」的 AI 預約助理。直接告訴我想預約的日期與時間，例如「明天下午 2 點 30 分」，我會即時查詢店家行事曆，有空檔就幫您預約。`,
    placeholder: "輸入想預約的日期與時間……",
  },
  disclaimer: "AI 可能出錯；預約結果以確認卡片與確認信為準。",
  servicesQuestion: "有哪些服務和價格？",
  drawer: {
    services: "服務與價格",
    info: "店家資訊",
    privacy: "隱私說明",
    privacyText: "您在確認卡片填寫的姓名、電話與 Email 只用於這筆預約：會傳送給店家，並用來寄送行事曆邀請，不會交給 AI 模型。您的聊天內容可能由 AI 服務處理，請勿輸入身分證字號或付款資料。",
    address: "地址",
    phone: "電話",
    hours: "營業時間",
    map: "地圖導航",
    call: "致電店家",
  },
  gate: { label: "存取碼", unlock: "解鎖", wrong: "存取碼不正確。" },
  cannotStart: "無法開始對話，請重新整理頁面。",
  unknownShop: "找不到這間店家，請確認連結是否正確。",
  expired: "先前的對話已逾時，已為您開啟新的對話。",
  tooFast: "您傳送訊息的速度有點快，請稍等幾秒再試。",
  tooManyBookings: "這個連線今天已經預約太多次了，請直接致電店家。",
  serverError: "系統暫時出了點問題，請再試一次。",
  offline: "無法連線到伺服器，請檢查網路後再試。",
  proposal: {
    title: "確認預約",
    shop: "店家",
    service: "服務",
    when: "時間",
    price: "費用",
    where: "地點",
    localTime: "店家當地時間",
    name: "您的姓名",
    phone: "手機號碼",
    phonePlaceholder: "0912 345 678",
    email: "Email（用來接收行事曆邀請）",
    emailPlaceholder: "you@gmail.com",
    remember: "在這台裝置記住我的資料",
    privacy: "姓名、電話與 Email 只用於這筆預約，不會交給 AI 模型。",
    confirm: "確認預約",
    confirmAgain: "再次確認",
    booking: "預約中…",
    notNow: "先不要",
    retryOffline: "無法連線到伺服器。請檢查網路，然後再按一次「確認預約」。",
  },
  booked: { badge: "預約成功", google: "加入 Google 日曆", ics: "Apple／Outlook (.ics)", directions: "地圖導航", call: "致電店家", resend: "重新寄送邀請" },
  minutes: (n) => `${n} 分鐘`,
  summary: (i) => `${i.serviceName}｜${i.dateLabel} ${i.timeLabel}–${i.endLabel}${i.zone ? ` ${i.zone}` : ""}`,
  invite: (invite) => {
    const to = invite.recipients.join("、");
    switch (invite.state) {
      case "sent":
        if (invite.mode === "calendar") return `Google 日曆已將邀請寄到 ${to}，在手機開啟郵件按「是」即可加入。`;
        return invite.mode === "file" ? "示範模式：邀請已存成檔案，沒有實際寄出。" : `行事曆邀請已寄到 ${to}，在手機開啟郵件即可加入。`;
      case "sending":
        return `行事曆邀請寄送中${to ? `（${to}）` : ""}…`;
      case "failed":
        return "邀請信寄送失敗，請用下方按鈕加入行事曆。";
      default:
        return "沒有填寫 Email，所以沒有寄送邀請。";
    }
  },
};

const en: Strings = {
  htmlLang: "en",
  product: "AI booking assistant",
  demoTag: "demo",
  demo: "Demo mode: this uses a demo calendar, so bookings are not written to the shop's Google Calendar.",
  newChat: "New chat",
  switchTo: "中文",
  placeholder: "Ask about free times or book…",
  send: "Send",
  message: "Message",
  conversation: "Conversation",
  quickReplies: "Quick replies",
  typing: "The assistant is typing",
  menu: "Menu",
  close: "Close",
  heroTitle: (name) => (name ? `Hi ${name}! What would you like to book?` : "Hi! What would you like to book?"),
  heroIntro: (shop) => `I'm the AI booking assistant for ${shop}. Tell me the service, date and time you'd like. I'll check the shop's calendar in real time and book it if there's a free slot.`,
  oneService: {
    heroTitle: (name) => (name ? `Hi ${name}! When would you like to book?` : "Hi! When would you like to book?"),
    heroIntro: (shop) => `I'm the AI booking assistant for ${shop}. Just tell me the date and time you'd like, for example “tomorrow at 2:30pm”. I'll check the shop's calendar in real time and book it if there's a free slot.`,
    placeholder: "Type the date and time you'd like…",
  },
  disclaimer: "AI can make mistakes. Your booking counts only once you see the confirmation card and e-mail.",
  servicesQuestion: "What services and prices do you have?",
  drawer: {
    services: "Services & prices",
    info: "Shop info",
    privacy: "Privacy",
    privacyText: "The name, phone number and e-mail you type on the confirmation card are used only for this booking: they go to the shop and are used to send your calendar invite. They are never given to the AI model. Your chat messages may be processed by an AI service, so please don't type ID numbers or payment details.",
    address: "Address",
    phone: "Phone",
    hours: "Opening hours",
    map: "Directions",
    call: "Call the shop",
  },
  gate: { label: "Access code", unlock: "Unlock", wrong: "That access code is not right." },
  cannotStart: "I couldn't start a chat. Please reload the page.",
  unknownShop: "This shop could not be found. Please check the link.",
  expired: "Your previous chat expired, so I started a new one.",
  tooFast: "You're sending messages quite fast. Give me a few seconds and try again.",
  tooManyBookings: "This connection has made too many bookings today. Please call the shop.",
  serverError: "Something went wrong on my side. Please try again.",
  offline: "I couldn't reach the server. Check your connection and try again.",
  proposal: {
    title: "Confirm your appointment",
    shop: "Shop",
    service: "Service",
    when: "When",
    price: "Price",
    where: "Where",
    localTime: "the shop's local time",
    name: "Your name",
    phone: "Mobile number",
    phonePlaceholder: "0912 345 678 or +886 912 345 678",
    email: "E-mail (for the calendar invite)",
    emailPlaceholder: "you@gmail.com",
    remember: "Remember my details on this device",
    privacy: "Your name, phone and e-mail are used only for this booking and are never given to the AI model.",
    confirm: "Confirm booking",
    confirmAgain: "Confirm again",
    booking: "Booking…",
    notNow: "Not now",
    retryOffline: "I couldn't reach the server. Check your connection, then tap Confirm again.",
  },
  booked: { badge: "Booked", google: "Add to Google Calendar", ics: "Apple / Outlook (.ics)", directions: "Directions", call: "Call the shop", resend: "Send invite again" },
  minutes: (n) => `${n} min`,
  summary: (i) => `${i.serviceName} · ${i.dateLabel} · ${i.timeLabel}–${i.endLabel}${i.zone ? ` ${i.zone}` : ""}`,
  invite: (invite) => {
    const to = invite.recipients.join(", ");
    switch (invite.state) {
      case "sent":
        if (invite.mode === "calendar") return `Google Calendar sent an invitation to ${to}. Open it on your phone and tap Yes to add it.`;
        return invite.mode === "file" ? "Demo mode: the invite was saved as a file instead of being e-mailed." : `Calendar invite e-mailed to ${to}. Open it on your phone to add it.`;
      case "sending":
        return `Calendar invite is on its way${to ? ` to ${to}` : ""}…`;
      case "failed":
        return "The invite e-mail was not sent. Use the buttons below to add it to your calendar.";
      default:
        return "No e-mail address was given, so no invite was sent.";
    }
  },
};

export const UI: Record<Lang, Strings> = { "zh-TW": zhTW, en };
