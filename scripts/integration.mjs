// End-to-end check of the built booking server over HTTP: the real server process, a fake Google Calendar that checks every
// request the way Google does, a local SMTP server standing in for Gmail, and customers that chat in Chinese and English.
//
//   npm run build && npm run integration
import { assert, calendarOf, SHOP, startStack, stepRunner, taipeiDate, taipeiMs, toOf, unfold, waitFor } from "./harness.mjs";

const { step, results } = stepRunner();
const toolCall = (name, args) => ({ role: "assistant", content: null, tool_calls: [{ id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
let stack;
let aiStack;
let bridgeStack;
let failed = false;

try {
  console.log("Starting the booking server, a fake Google Calendar and a local mail server…\n");
  stack = await startStack();
  const tomorrow = taipeiDate(1);
  const later = taipeiDate(3);
  const start = async (lang = "zh-TW") => (await stack.post("/api/sessions", { shop: SHOP, lang, timeZone: "Asia/Taipei" })).data;
  const say = async (sessionId, message, lang = "zh-TW") => (await stack.post("/api/chat", { sessionId, message, lang })).data;
  const confirm = (sessionId, proposal, guest) => stack.post(`/api/proposals/${proposal.id}/confirm`, { sessionId, ...guest });
  const ming = { name: "王小明", phone: "0912 345 678", email: "ming@example.com" };
  const dtstart = (date, hm) => `DTSTART:${new Date(taipeiMs(date, hm)).toISOString().replace(/[-:]|\.\d{3}/g, "")}`;

  // The shop owner has a customer in the calendar tomorrow afternoon, entered by hand in Google Calendar.
  stack.busy(tomorrow, "14:00", "17:00", "加長服務 林小姐");

  await step("the shop's link opens a page, and the calendar is reachable", async () => {
    const page = await fetch(`${stack.appBase}/s/${SHOP}`);
    const html = await page.text();
    assert(page.status === 200 && html.includes("<title>晨光小舖｜AI 預約助理</title>") && html.includes('property="og:title"'), "the shop page");
    const status = await (await fetch(`${stack.appBase}/api/status`)).json();
    assert(status.calendar.mode === "google" && status.calendar.shops[0].ok === true, JSON.stringify(status));
    const root = await fetch(`${stack.appBase}/`, { redirect: "manual" });
    assert(root.status === 302 && root.headers.get("location") === `/s/${SHOP}`, "root redirect");
  });

  await step("availability follows the shop's Google Calendar, and a taken time gets alternatives", async () => {
    const session = await start();
    assert(session.text.includes("「晨光小舖」") && session.suggestions.join() === "標準服務,加長服務,專屬顧問,尊榮服務", session.text);
    const reply = await say(session.sessionId, "我想預約明天下午三點標準服務");
    assert(reply.text.includes("15:00 目前無法預約"), reply.text);
    assert(reply.suggestions.length === 4 && !reply.suggestions.some((t) => ["14:00", "14:30", "15:00", "15:30", "16:00", "16:30"].includes(t)), `suggestions: ${reply.suggestions}`);
    assert(reply.suggestions.includes("17:00"), `suggestions: ${reply.suggestions}`);
  });

  let first;
  await step("two customers pick the same free slot: only one of them gets it", async () => {
    const a = await start();
    const b = await start();
    const cardA = (await say(a.sessionId, "明天下午五點標準服務")).proposal;
    const cardB = (await say(b.sessionId, "明天下午五點標準服務")).proposal;
    assert(cardA && cardB, "both customers get a confirmation card");
    assert(cardA.timeLabel === "17:00" && cardA.endLabel === "18:00" && cardA.serviceName === "標準服務" && cardA.price === "NT$ 800", JSON.stringify(cardA));
    const won = await confirm(a.sessionId, cardA, ming);
    assert(won.status === 200 && won.data.ok && /^BK-/.test(won.data.booking.code), JSON.stringify(won));
    first = won.data;
    const lost = await confirm(b.sessionId, cardB, { name: "陳大文", phone: "0922 333 444", email: "dawen@example.com" });
    assert(lost.status === 409 && lost.data.code === "slot_taken", JSON.stringify(lost));
    assert(lost.data.message.includes("剛剛被預約走了") && lost.data.suggestions.length === 4 && !lost.data.suggestions.includes("17:00"), JSON.stringify(lost.data));
    assert(stack.events().length === 1, `${stack.events().length} events in the calendar`);
  });

  await step("the event in the shop's Google Calendar is right", async () => {
    const [event] = stack.events();
    assert(event.summary === "標準服務｜王小明", event.summary);
    assert(event.start === taipeiMs(tomorrow, "17:00") && event.end === taipeiMs(tomorrow, "18:00") && event.timeZone === "Asia/Taipei", JSON.stringify(event));
    for (const part of ["服務：標準服務（60 分鐘）", "顧客：王小明", "電話：+886912345678", "Email: ming@example.com", `預約編號：${first.booking.code}`]) assert(event.description.includes(part), `description lacks ${part}:\n${event.description}`);
    assert(event.extendedProperties?.private?.bookingCode === first.booking.code, "booking code stored with the event");
    assert(event.location === "台北市大安區忠孝東路四段 1 號 3 樓", event.location);
  });

  await step("the customer gets a calendar invite by e-mail, the shop a notice, each exactly once", async () => {
    await waitFor(() => stack.mails.length >= 2, "the two e-mails");
    await new Promise((done) => setTimeout(done, 400));
    assert(stack.mails.length === 2, `${stack.mails.length} e-mails`);
    const customer = stack.mails.find((m) => toOf(m) === "ming@example.com");
    const shop = stack.mails.find((m) => toOf(m) === "owner@shop.example");
    assert(customer && shop, `recipients: ${stack.mails.map(toOf)}`);
    const ics = unfold(calendarOf(customer));
    for (const part of ["METHOD:REQUEST", `UID:${first.booking.code}@`, dtstart(tomorrow, "17:00"), "SUMMARY:晨光小舖｜標準服務", "TRIGGER:-PT60M", "mailto:ming@example.com", "mailto:bot@gmail.example"]) assert(ics.includes(part), `the invite lacks ${part}:\n${ics}`);
    assert(customer.parsed.subject.startsWith("預約成功：晨光小舖｜標準服務｜"), customer.parsed.subject);
    assert((customer.parsed.html || "").includes("加入 Google 日曆"), "the Add to Google Calendar button");
    assert(calendarOf(shop) === "", "the shop's calendar is written through Google: its e-mail carries no second copy of the event");
    assert(shop.parsed.text.includes("王小明") && shop.parsed.text.includes("+886912345678"), "the shop sees who booked");
    assert(first.invite.state === "sent" && first.invite.recipients[0] === "m***@example.com", JSON.stringify(first.invite));
  });

  await step("the page's calendar download is signed and carries no personal data", async () => {
    const response = await fetch(`${stack.appBase}${first.booking.icsUrl}`);
    const ics = unfold(await response.text());
    assert(response.status === 200 && ics.includes("METHOD:PUBLISH") && ics.includes(dtstart(tomorrow, "17:00")), ics);
    assert(!ics.includes("王小明") && !ics.includes("0912"), "no personal data");
    assert((await fetch(`${stack.appBase}${first.booking.icsUrl.replace(/&s=./, "&s=X")}`)).status === 404, "tampered link");
  });

  await step("a block the owner adds in Google Calendar afterwards is respected immediately", async () => {
    const a = await start();
    const card = (await say(a.sessionId, "明天上午十點標準服務")).proposal;
    assert(card, "a card for 10:00");
    stack.busy(tomorrow, "10:00", "11:00", "臨時會議");
    const refused = await confirm(a.sessionId, card, ming);
    assert(refused.status === 409 && refused.data.code === "slot_taken", JSON.stringify(refused));
    const again = await say(a.sessionId, "明天上午十點");
    assert(again.proposal === undefined && again.text.includes("10:00 目前無法預約"), again.text);
    assert(stack.events().length === 1, "nothing was written");
  });

  await step("when Google is down the chat says so and recovers by itself", async () => {
    const a = await start();
    stack.google.fail({ on: "freebusy", status: 503 });
    const down = await say(a.sessionId, "後天下午標準服務");
    assert(down.text.includes("目前無法讀取店家的行事曆") && down.text.includes("+886 2 2345 6789"), down.text);
    const up = await say(a.sessionId, "後天下午兩點");
    assert(up.proposal?.timeLabel === "14:00", up.text);
  });

  await step("a booking whose answer was lost on the way is recognised, not booked twice", async () => {
    const a = await start();
    const card = (await say(a.sessionId, `${later} 11:00 標準服務`)).proposal;
    assert(card && card.timeLabel === "11:00", "a card for 11:00");
    const before = stack.events().length;
    stack.google.fail({ on: "insert", status: 503, afterStoring: true });
    const unsure = await confirm(a.sessionId, card, ming);
    assert(unsure.status === 502 && unsure.data.next === "retry" && unsure.data.message.includes("不會重複預約"), JSON.stringify(unsure));
    assert(stack.events().length === before + 1, "the event did get through");
    const sure = await confirm(a.sessionId, card, ming);
    assert(sure.status === 200 && sure.data.ok, JSON.stringify(sure));
    assert(stack.events().length === before + 1, "still one event");
  });

  await step("English works from end to end", async () => {
    const s = await start("en");
    assert(s.text.startsWith("Hi! Welcome to Morning Light Shop") && s.shop.name === "Morning Light Shop", s.text);
    const reply = await say(s.sessionId, `an advisory session on ${later} at 16:00`, "en");
    assert(reply.proposal?.serviceName === "Advisory session" && reply.proposal.timeLabel === "4:00 PM" && reply.proposal.endLabel === "4:45 PM", JSON.stringify(reply));
    const done = await confirm(s.sessionId, reply.proposal, { name: "Ada Lovelace", phone: "+886 912 000 111", email: "ada@example.com" });
    assert(done.data.ok && done.data.text.startsWith("Booked! Advisory session"), JSON.stringify(done.data));
    await waitFor(() => stack.mails.some((m) => toOf(m) === "ada@example.com"), "Ada's invite");
    const mail = stack.mails.find((m) => toOf(m) === "ada@example.com");
    assert(mail.parsed.subject.startsWith("Booking confirmed: Advisory session at Morning Light Shop"), mail.parsed.subject);
  });

  await step("no personal data in the server log", async () => {
    const log = stack.logs.chat;
    for (const secret of ["王小明", "ming@example.com", "0912 345 678", "912345678", "Ada Lovelace", "ada@example.com"]) assert(!log.includes(secret), `the log contains ${secret}`);
  });

  console.log("\nWith an AI model: the model works the tools, the server does the rest…");
  aiStack = await startStack({
    decide: (messages) => {
      const last = messages.at(-1);
      const day = taipeiDate(1);
      if (last.role === "user") return toolCall("check_availability", { service_id: "standard", date: day, preferred_time: "11:00" });
      if (last.role === "tool" && JSON.parse(last.content).open_times) return toolCall("propose_booking", { service_id: "standard", date: day, time: "11:00" });
      return { role: "assistant", content: "好的，明天 11:00 標準服務可以預約，請在下方確認。" };
    },
  });
  await step("an OpenAI-compatible model checks the calendar and proposes a time; the customer confirms", async () => {
    const s = (await aiStack.post("/api/sessions", { shop: SHOP, lang: "zh-TW", timeZone: "Asia/Taipei" })).data;
    assert(s.brain === "llm", `brain ${s.brain}`);
    const reply = (await aiStack.post("/api/chat", { sessionId: s.sessionId, message: "明天上午十一點標準服務", lang: "zh-TW" })).data;
    assert(reply.brain === "llm" && reply.text.startsWith("好的！「標準服務」") && reply.text.includes("11:00（60 分鐘）可以預約") && reply.proposal?.timeLabel === "11:00", JSON.stringify(reply));
    const done = await aiStack.post(`/api/proposals/${reply.proposal.id}/confirm`, { sessionId: s.sessionId, name: "陳小美", phone: "0933 111 222", email: "mei@example.com" });
    assert(done.status === 200 && done.data.ok, JSON.stringify(done));
    assert(aiStack.events().length === 1 && aiStack.events()[0].start === taipeiMs(taipeiDate(1), "11:00"), "the event");
  });

  console.log("\nThrough the owner's Apps Script bridge: the real Code.gs behind a fake web app…");
  bridgeStack = await startStack({ calendar: "script", env: { OWNER_CALENDAR_EMAIL: "phone@gmail.example" } });
  bridgeStack.busy(tomorrow, "14:00", "17:00", "加長服務 林小姐");
  await step("bridge mode: the status page and the chat use the owner's calendar, not the demo one", async () => {
    const status = await (await fetch(`${bridgeStack.appBase}/api/status`)).json();
    assert(status.calendar.mode === "script" && status.calendar.shops[0].ok === true && status.mail.mode === "script", JSON.stringify(status));
    assert(status.calendar.shops[0].detail.includes("Apps Script bridge"), JSON.stringify(status.calendar));
    const s = (await bridgeStack.post("/api/sessions", { shop: SHOP, lang: "zh-TW", timeZone: "Asia/Taipei" })).data;
    assert(s.demo === false && s.shop.starters["zh-TW"].length === 4, JSON.stringify(s));
  });
  await step("bridge mode: a taken time gets alternatives; a free one is booked, Google invites the customer and the owner is mailed", async () => {
    const s = (await bridgeStack.post("/api/sessions", { shop: SHOP, lang: "zh-TW", timeZone: "Asia/Taipei" })).data;
    const chat = async (message) => (await bridgeStack.post("/api/chat", { sessionId: s.sessionId, message, lang: "zh-TW" })).data;
    const taken = await chat("明天下午三點標準服務");
    assert(!taken.proposal && taken.suggestions.includes("17:00") && !taken.suggestions.includes("15:00"), JSON.stringify(taken));
    const card = (await chat("17:00")).proposal;
    assert(card && card.timeLabel === "17:00", "a card for 17:00");
    const done = await bridgeStack.post(`/api/proposals/${card.id}/confirm`, { sessionId: s.sessionId, ...ming });
    assert(done.status === 200 && done.data.ok && done.data.invite.mode === "calendar" && done.data.invite.state === "sent", JSON.stringify(done));
    const [event, ...others] = bridgeStack.events();
    assert(others.length === 0 && event.summary === "標準服務｜王小明" && event.start === taipeiMs(tomorrow, "17:00") && event.sendUpdates === "all", JSON.stringify(event));
    assert(event.attendees.some((a) => a.email === "ming@example.com"), "the customer is a guest of the event, so Google e-mails the invitation");
    assert(event.attendees.some((a) => a.email === "phone@gmail.example" && !a.self && !a.organizer), "and so is the owner's phone-calendar account (OWNER_CALENDAR_EMAIL)");
    await waitFor(() => bridgeStack.bridge.mails.length >= 1, "the owner's notice");
    const [notice] = bridgeStack.bridge.mails;
    assert(bridgeStack.bridge.mails.length === 1 && notice.to.join() === bridgeStack.bridge.owner && notice.replyTo === "ming@example.com" && notice.subject.startsWith("新預約：標準服務｜王小明"), JSON.stringify(notice));
    const file = notice.attachments?.[0];
    assert(notice.attachments?.length === 1 && file.name === "booking.ics" && file.contentType === "text/calendar", `the notice carries the booking as booking.ics: ${JSON.stringify(notice.attachments)}`);
    for (const part of ["METHOD:PUBLISH", `UID:${event.id}@google.com`, "SUMMARY:標準服務｜王小明", `DTSTART:${new Date(taipeiMs(tomorrow, "17:00")).toISOString().replace(/[-:]|\.\d{3}/g, "")}`, "TRIGGER:-PT60M"]) assert(unfold(file.content).includes(part), `${part} in the calendar file`);
    assert(bridgeStack.mails.length === 0, "no e-mail of ours went anywhere else");
  });
  await step("bridge mode: a customer who leaves the e-mail blank is booked, and Google invites the owner's phone-calendar account instead", async () => {
    const s = (await bridgeStack.post("/api/sessions", { shop: SHOP, lang: "zh-TW", timeZone: "Asia/Taipei" })).data;
    const card = (await bridgeStack.post("/api/chat", { sessionId: s.sessionId, message: "明天下午六點標準服務", lang: "zh-TW" })).data.proposal;
    assert(card && card.timeLabel === "18:00", "a card for 18:00");
    const done = await bridgeStack.post(`/api/proposals/${card.id}/confirm`, { sessionId: s.sessionId, name: "陳大文", phone: "0922 333 444" });
    assert(done.status === 200 && done.data.ok && done.data.invite.state === "skipped" && done.data.invite.reason === "no_email", JSON.stringify(done));
    assert(!JSON.stringify(done.data).includes("phone@gmail.example"), "the owner's address is not shown to the customer");
    const event = bridgeStack.events().find((e) => e.start === taipeiMs(tomorrow, "18:00"));
    assert(event && event.sendUpdates === "all" && event.attendees.some((a) => a.email === "phone@gmail.example" && !a.self && !a.organizer), JSON.stringify(event));
    assert(!event.attendees.some((a) => a.email === "ming@example.com"), "and nobody else is invited");
    await waitFor(() => bridgeStack.bridge.mails.length >= 2, "the owner's second notice");
    const second = bridgeStack.bridge.mails[1];
    const secondFile = second.attachments?.[0];
    assert(second.subject.startsWith("新預約：標準服務｜陳大文") && second.attachments?.length === 1 && secondFile.name === "booking.ics" && unfold(secondFile.content).includes(`UID:${event.id}@google.com`), `the notice of a booking without an e-mail address carries its file too: ${JSON.stringify(second.attachments)}`);
  });
  await step("bridge mode: no personal data in the server log, and the secret appears nowhere", async () => {
    const log = bridgeStack.logs.chat;
    for (const secret of ["王小明", "ming@example.com", "0912 345 678", "912345678", "陳大文", "922333444", "phone@gmail.example", bridgeStack.bridge.secret]) assert(!log.includes(secret), `the log contains ${secret}`);
  });
} catch {
  failed = true;
  stack?.printLogs();
  bridgeStack?.printLogs();
} finally {
  await bridgeStack?.stop();
  await aiStack?.stop();
  await stack?.stop();
}
console.log(failed ? "\n\x1b[31mIntegration FAILED\x1b[0m" : `\n\x1b[32mAll ${results.length} integration steps passed.\x1b[0m`);
process.exit(failed ? 1 : 0);
