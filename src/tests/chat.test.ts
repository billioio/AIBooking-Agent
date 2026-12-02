import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmError, type ChatMessage, type LlmClient } from "../chat/llm";
import type { SessionStart, TurnResult } from "../chat/views";
import type { Lang } from "../core/types";
import { at, callTools, CALENDAR_ID, makeApp, makeShops, NOW, say, ScriptedLlm, toOf, TOMORROW, type AppOptions, type TestApp } from "./helpers";

async function withApp(options: AppOptions, fn: (app: TestApp) => Promise<void>): Promise<void> {
  const app = await makeApp({ smtp: false, ...options });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

async function open(app: TestApp, lang: Lang = "zh-TW", timeZone = "Asia/Taipei"): Promise<SessionStart> {
  const session = await app.chat.createSession(app.shop.id, { lang, timeZone });
  assert.ok("sessionId" in session, "the shop exists");
  return session;
}

async function talk(app: TestApp, id: string, text: string, lang?: Lang): Promise<TurnResult> {
  const reply = await app.chat.message(id, text, lang);
  assert.ok(!("error" in reply), "the chat is still there");
  return reply;
}

const ming = { name: "王小明", phone: "0912 345 678", email: "ming@example.com" };
const busyAfternoon = (app: TestApp): void => app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "14:00"), at(TOMORROW, "17:00"), "加長服務");

// ---------- starting a chat ----------

test("a chat starts with the shop's greeting and its services as quick replies", async () => {
  await withApp({}, async (app) => {
    const s = await open(app);
    assert.equal(s.brain, "guided");
    assert.equal(s.demo, false);
    assert.equal(s.lang, "zh-TW");
    assert.ok(s.text.includes("「晨光小舖」") && s.text.includes("標準服務（60 分鐘・NT$ 800）") && s.text.includes("尊榮服務（150 分鐘・NT$ 3,000 起）"));
    assert.ok(s.text.includes("例如：「明天下午三點標準服務」"), "the example in the greeting is one of the shop's own services");
    assert.deepEqual(s.suggestions, ["標準服務", "加長服務", "專屬顧問", "尊榮服務"]);
    assert.deepEqual(s.shop.names, { "zh-TW": "晨光小舖", en: "Morning Light Shop" });
    assert.equal(s.shop.services[0]!.price, "NT$ 800");
    assert.equal(s.notice, undefined);
    const en = await open(app, "en");
    assert.ok(en.text.startsWith("Hi! Welcome to Morning Light Shop") && en.text.includes("Standard service (60 min, NT$ 800)") && en.text.includes("for example “Standard service tomorrow at 3pm”"));
    assert.ok(en.text.includes("Extended service (120 min, NT$ 2,400+)") && !en.text.includes("起"), en.text);
    assert.deepEqual(en.suggestions, ["Standard service", "Extended service", "Advisory session", "Premium service"]);
    assert.deepEqual(await app.chat.createSession("no-such-shop"), { error: "unknown_shop" });
  });
});

test("the demo calendar is flagged, and an unreachable calendar is mentioned up front", async () => {
  await withApp({ calendar: "demo" }, async (app) => assert.equal((await open(app)).demo, true));
  await withApp({}, async (app) => {
    app.google!.fail({ on: "freebusy", status: 503, times: 5 });
    const s = await open(app);
    assert.ok(s.notice?.includes("目前無法讀取店家的行事曆") && s.notice.includes("+886 2 2345 6789"));
  });
});

// ---------- guided mode, Chinese ----------

test("guided: simplified Chinese is understood like traditional, in service names and in their other names", async () => {
  await withApp({}, async (app) => {
    const ask = async (text: string): Promise<TurnResult> => talk(app, (await open(app)).sessionId, text);
    const card = await ask("明天下午2点30分标准服务");
    assert.deepEqual([card.proposal?.serviceName, card.proposal?.dateLabel, card.proposal?.timeLabel], ["標準服務", "12/2（週三）", "14:30"], card.text);
    assert.equal((await ask("我想预约明天下午两点半标准服务")).proposal?.timeLabel, "14:30");
    assert.deepEqual([(await ask("后天上午10点尊荣服务")).proposal?.serviceName, (await ask("想订明天下午三点的专属顾问")).proposal?.serviceName], ["尊榮服務", "專屬顧問"]);
    assert.equal((await ask("我要预约周五下午3点标准方案")).proposal?.timeLabel, "15:00");
    const soonest = await ask("最快什么时候可以预约加长服务？");
    assert.ok(soonest.text.startsWith("「加長服務」") && soonest.text.includes("最快"), soonest.text);
    assert.ok((await ask("重新开始")).text.startsWith("好的，我們重新開始"));
    assert.match((await ask("我想改约时间")).text, /目前無法在這裡更改或取消預約/);
  });
});

// A shop that writes 髮 in a service name (a hair salon, say) is also found by the common spelling 發 and by simplified 发.
test("guided: a service written with 髮 is found as 剪發 and as simplified 剪发 too", async () => {
  const salon = makeShops((raw) => {
    raw.services = [
      { id: "cut", name: "剪髮", nameEn: "Haircut", durationMinutes: 60, price: "NT$ 800", aliases: ["剪頭髮"] },
      { id: "perm", name: "燙髮", nameEn: "Perm", durationMinutes: 150, price: "NT$ 3,000 起" },
    ];
  });
  await withApp({ shops: salon }, async (app) => {
    const ask = async (text: string): Promise<TurnResult> => talk(app, (await open(app)).sessionId, text);
    for (const words of ["明天下午2点30分剪发", "明天下午2點30分剪發", "明天下午2點30分剪髮", "我要预约明天下午2点30分剪头发"]) {
      const card = await ask(words);
      assert.deepEqual([card.proposal?.serviceName, card.proposal?.timeLabel], ["剪髮", "14:30"], `${words}: ${card.text}`);
    }
    assert.equal((await ask("后天上午10点烫发")).proposal?.serviceName, "燙髮");
  });
});

test("guided: one Chinese sentence, a taken time, then a tap on a suggestion gives a confirmation card", async () => {
  await withApp({}, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app);
    const taken = await talk(app, sessionId, "我想預約明天下午三點標準服務");
    assert.equal(taken.proposal, undefined);
    assert.ok(taken.text.includes("12/2（週三） 15:00 目前無法預約"), taken.text);
    assert.deepEqual(taken.suggestions, ["12:30", "13:00", "17:00", "17:30"]);
    const card = await talk(app, sessionId, "17:00");
    assert.ok(card.proposal);
    assert.deepEqual(
      { service: card.proposal.serviceName, date: card.proposal.dateLabel, time: card.proposal.timeLabel, end: card.proposal.endLabel, minutes: card.proposal.durationMinutes, price: card.proposal.price, zone: card.proposal.zone },
      { service: "標準服務", date: "12/2（週三）", time: "17:00", end: "18:00", minutes: 60, price: "NT$ 800", zone: undefined },
    );
    assert.ok(card.text.includes("「標準服務」12/2（週三） 17:00（60 分鐘）可以預約"));
    assert.equal(card.proposal.shopName, "晨光小舖");
    assert.equal(card.proposal.address, "台北市大安區忠孝東路四段 1 號 3 樓");
  });
});

test("guided: a free time asked in one sentence goes straight to the card, and the service's length decides what fits", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const card = await talk(app, sessionId, "明天晚上六點標準服務");
    assert.deepEqual([card.proposal?.serviceName, card.proposal?.timeLabel, card.proposal?.endLabel], ["標準服務", "18:00", "19:00"]);
    const premium = await talk(app, (await open(app)).sessionId, "明天晚上六點尊榮服務");
    assert.equal(premium.proposal, undefined);
    assert.ok(premium.text.includes("18:00 目前無法預約"), "a 150-minute service at 18:00 would end after closing");
    assert.deepEqual(premium.suggestions, ["16:00", "16:30", "17:00", "17:30"]);
  });
});

test("guided: step by step with quick replies: service, day, time", async () => {
  await withApp({}, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app);
    const askService = await talk(app, sessionId, "你好");
    assert.ok(askService.text.startsWith("請問想預約哪一項服務"));
    assert.deepEqual(askService.suggestions, ["標準服務", "加長服務", "專屬顧問", "尊榮服務"]);
    const askDate = await talk(app, sessionId, "標準服務");
    assert.equal(askDate.text, "想預約哪一天的「標準服務」？");
    assert.deepEqual(askDate.suggestions.slice(0, 3), ["今天", "明天", "12/3（週四）"]);
    assert.equal(askDate.suggestions.length, 6);
    const askTime = await talk(app, sessionId, "明天");
    assert.ok(askTime.text.includes("12/2（週三）「標準服務」（60 分鐘）有以下空檔"));
    assert.ok(askTime.suggestions.length === 8 && askTime.suggestions[0] === "10:00" && !askTime.suggestions.includes("15:00"));
    const card = await talk(app, sessionId, askTime.suggestions[0]!);
    assert.equal(card.proposal?.timeLabel, "10:00");
  });
});

test("guided: today only offers times after the minimum notice", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "今天標準服務");
    assert.ok(reply.suggestions[0] === "15:30", reply.suggestions.join(","));
  });
});

test("guided: a full day leads to the next free days, and a tap on one of them books it", async () => {
  await withApp({}, async (app) => {
    app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "10:00"), at(TOMORROW, "20:00"), "公休");
    const { sessionId } = await open(app);
    const full = await talk(app, sessionId, "明天標準服務");
    assert.ok(full.text.startsWith("12/2（週三） 已經沒有空檔了。最近有空的時段：12/3（週四） 10:00、"), full.text);
    assert.ok(full.suggestions[0]!.startsWith("12/3（週四） 10:00"));
    const card = await talk(app, sessionId, full.suggestions[0]!);
    assert.ok(card.proposal && card.proposal.date === "2026-12-03" && card.proposal.timeLabel === "10:00");
  });
});

test("guided: closed days, past dates and dates too far ahead are explained", async () => {
  const shops = makeShops((s) => (s.hours = { default: ["10:00-20:00"], mon: [] }));
  await withApp({ shops }, async (app) => {
    const { sessionId } = await open(app);
    const closed = await talk(app, sessionId, "下週一標準服務");
    assert.ok(closed.text.includes("12/7（週一） 店休或不開放預約。營業時間：週二至週日 10:00–20:00；週一公休"), closed.text);
    assert.ok(!closed.suggestions.includes("12/7（週一）"));
    const far = await talk(app, sessionId, "2027年3月1日");
    assert.ok(far.text.includes("目前只開放預約到 12/31（週四）"), far.text);
    const past = await talk(app, sessionId, "2026-11-20");
    assert.ok(past.text.includes("已經過了"), past.text);
  });
});

test("guided: a time outside the opening hours is not offered", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "明天晚上十一點標準服務");
    assert.ok(reply.text.includes("23:00 目前無法預約") && reply.suggestions.length === 4 && reply.suggestions.at(-1) === "19:00", reply.text);
  });
});

test("guided: two services in one message, an unknown one, a reset and a request to change a booking", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const both = await talk(app, sessionId, "加長服務加專屬顧問");
    assert.ok(both.text.includes("「加長服務」還是「專屬顧問」") && both.suggestions.length === 2);
    const lost = await talk(app, sessionId, "我想要一隻狗");
    assert.ok(lost.text.startsWith("我不確定您想預約哪一項服務。請問想預約哪一項服務？"));
    await talk(app, sessionId, "專屬顧問");
    const reset = await talk(app, sessionId, "重新開始");
    assert.equal(reset.text, "好的，我們重新開始。請問想預約哪一項服務？");
    const change = await talk(app, sessionId, "我要取消預約");
    assert.ok(change.text.includes("無法在這裡更改或取消預約") && change.text.includes("（+886 2 2345 6789）"));
  });
});

test("guided: a shop with one service never asks which", async () => {
  const shops = makeShops((s) => (s.services = [(s.services as Array<Record<string, unknown>>)[0]!]));
  await withApp({ shops }, async (app) => {
    const s = await open(app);
    assert.deepEqual(s.suggestions.slice(0, 2), ["今天", "明天"]);
    const card = await talk(app, s.sessionId, "明天下午四點");
    assert.equal(card.proposal?.timeLabel, "16:00");
  });
});

test("guided: English works too, with English labels", async () => {
  await withApp({}, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app, "en");
    const taken = await talk(app, sessionId, "a standard service tomorrow at 3pm");
    assert.ok(taken.text.startsWith("3:00 PM on Wed 2 Dec isn't available"), taken.text);
    assert.deepEqual(taken.suggestions, ["12:30 PM", "1:00 PM", "5:00 PM", "5:30 PM"]);
    const card = await talk(app, sessionId, "5:00 PM");
    assert.deepEqual({ service: card.proposal?.serviceName, date: card.proposal?.dateLabel, time: card.proposal?.timeLabel }, { service: "Standard service", date: "Wed 2 Dec", time: "5:00 PM" });
  });
});

test("the price follows the customer's language when the shop gives both", async () => {
  await withApp({}, async (app) => {
    const en = await open(app, "en");
    assert.equal((await talk(app, en.sessionId, "extended service tomorrow at 10am")).proposal?.price, "NT$ 2,400+");
    const zh = await open(app);
    assert.equal((await talk(app, zh.sessionId, "明天上午十點加長服務")).proposal?.price, "NT$ 2,400 起");
  });
});

// ---------- the four cards on the first screen ----------

test("the chat page gets its first-screen cards, tagline and theme from the shop", async () => {
  await withApp({}, async (app) => {
    const { shop } = await open(app);
    assert.deepEqual(shop.starters["zh-TW"], [
      { title: "查詢空檔", text: "我想預約這週六下午 2 點的標準服務，有空檔嗎？" },
      { title: "最快時段", text: "最快什麼時候可以預約加長服務？" },
      { title: "週末下午", text: "這個週末下午有空檔嗎？想預約專屬顧問" },
      { title: "服務與價格", text: "有哪些服務和價格？" },
    ]);
    assert.deepEqual(shop.starters.en.map((c) => c.title), ["Check availability", "Earliest time", "Weekend afternoon", "Services & prices"]);
    assert.equal(shop.avatar, "🛍️");
    assert.equal(shop.themeColor, "#d6336c");
    assert.equal(shop.taglines?.["zh-TW"], "線上預約・即時確認");
    assert.match(shop.hours["zh-TW"], /10:00–20:00/);
    // a shop's own cards win, and an English card falls back to the Chinese text
    const own = makeShops((raw) => Object.assign(raw, { starters: [{ title: "預約標準服務", text: "我要標準服務", titleEn: "Standard service" }] }));
    await withApp({ shops: own }, async (custom) => {
      const view = (await open(custom)).shop;
      assert.deepEqual(view.starters["zh-TW"], [{ title: "預約標準服務", text: "我要標準服務" }]);
      assert.deepEqual(view.starters.en, [{ title: "Standard service", text: "我要標準服務" }]);
    });
  });
});

test("card 1: 'this Saturday at 2 pm for a standard service' goes straight to the confirmation card", async () => {
  await withApp({}, async (app) => {
    const { sessionId, shop } = await open(app);
    const card = await talk(app, sessionId, shop.starters["zh-TW"][0]!.text);
    assert.deepEqual({ service: card.proposal?.serviceName, date: card.proposal?.date, time: card.proposal?.timeLabel }, { service: "標準服務", date: "2026-12-05", time: "14:00" });
    // and when 14:00 on Saturday is taken it offers the nearest times instead
    const busy = await makeApp({ smtp: false });
    try {
      busy.google!.addBusy(CALENDAR_ID, at("2026-12-05", "13:00"), at("2026-12-05", "15:00"), "x");
      const { sessionId: id } = await open(busy);
      const taken = await talk(busy, id, "我想預約這週六下午 2 點的標準服務，有空檔嗎？");
      assert.equal(taken.proposal, undefined);
      assert.ok(taken.text.includes("14:00") && taken.suggestions.includes("12:00") && taken.suggestions.includes("15:00"), JSON.stringify(taken));
    } finally {
      await busy.close();
    }
  });
});

test("card 2: 'the earliest time for an extended service' lists the first free times, which can be tapped", async () => {
  await withApp({}, async (app) => {
    const { sessionId, shop } = await open(app);
    const reply = await talk(app, sessionId, shop.starters["zh-TW"][1]!.text);
    assert.ok(reply.text.includes("「加長服務」（120 分鐘）最快可以預約"), reply.text);
    // now is Tue 13:13 and the shop needs two hours' notice: the first start is 15:30
    assert.deepEqual(reply.suggestions.slice(0, 5), ["12/1（週二） 15:30", "12/1（週二） 16:00", "12/1（週二） 16:30", "12/1（週二） 17:00", "12/2（週三） 10:00"]);
    assert.equal(reply.suggestions.length, 8);
    const card = await talk(app, sessionId, reply.suggestions[0]!);
    assert.deepEqual({ service: card.proposal?.serviceName, date: card.proposal?.date, time: card.proposal?.time }, { service: "加長服務", date: "2026-12-01", time: "15:30" });
  });
});

test("card 2 with a busy shop: the earliest times skip what the calendar says is taken", async () => {
  await withApp({}, async (app) => {
    app.google!.addBusy(CALENDAR_ID, at("2026-12-01", "14:00"), at("2026-12-02", "12:00"), "away");
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "最快什麼時候可以預約標準服務？");
    assert.equal(reply.suggestions[0], "12/2（週三） 12:00", reply.text);
  });
});

test("card 3: 'this weekend afternoon for a premium service' shows the free afternoon times of Saturday and Sunday", async () => {
  await withApp({}, async (app) => {
    app.google!.addBusy(CALENDAR_ID, at("2026-12-05", "12:00"), at("2026-12-05", "15:00"), "x");
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "這個週末下午有空檔嗎？想預約尊榮服務");
    assert.ok(reply.text.startsWith("這個週末下午「尊榮服務」（150 分鐘）有以下空檔"), reply.text);
    const saturday = reply.suggestions.filter((s) => s.startsWith("12/5"));
    const sunday = reply.suggestions.filter((s) => s.startsWith("12/6"));
    assert.ok(saturday.length > 0 && sunday.length > 0);
    for (const chip of reply.suggestions) {
      const time = chip.slice(-5);
      assert.ok(time >= "12:00" && time < "18:00", `${chip} is not in the afternoon`);
      if (chip.startsWith("12/5")) assert.ok(time >= "15:00", `${chip} clashes with the busy block`);
    }
    const card = await talk(app, sessionId, sunday[0]!);
    assert.equal(card.proposal?.date, "2026-12-06");
  });
});

test("card 3 when the shop is closed at weekends: it says so and offers the next open days", async () => {
  const closed = makeShops((raw) => Object.assign(raw, { hours: { default: ["10:00-20:00"], sat: [], sun: [] } }));
  await withApp({ shops: closed }, async (app) => {
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "這個週末下午有空檔嗎？想預約尊榮服務");
    assert.ok(reply.text.includes("這個週末下午已經沒有「尊榮服務」的空檔"), reply.text);
    assert.ok(reply.suggestions[0]?.startsWith("12/7（週一）"), JSON.stringify(reply.suggestions));
  });
});

test("card 4: services and prices are listed, and one service's price starts a booking", async () => {
  await withApp({}, async (app) => {
    const { sessionId, shop } = await open(app);
    const menu = await talk(app, sessionId, shop.starters["zh-TW"][3]!.text);
    assert.ok(menu.text.startsWith("我們提供以下服務："));
    for (const line of ["• 標準服務・60 分鐘・NT$ 800", "• 加長服務・120 分鐘・NT$ 2,400 起", "• 專屬顧問・45 分鐘・NT$ 1,200", "• 尊榮服務・150 分鐘・NT$ 3,000 起"]) assert.ok(menu.text.includes(line), line);
    assert.deepEqual(menu.suggestions, ["標準服務", "加長服務", "專屬顧問", "尊榮服務"]);
    const one = await talk(app, sessionId, "標準服務多少錢？");
    assert.equal(one.text, "您問的服務如下：\n• 標準服務・60 分鐘・NT$ 800\n想預約的話，請告訴我哪一天。");
    assert.ok(one.suggestions.includes("明天"));
    const card = await talk(app, sessionId, "明天下午三點");
    assert.deepEqual({ service: card.proposal?.serviceName, time: card.proposal?.time }, { service: "標準服務", time: "15:00" });
  });
});

test("the starter cards work in English too", async () => {
  await withApp({}, async (app) => {
    const { sessionId, shop } = await open(app, "en");
    const [check, earliest, weekend, menu] = shop.starters.en.map((c) => c.text);
    const card = await talk(app, sessionId, check!);
    assert.deepEqual({ service: card.proposal?.serviceName, date: card.proposal?.date, time: card.proposal?.timeLabel }, { service: "Standard service", date: "2026-12-05", time: "2:00 PM" });
    const soon = await talk(app, sessionId, earliest!);
    assert.ok(soon.text.startsWith("The earliest free times for Extended service (120 min): "), soon.text);
    assert.equal(soon.suggestions[0], "Tue 1 Dec 3:30 PM");
    const free = await talk(app, sessionId, weekend!);
    assert.ok(free.text.startsWith("Free times for Advisory session (45 min) this weekend afternoon: "), free.text);
    assert.ok(free.suggestions.every((s) => /^(Sat 5 Dec|Sun 6 Dec) /.test(s)));
    const prices = await talk(app, sessionId, menu!);
    assert.ok(prices.text.startsWith("Here's what we offer:") && prices.text.includes("• Extended service · 120 min · NT$ 2,400+"), prices.text);
  });
});

test("asking for the soonest time before naming a service asks for the service, then answers", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const ask = await talk(app, sessionId, "最快什麼時候有空？");
    assert.ok(ask.text.startsWith("請問想預約哪一項服務"), ask.text);
    assert.ok(!ask.text.includes("我不確定"), "it is not lost, it only needs the service");
    const answer = await talk(app, sessionId, "尊榮服務");
    assert.ok(answer.text.includes("「尊榮服務」（150 分鐘）最快可以預約"), answer.text);
    // naming a day afterwards drops the "soonest" request
    const day = await talk(app, sessionId, "後天");
    assert.ok(day.text.startsWith("12/3（週四）「尊榮服務」"), day.text);
  });
});

test("the shop's own prices and durations answer questions about duration too", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "加長服務要多久？");
    assert.equal(reply.text, "您問的服務如下：\n• 加長服務・120 分鐘・NT$ 2,400 起\n想預約的話，請告訴我哪一天。");
  });
});

test("AI: the model can ask for the afternoon only, and for the earliest times first", async () => {
  const llm = new ScriptedLlm([
    callTools({ name: "check_availability", args: { service_id: "premium", date: "2026-12-05", part_of_day: "afternoon" } }, { name: "suggest_slots", args: { service_id: "standard", earliest_first: true, part_of_day: "evening" } }),
    say("ok"),
  ]);
  await withApp({ llm }, async (app) => {
    app.google!.addBusy(CALENDAR_ID, at("2026-12-05", "12:00"), at("2026-12-05", "14:00"), "x");
    const { sessionId } = await open(app);
    await talk(app, sessionId, "Saturday afternoon premium service, and the earliest evening standard service");
    const results = llm.requests[1]!.filter((m) => m.role === "tool").map((m) => JSON.parse(String((m as { content: string }).content)) as Record<string, unknown>);
    const afternoon = results[0]!.open_times as string[];
    assert.ok(afternoon.length > 0 && afternoon.every((t) => t >= "14:00" && t < "18:00"), JSON.stringify(afternoon));
    const evening = (results[1]!.days as Array<{ times: string[] }>)[0]!.times;
    assert.deepEqual(evening, ["18:00", "18:30", "19:00"]);
  });
});

test("the language can change in the middle of a chat", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const zh = await talk(app, sessionId, "標準服務");
    assert.ok(zh.text.startsWith("想預約哪一天"));
    const en = await talk(app, sessionId, "tomorrow", "en");
    assert.ok(en.text.includes("Wed 2 Dec") && en.text.includes("are free"), en.text);
  });
});

test("a customer in another time zone sees the shop's time zone named", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app, "zh-TW", "America/Los_Angeles");
    const card = await talk(app, sessionId, "明天下午五點標準服務");
    assert.equal(card.proposal?.zone, "GMT+8");
  });
});

// ---------- the AI model ----------

const tomorrowStandard = { service_id: "standard", date: TOMORROW };

test("AI: past the daily cap the chat carries on in guided mode, and the model is not called again", async () => {
  const llm = new ScriptedLlm([say("第一個答案"), say("第二個答案"), say("第三個答案")]);
  await withApp({ llm, env: { LLM_MAX_TURNS_PER_DAY: "2" } }, async (app) => {
    const { sessionId } = await open(app);
    assert.equal((await talk(app, sessionId, "你好")).text, "第一個答案");
    assert.equal((await talk(app, sessionId, "有空嗎")).text, "第二個答案");
    const capped = await talk(app, sessionId, "標準服務");
    assert.equal(capped.brain, "guided");
    assert.ok(capped.text.startsWith("想預約哪一天的「標準服務」"), capped.text);
    assert.equal(capped.notice, undefined, "no scary notice: the customer just keeps being served");
    assert.equal(llm.requests.length, 2, "the model was asked twice, not three times");
    assert.ok(app.logs.some((line) => line.includes("daily limit of AI answers")), "the owner can see why");
    // a day later the allowance is back
    app.clock.now = new Date(app.clock.now.getTime() + 25 * 3_600_000);
    const next = await open(app);
    assert.equal((await talk(app, next.sessionId, "你好")).text, "第三個答案");
  });
});

test("AI: the model checks the calendar, proposes a card, and never sees the customer's contact details", async () => {
  const llm = new ScriptedLlm([
    callTools({ name: "check_availability", args: { ...tomorrowStandard, preferred_time: "17:00" } }),
    callTools({ name: "propose_booking", args: { ...tomorrowStandard, time: "17:00" } }),
    say("不客氣！"),
  ]);
  await withApp({ llm, smtp: true }, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "明天下午五點標準服務");
    assert.equal(reply.brain, "llm");
    assert.equal(reply.text, "好的！「標準服務」12/2（週三） 17:00（60 分鐘）可以預約。請在下方確認，填寫聯絡方式後按「確認預約」。");
    assert.equal(llm.requests.length, 2, "no third call just to word the sentence above the card");
    assert.ok(reply.proposal && reply.proposal.timeLabel === "17:00");

    const system = llm.requests[0]![0]!;
    assert.equal(system.role, "system");
    for (const expected of ["晨光小舖", "Mon–Sun 10:00–20:00", "standard: 標準服務 / Standard service, 60 min, NT$ 800", "Asia/Taipei", "2026-12-01"]) assert.ok(String(system.content).includes(expected), expected);
    const toolResult = JSON.parse(String(llm.requests[1]!.at(-1)!.content)) as { open_times: string[]; nearest_to_preferred: string[]; weekday: string };
    assert.ok(toolResult.open_times.includes("17:00") && !toolResult.open_times.includes("15:00"));
    assert.deepEqual(toolResult.nearest_to_preferred, ["17:00", "17:30", "18:00", "18:30"]);
    assert.equal(toolResult.weekday, "Wednesday");

    const done = await app.chat.confirm(sessionId, reply.proposal.id, ming);
    assert.ok(done.ok);
    await talk(app, sessionId, "謝謝");
    const everything = JSON.stringify(llm.requests);
    for (const secret of ["王小明", "0912", "ming@example.com", "+886912345678"]) assert.ok(!everything.includes(secret), `the model was sent "${secret}"`);
    assert.ok(everything.includes(`Booked: standard, ${TOMORROW} 17:00, booking code ${done.booking.code}`), "it is told what happened, without personal data");
  });
});

test("AI: tool errors guide the model: closed days, unknown services, taken times, a failing calendar", async () => {
  const seen: Array<Record<string, any>> = [];
  const llm = new ScriptedLlm([
    callTools(
      { name: "check_availability", args: { service_id: "other-service", date: TOMORROW } },
      { name: "check_availability", args: { service_id: "standard", date: "2026-12-07" } },
      { name: "propose_booking", args: { ...tomorrowStandard, time: "15:00" } },
      { name: "check_availability", args: { service_id: "standard" } },
      { name: "propose_booking", args: { ...tomorrowStandard, time: "9am" } },
      { name: "suggest_slots", args: { service_id: "standard", from_date: TOMORROW } },
    ),
    (messages) => {
      for (const message of messages.slice(-6)) seen.push(JSON.parse(String(message.content)) as Record<string, any>);
      return { role: "assistant", content: "ok" };
    },
  ]);
  const shops = makeShops((s) => (s.hours = { default: ["10:00-20:00"], mon: [] }));
  await withApp({ llm, shops }, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app);
    const reply = await talk(app, sessionId, "test");
    assert.equal(reply.text, "ok");
    const [unknownService, closedDay, taken, missing, badTime, suggestions] = seen;
    assert.equal(unknownService!.error, "unknown_service");
    assert.deepEqual(unknownService!.valid_service_ids, ["standard", "extended", "advisory", "premium"]);
    assert.equal(closedDay!.error, "date_closed");
    assert.equal(closedDay!.opening_hours, "Tue–Sun 10:00–20:00; closed Mon");
    assert.equal(taken!.error, "not_available");
    assert.deepEqual(taken!.nearest_open_times, ["12:30", "13:00", "17:00", "17:30"]);
    assert.equal(missing!.error, "missing_arguments");
    assert.equal(badTime!.error, "invalid_time");
    assert.equal(suggestions!.days[0].date, TOMORROW);
    assert.ok(suggestions!.days[0].times.every((t: string) => !["14:00", "15:00", "16:00"].includes(t)));
  });
  const down = new ScriptedLlm([callTools({ name: "check_availability", args: tomorrowStandard }), (messages) => ({ role: "assistant", content: String((JSON.parse(String(messages.at(-1)!.content)) as { error: string }).error) })]);
  await withApp({ llm: down }, async (app) => {
    app.google!.fail({ on: "freebusy", status: 503, times: 5 });
    const { sessionId } = await open(app);
    assert.equal((await talk(app, sessionId, "明天標準服務")).text, "calendar_unavailable");
  });
});

test("AI: free times become quick replies, and a full day offers other days", async () => {
  const llm = new ScriptedLlm([callTools({ name: "check_availability", args: tomorrowStandard }), say("這些時段有空。"), callTools({ name: "check_availability", args: { ...tomorrowStandard, date: "2026-12-03" } }), say("好的")]);
  await withApp({ llm }, async (app) => {
    const { sessionId } = await open(app);
    const free = await talk(app, sessionId, "明天");
    assert.deepEqual(free.suggestions, ["10:00", "12:00", "13:30", "15:30", "17:00", "19:00"]);
    app.google!.addBusy(CALENDAR_ID, at("2026-12-03", "10:00"), at("2026-12-03", "20:00"));
    const full = await talk(app, sessionId, "後天");
    assert.equal(full.suggestions[0], "12/4（週五） 10:00");
    assert.ok(full.suggestions.length === 8 && full.suggestions.every((chip) => /^12\/\d+（週.） \d\d:\d\d$/.test(chip)), full.suggestions.join(" | "));
  });
});

test("AI: when the model service fails, that message is answered in guided mode at once, and the AI gets a minute's rest", async () => {
  let calls = 0;
  const flaky: LlmClient = {
    async complete() {
      calls += 1;
      if (calls === 1) throw new LlmError("the AI service answered HTTP 503: The model is overloaded");
      return { role: "assistant", content: "AI 回答" };
    },
  };
  await withApp({ llm: flaky }, async (app) => {
    const { sessionId } = await open(app);
    const first = await talk(app, sessionId, "標準服務");
    assert.equal(first.brain, "guided");
    assert.equal(first.notice, "AI 助理目前忙線中，這則訊息先用引導模式回覆。", "no HTTP codes or English in what the customer sees");
    assert.ok(first.text.startsWith("想預約哪一天"));
    assert.ok(app.logs.some((line) => line.includes("The model is overloaded")), "the owner can read the reason in the log");

    const second = await talk(app, sessionId, "明天");
    assert.deepEqual([second.brain, second.notice, calls], ["guided", undefined, 1], "during the rest the AI is not asked again, and nothing is announced");
    const stranger = await open(app);
    assert.equal((await talk(app, stranger.sessionId, "你好")).brain, "guided", "another customer does not wait for a service that is down either");
    assert.equal(calls, 1);

    app.clock.now = new Date(app.clock.now.getTime() + 61_000);
    const back = await talk(app, sessionId, "下午三點");
    assert.deepEqual([back.brain, back.text, calls], ["llm", "AI 回答", 2], "a minute later the same chat is served by the AI again");
  });
});

test("AI: what was said while the AI rested is part of the conversation it sees afterwards", async () => {
  let down = true;
  const seen: ChatMessage[][] = [];
  const llm: LlmClient = {
    async complete(messages) {
      seen.push(structuredClone(messages));
      if (down) throw new LlmError("the AI service answered HTTP 503");
      return { role: "assistant", content: "好的" };
    },
  };
  await withApp({ llm }, async (app) => {
    const { sessionId } = await open(app);
    await talk(app, sessionId, "標準服務");
    down = false;
    app.clock.now = new Date(app.clock.now.getTime() + 61_000);
    await talk(app, sessionId, "明天");
    const lines = seen.at(-1)!.filter((m) => m.role !== "system").map((m) => `${m.role}: ${m.content}`);
    assert.equal(lines.length, 3, lines.join(" | "));
    assert.equal(lines[0], "user: 標準服務");
    assert.ok(lines[1]!.startsWith("assistant: 想預約哪一天"), "the guided answer is in the record, the failed AI attempt is not");
    assert.equal(lines[2], "user: 明天");
  });
});

test("AI: a model that takes too long is cut off, and the message is answered in guided mode", async () => {
  const stuck: LlmClient = {
    complete: (_messages, _tools, options) =>
      new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new LlmError("the AI took too long to answer")))),
  };
  await withApp({ llm: stuck, env: { LLM_TURN_TIMEOUT_MS: "1000" } }, async (app) => {
    const { sessionId } = await open(app);
    const started = Date.now();
    const reply = await talk(app, sessionId, "明天下午2点30分标准服务");
    assert.ok(Date.now() - started < 4000, "the customer waited for the limit, not for the model");
    assert.equal(reply.brain, "guided");
    assert.equal(reply.proposal?.timeLabel, "14:30", "and the guided answer understood the simplified Chinese");
    assert.ok(reply.notice);
  });
});

test("AI: a complete request takes one model call, and a taken time comes with tap-able alternatives", async () => {
  const llm = new ScriptedLlm([
    callTools({ name: "propose_booking", args: { ...tomorrowStandard, time: "17:00" } }),
    callTools({ name: "propose_booking", args: { ...tomorrowStandard, time: "15:00" } }),
    say("15:00 已經有人預約了，改成這些時間好嗎？"),
  ]);
  await withApp({ llm }, async (app) => {
    busyAfternoon(app);
    const { sessionId } = await open(app);
    const card = await talk(app, sessionId, "明天下午五點標準服務");
    assert.equal(card.proposal?.timeLabel, "17:00");
    assert.equal(llm.requests.length, 1, "service, day and time were given: one call, no look-up first");
    const taken = await talk(app, sessionId, "那改三點");
    assert.equal(taken.proposal, undefined);
    assert.deepEqual(taken.suggestions, ["12:30", "13:00", "17:00", "17:30"], "the nearest free times of that day");
  });
});

test("AI: a model that gives no answer gets a polite fallback", async () => {
  const mute: LlmClient = { complete: async () => ({ role: "assistant", content: null }) };
  await withApp({ llm: mute }, async (app) => {
    const { sessionId } = await open(app);
    assert.equal((await talk(app, sessionId, "嗨")).text, "抱歉，我沒能完成這個請求。可以換個說法再試一次嗎？");
  });
});

// ---------- a shop with one service: only a date and a time are asked for ----------

// How the live shop is set up: one service, and one information card whose line is taken from that service.
const oneService = (edit?: (shop: Record<string, unknown>) => void) =>
  makeShops((raw) => {
    raw.services = [{ id: "one-to-one", name: "一對一服務", nameEn: "One-to-one service", durationMinutes: 60, price: "NT$ 800" }];
    raw.starters = [{ title: "服务与价格", titleEn: "Service & price", info: true }];
    edit?.(raw);
  });

test("one service: the first screen has one information card, written from the service itself", async () => {
  await withApp({ shops: oneService() }, async (app) => {
    const { shop } = await open(app);
    assert.deepEqual(shop.starters["zh-TW"], [{ title: "服务与价格", text: "一對一服務・60 分鐘・NT$ 800", info: true }]);
    assert.deepEqual(shop.starters.en, [{ title: "Service & price", text: "One-to-one service · 60 min · NT$ 800", info: true }]);
  });
  // change the service and the card follows: it can never show another price than the booking does
  const longer = oneService((raw) => Object.assign((raw.services as Array<Record<string, unknown>>)[0]!, { durationMinutes: 90, price: "NT$ 900" }));
  await withApp({ shops: longer }, async (app) => assert.equal((await open(app)).shop.starters["zh-TW"][0]!.text, "一對一服務・90 分鐘・NT$ 900"));
  // without cards of its own, a shop with one service still gets that card, not four questions about services it does not have
  await withApp({ shops: oneService((raw) => delete raw.starters) }, async (app) => {
    const { shop } = await open(app);
    assert.deepEqual(shop.starters["zh-TW"], [{ title: "服務與價格", text: "一對一服務・60 分鐘・NT$ 800", info: true }]);
    assert.deepEqual(shop.starters.en, [{ title: "Service & price", text: "One-to-one service · 60 min · NT$ 800", info: true }]);
  });
  // a card with its own text keeps it, and an ordinary card is still one to tap
  const own = oneService((raw) => (raw.starters = [{ title: "預約", text: "我想預約明天", info: true }, { title: "最快", text: "最快什麼時候？" }]));
  await withApp({ shops: own }, async (app) => assert.deepEqual((await open(app)).shop.starters["zh-TW"], [{ title: "預約", text: "我想預約明天", info: true }, { title: "最快", text: "最快什麼時候？" }]));
});

test("one service: the assistant never asks which service and does not look for one in the words", async () => {
  await withApp({ shops: oneService() }, async (app) => {
    const ask = async (text: string, lang?: Lang): Promise<TurnResult> => talk(app, (await open(app, lang)).sessionId, text, lang);
    const start = await open(app);
    assert.ok(start.text.includes("請告訴我想預約的日期與時間") && !start.text.includes("服務與時間"), start.text);
    // another shop's service or none at all: it is the one service, and only the date and the time matter
    for (const words of ["明天下午2点30分标准服务", "明天下午2點30分加長服務", "明天下午2點30分", "我要預約明天下午兩點半"]) {
      const card = await ask(words);
      assert.deepEqual([card.proposal?.serviceName, card.proposal?.timeLabel], ["一對一服務", "14:30"], `${words}: ${card.text}`);
    }
    for (const words of ["你好", "我想預約", "我要加長服務", "標準服務"]) {
      const reply = await ask(words);
      assert.ok(reply.text.startsWith("想預約哪一天的「一對一服務」"), `${words}: ${reply.text}`);
      assert.ok(!/哪一項|不確定/.test(reply.text) && reply.suggestions.includes("明天"), `${words}: ${JSON.stringify(reply)}`);
    }
    assert.ok((await ask("明天")).text.includes("12/2（週三）「一對一服務」（60 分鐘）有以下空檔"));
    assert.equal((await ask("重新開始")).text, "想預約哪一天的「一對一服務」？");
    // the price can still be asked
    assert.equal((await ask("多少錢？")).text, "我們提供以下服務：\n• 一對一服務・60 分鐘・NT$ 800\n想預約的話，請告訴我哪一天。");
    const en = await ask("a standard service tomorrow at 3pm", "en");
    assert.deepEqual([en.proposal?.serviceName, en.proposal?.timeLabel], ["One-to-one service", "3:00 PM"], en.text);
    // closing the card offers another time or day, not another service
    const { sessionId } = await open(app);
    const card = await talk(app, sessionId, "明天下午五點");
    const closed = app.chat.dismiss(sessionId, card.proposal!.id);
    assert.ok(closed.ok && closed.text === "沒問題，我還沒有為您預約。要換其他時間，還是換一天？", closed.text);
  });
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    const card = await talk(app, sessionId, "明天下午五點標準服務");
    const closed = app.chat.dismiss(sessionId, card.proposal!.id);
    assert.ok(closed.ok && closed.text.endsWith("要換其他時間、換一天，還是換其他服務？"), "a shop with several services still offers another service");
  });
});

test("one service: the AI is told it is the only one, and its tools work with a wrong or missing service", async () => {
  const llm = new ScriptedLlm([
    callTools({ name: "check_availability", args: { service_id: "other-service", date: TOMORROW } }, { name: "suggest_slots", args: { earliest_first: true } }),
    say("明天上午 10:00 起有空。"),
    callTools({ name: "propose_booking", args: { date: TOMORROW, time: "14:30" } }),
  ]);
  await withApp({ llm, shops: oneService() }, async (app) => {
    const { sessionId } = await open(app);
    await talk(app, sessionId, "明天有空嗎？");
    const results = llm.requests[1]!.filter((m) => m.role === "tool").map((m) => JSON.parse(String((m as { content: string }).content)) as Record<string, unknown>);
    assert.deepEqual(results.map((r) => (r.service as { id: string } | undefined)?.id), ["one-to-one", "one-to-one"], JSON.stringify(results));
    assert.ok((results[0]!.open_times as string[]).includes("10:00"));
    const card = await talk(app, sessionId, "下午兩點半");
    assert.deepEqual([card.proposal?.serviceName, card.proposal?.timeLabel], ["一對一服務", "14:30"]);
    const prompt = String(llm.requests[0]![0]!.content);
    assert.ok(prompt.includes("ONE service") && prompt.includes('always service_id "one-to-one"') && prompt.includes("never ask which service"), prompt);
    assert.ok(!prompt.includes("You need the service, the date and the time") && !prompt.includes("which one they would like"), "no rule about choosing a service is left in it");
  });
  const several = new ScriptedLlm([say("ok")]);
  await withApp({ llm: several }, async (app) => {
    await talk(app, (await open(app)).sessionId, "hi");
    const prompt = String(several.requests[0]![0]!.content);
    assert.ok(!prompt.includes("ONE service") && prompt.includes("You need the service, the date and the time") && prompt.includes("which one they would like"), "a shop with several services still asks");
  });
});

// ---------- the confirmation card ----------

async function cardFor(app: TestApp, text = "明天下午五點標準服務") {
  const { sessionId } = await open(app);
  const reply = await talk(app, sessionId, text);
  assert.ok(reply.proposal, reply.text);
  return { sessionId, proposal: reply.proposal };
}

test("confirm: the customer's details are checked first and nothing is booked until they are right", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    const bad = async (input: Record<string, string>) => app.chat.confirm(sessionId, proposal.id, input);
    const noName = await bad({ name: " ", phone: ming.phone, email: ming.email });
    assert.ok(!noName.ok && noName.field === "name" && noName.next === "fix" && noName.message === "請輸入您的姓名（2 到 80 個字）。");
    const noPhone = await bad({ name: ming.name, phone: "12", email: ming.email });
    assert.ok(!noPhone.ok && noPhone.field === "phone");
    const noEmail = await bad({ name: ming.name, phone: ming.phone, email: "nope" });
    assert.ok(!noEmail.ok && noEmail.field === "email");
    assert.equal(app.google!.events(CALENDAR_ID).length, 0);
  });
});

test("confirm: the booking goes into the shop's calendar and the invite e-mail goes out", async () => {
  await withApp({ smtp: true }, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    const done = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(done.ok);
    const { booking, invite } = done;
    assert.match(booking.code, /^BK-/);
    assert.deepEqual({ shop: booking.shopName, service: booking.serviceName, date: booking.dateLabel, time: `${booking.timeLabel}-${booking.endLabel}`, price: booking.price }, { shop: "晨光小舖", service: "標準服務", date: "12/2（週三）", time: "17:00-18:00", price: "NT$ 800" });
    assert.ok(booking.googleUrl.startsWith("https://calendar.google.com/calendar/render?") && booking.icsUrl.startsWith("/api/calendar.ics?d=") && booking.mapUrl.startsWith("https://www.google.com/maps/search/"));
    assert.equal(invite.state, "sent");
    assert.deepEqual(invite.recipients, ["m***@example.com"]);
    assert.ok(done.text.startsWith(`預約成功！「標準服務」12/2（週三） 17:00，預約編號 ${booking.code}。已將行事曆邀請寄到 m***@example.com`), done.text);
    const [event] = app.google!.events(CALENDAR_ID);
    assert.equal(event!.summary, "標準服務｜王小明");
    assert.ok(event!.description.includes("電話：+886912345678"), "0912 345 678 was normalised with the shop's country code");
    assert.equal(app.sink.messages.length, 2);
    assert.equal(toOf(app.sink.messages[0]!), "ming@example.com");
    // the card is spent
    const again = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!again.ok && again.code === "proposal_not_found");
  });
});

test("confirm: without an e-mail address there is no invite, the booking still stands", async () => {
  await withApp({ smtp: true }, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    const done = await app.chat.confirm(sessionId, proposal.id, { name: ming.name, phone: ming.phone, email: "" });
    assert.ok(done.ok && done.invite.state === "skipped");
    assert.ok(done.text.includes("沒有填寫 Email，所以沒有寄送邀請"));
    assert.deepEqual(app.sink.messages.map(toOf), ["owner@shop.example"]);
  });
});

test("confirm: a slot that went to someone else meanwhile is refused with nearby alternatives", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    app.google!.addBusy(CALENDAR_ID, at(TOMORROW, "16:30"), at(TOMORROW, "18:00"), "walk-in");
    const result = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!result.ok && result.code === "slot_taken" && result.next === "closed");
    assert.equal(result.message, "很抱歉，這個時段剛剛被預約走了，請選擇其他時段。");
    assert.deepEqual(result.suggestions, ["15:00", "15:30", "18:00", "18:30"], "the free times nearest to the one that was lost");
    assert.equal(app.google!.events(CALENDAR_ID).length, 0);
    const next = await talk(app, sessionId, result.suggestions![0]!);
    assert.ok(next.proposal, "the chat carries on from the same service and day");
  });
});

test("confirm: an unknown outcome freezes the details, and confirming again is safe", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    app.google!.fail({ on: "insert", status: 503, afterStoring: true });
    const unsure = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!unsure.ok && unsure.next === "retry" && unsure.message.includes("再按一次「確認預約」（不會重複預約）"));
    assert.equal(app.google!.events(CALENDAR_ID).length, 1, "the event did get through");
    const again = await app.chat.confirm(sessionId, proposal.id, { name: "someone else", phone: "0900 000 000" });
    assert.ok(again.ok, "the frozen details are used, whatever the second request says");
    assert.equal(app.google!.events(CALENDAR_ID).length, 1);
    assert.equal(app.google!.events(CALENDAR_ID)[0]!.summary, "標準服務｜王小明");
  });
});

test("confirm: an unreadable calendar leaves the card open for another try", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    app.google!.fail({ on: "freebusy", status: 503 });
    const down = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!down.ok && down.next === "fix" && down.message.startsWith("目前無法讀取店家的行事曆"));
    const retry = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(retry.ok);
  });
});

test("confirm: a calendar that refuses the booking closes the card", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    app.google!.fail({ on: "insert", status: 400 });
    const refused = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!refused.ok && refused.code === "calendar_rejected" && refused.next === "closed" && refused.message.includes("請直接致電店家（+886 2 2345 6789）"));
    assert.equal(app.ledger.bookingByProposal(proposal.id)?.state, "failed");
  });
});

test("confirm: one e-mail address cannot book without limit", async () => {
  await withApp({ env: { RATE_LIMIT_BOOKINGS_PER_EMAIL_PER_DAY: "1" } }, async (app) => {
    const first = await cardFor(app, "明天上午十點標準服務");
    assert.ok((await app.chat.confirm(first.sessionId, first.proposal.id, ming)).ok);
    const second = await cardFor(app, "明天上午十一點標準服務");
    const refused = await app.chat.confirm(second.sessionId, second.proposal.id, { ...ming, email: "MING@example.com" });
    assert.ok(!refused.ok && refused.code === "too_many_bookings" && refused.field === "email" && refused.next === "fix");
    assert.ok((await app.chat.confirm(second.sessionId, second.proposal.id, { ...ming, email: "other@example.com" })).ok);
  });
});

test("confirm: a card that was held too long, closed, or never existed", async () => {
  await withApp({}, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    const dismissed = app.chat.dismiss(sessionId, proposal.id);
    assert.ok(dismissed.ok && dismissed.text.startsWith("沒問題，我還沒有為您預約") && dismissed.suggestions.join() === "其他時間,換一天,重新開始");
    const gone = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(!gone.ok && gone.code === "proposal_not_found");
    assert.deepEqual(app.chat.dismiss(sessionId, "nope"), { ok: false, text: "", suggestions: [] });
    const other = await talk(app, sessionId, "其他時間");
    assert.ok(other.text.includes("有以下空檔"), "the chat remembers the service and the day");

    const held = await cardFor(app, "明天下午六點標準服務");
    app.clock.now = new Date(NOW.getTime() + 16 * 60_000);
    const late = await app.chat.confirm(held.sessionId, held.proposal.id, ming);
    assert.ok(!late.ok && late.code === "proposal_expired" && late.next === "closed");
  });
});

test("confirm: a failed invite can be sent again, a sent one never twice", async () => {
  await withApp({ smtp: true }, async (app) => {
    const { sessionId, proposal } = await cardFor(app);
    app.sink.failNext = 1;
    const done = await app.chat.confirm(sessionId, proposal.id, ming);
    assert.ok(done.ok && done.invite.state === "failed");
    assert.ok(done.text.includes("邀請信寄送失敗（郵件服務暫時無法使用）"), "customers see no technical detail");
    const resent = await app.chat.resend(sessionId, done.booking.code);
    assert.ok("state" in resent && resent.state === "sent");
    await app.chat.resend(sessionId, done.booking.code);
    assert.equal(app.sink.messages.filter((m) => toOf(m) === "ming@example.com").length, 1);
    assert.deepEqual(await app.chat.resend(sessionId, "BK-NOPE"), { error: "not_found" });
  });
});

// ---------- sessions ----------

test("chats expire after twelve idle hours and are limited in length", async () => {
  await withApp({}, async (app) => {
    const { sessionId } = await open(app);
    app.clock.now = new Date(NOW.getTime() + 13 * 60 * 60_000);
    assert.deepEqual(await app.chat.message(sessionId, "嗨"), { error: "session_expired" });
    const expired = await app.chat.confirm(sessionId, "prp_x", ming);
    assert.ok(!expired.ok && expired.next === "expired");

    const long = await open(app);
    let last: TurnResult | undefined;
    for (let i = 0; i < 61; i += 1) last = await talk(app, long.sessionId, "嗨");
    assert.ok(last!.text.startsWith("這段對話已經很長了"));
  });
});
