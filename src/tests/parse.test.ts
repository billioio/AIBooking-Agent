import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServiceInfo } from "../core/types";
import { sampleShops } from "../core/shops";
import { isChangeIntent, isEarliestIntent, isGreeting, isMenuIntent, isResetIntent, matchService, normalizeText, parseDate, parseDayPart, parseTime, parseWeekend, resolveTime, timeCandidates, zhToInt } from "../chat/parse";

// 2026-12-01 is a Tuesday: Wed 12-02, Thu 12-03, Fri 12-04, Sat 12-05, Sun 12-06, Mon 12-07.
const TODAY = "2026-12-01";
const dates = (cases: Array<[string, string | undefined]>, today = TODAY): void => {
  for (const [text, expected] of cases) assert.equal(parseDate(text, today), expected, `parseDate(${JSON.stringify(text)}, ${today})`);
};
const times = (cases: Array<[string, { hour: number; minute: number; meridiem?: "am" | "pm" } | undefined]>, bare = false): void => {
  for (const [text, expected] of cases) assert.deepEqual(parseTime(text, bare), expected, `parseTime(${JSON.stringify(text)}, ${bare})`);
};

test("zhToInt reads Chinese numerals from 0 to 99", () => {
  const cases: Array<[string, number | undefined]> = [
    ["十", 10], ["十二", 12], ["二十", 20], ["二十五", 25], ["三十一", 31], ["九十九", 99], ["兩", 2], ["两", 2], ["七", 7], ["〇", 0], ["零", 0],
    ["12", 12], ["7", 7], ["", undefined], ["百", undefined], ["五三", undefined], ["abc", undefined],
  ];
  for (const [text, expected] of cases) assert.equal(zhToInt(text), expected, text);
});

test("dates: today, tomorrow and the days after, in Chinese", () => {
  dates([
    ["今天", TODAY], ["今日", TODAY], ["今晚", TODAY], ["今早", TODAY],
    ["明天", "2026-12-02"], ["明日", "2026-12-02"], ["明晚", "2026-12-02"], ["明早", "2026-12-02"],
    ["後天", "2026-12-03"], ["后天", "2026-12-03"], ["大後天", "2026-12-04"], ["大后天", "2026-12-04"],
    ["我想預約明天下午三點標準服務", "2026-12-02"],
  ]);
});

test("dates: Chinese weekdays, this week and next week (weeks start on Monday)", () => {
  dates([
    ["週五", "2026-12-04"], ["周五", "2026-12-04"], ["星期五", "2026-12-04"], ["禮拜五", "2026-12-04"], ["礼拜五", "2026-12-04"],
    ["週二", "2026-12-08"], // the bare form never means today
    ["週日", "2026-12-06"], ["星期天", "2026-12-06"], ["禮拜天", "2026-12-06"], ["週1", "2026-12-07"], ["週7", "2026-12-06"],
    ["這週二", "2026-12-01"], ["這週五", "2026-12-04"], ["本週六", "2026-12-05"], ["這個星期五", "2026-12-04"], ["這週一", "2026-12-07"],
    ["下週一", "2026-12-07"], ["下週五", "2026-12-11"], ["下星期日", "2026-12-13"], ["下禮拜三", "2026-12-09"], ["下個週四", "2026-12-10"], ["下下週五", "2026-12-18"],
    ["週五晚上七點", "2026-12-04"],
  ]);
  // today is a Sunday: next week starts tomorrow
  dates([["下週一", "2026-12-07"], ["下週日", "2026-12-13"], ["這週日", "2026-12-06"]], "2026-12-06");
});

test("dates: month and day, full dates and days of the month", () => {
  dates([
    ["12/5", "2026-12-05"], ["12/25", "2026-12-25"], ["12月5日", "2026-12-05"], ["12月5號", "2026-12-05"], ["12月5", "2026-12-05"], ["十二月五日", "2026-12-05"], ["十二月二十五日", "2026-12-25"],
    ["1月3日", "2027-01-03"], ["1/3", "2027-01-03"], ["2026/12/25", "2026-12-25"], ["2026-12-25", "2026-12-25"], ["2026年12月25日", "2026-12-25"], ["2027年3月1日", "2027-03-01"],
    ["5號", "2026-12-05"], ["5号", "2026-12-05"], ["5日", "2026-12-05"], ["五號", "2026-12-05"], ["30號", "2026-12-30"], ["二十五號", "2026-12-25"], ["1號", "2026-12-01"],
    ["下個月5號", "2027-01-05"], ["下月五號", "2027-01-05"],
    ["2月30日", undefined], ["2026-02-30", undefined], ["2026/2/30", undefined], ["13月1日", undefined],
    ["12/5（五）", "2026-12-05"], ["12/5（週五）", "2026-12-05"], ["12/3（週四） 10:00", "2026-12-03"], ["12/31（週四）", "2026-12-31"],
  ]);
  dates([["5號", "2027-01-05"], ["31號", "2026-12-31"], ["15日", "2027-01-15"]], "2026-12-20");
  dates([["2月29日", "2028-02-29"], ["29號", "2028-02-29"]], "2028-02-15");
  dates([["2月29日", "2028-02-29"]], "2027-03-01"); // the next leap day
  dates([["1月1日", "2027-01-01"], ["今天", "2026-12-31"], ["明天", "2027-01-01"]], "2026-12-31");
});

test("dates: times and other numbers are not dates", () => {
  dates([["晚上7點", undefined], ["19:00", undefined], ["7:30", undefined], ["標準服務", undefined], ["我要 2 位", undefined], ["", undefined], ["你好", undefined], ["下午三點半", undefined]]);
});

test("dates: English, as before", () => {
  dates([
    ["2026-12-25", "2026-12-25"], ["tomorrow", "2026-12-02"], ["tmrw at 7", "2026-12-02"], ["today", TODAY], ["tonight", TODAY], ["day after tomorrow", "2026-12-03"],
    ["5 dec", "2026-12-05"], ["dec 5", "2026-12-05"], ["5th of December", "2026-12-05"], ["Fri 5 Dec", "2026-12-05"], ["Sat 5 Dec 2026", "2026-12-05"], ["3 jan", "2027-01-03"],
    ["friday", "2026-12-04"], ["next friday", "2026-12-04"], ["on monday", "2026-12-07"], ["this tuesday", TODAY], ["tuesday", "2026-12-08"], ["2026-02-30", undefined], ["a standard service please", undefined],
  ]);
});

test("times: Chinese with a period of the day", () => {
  times([
    ["晚上7點", { hour: 7, minute: 0, meridiem: "pm" }],
    ["下午3點半", { hour: 3, minute: 30, meridiem: "pm" }],
    ["早上10點", { hour: 10, minute: 0, meridiem: "am" }],
    ["中午12點", { hour: 12, minute: 0, meridiem: "pm" }],
    ["中午1點", { hour: 1, minute: 0, meridiem: "pm" }],
    ["中午11點", { hour: 11, minute: 0, meridiem: "am" }],
    ["晚上7:30", { hour: 7, minute: 30, meridiem: "pm" }],
    ["晚上19點", { hour: 19, minute: 0, meridiem: "pm" }],
    ["下午三點", { hour: 3, minute: 0, meridiem: "pm" }],
    ["晚上七點半", { hour: 7, minute: 30, meridiem: "pm" }],
    ["傍晚6點", { hour: 6, minute: 0, meridiem: "pm" }],
    ["凌晨1點", { hour: 1, minute: 0, meridiem: "am" }],
    ["明天下午三點", { hour: 3, minute: 0, meridiem: "pm" }],
    ["明晚七點", { hour: 7, minute: 0, meridiem: "pm" }],
    ["晚上12點", { hour: 12, minute: 0, meridiem: "am" }],
    ["上午十一點", { hour: 11, minute: 0, meridiem: "am" }],
    ["下午四点", { hour: 4, minute: 0, meridiem: "pm" }],
  ]);
});

test("times: Chinese without a period, minutes and clock formats", () => {
  times([
    ["七點", { hour: 7, minute: 0 }],
    ["兩點", { hour: 2, minute: 0 }],
    ["十二點半", { hour: 12, minute: 30 }],
    ["8點15分", { hour: 8, minute: 15 }],
    ["三點三十分", { hour: 3, minute: 30 }],
    ["七點一刻", { hour: 7, minute: 15 }],
    ["七點三刻", { hour: 7, minute: 45 }],
    ["三點整", { hour: 3, minute: 0 }],
    ["三點鐘", { hour: 3, minute: 0 }],
    ["19:00", { hour: 19, minute: 0 }],
    ["19：30", { hour: 19, minute: 30 }],
    ["12/5（五）14:00", { hour: 14, minute: 0 }],
    ["12/3（週四） 10:00", { hour: 10, minute: 0 }],
    ["週五三點", { hour: 3, minute: 0 }],
  ]);
});

test("times: English, as before", () => {
  times([
    ["7pm", { hour: 7, minute: 0, meridiem: "pm" }],
    ["7 PM", { hour: 7, minute: 0, meridiem: "pm" }],
    ["7:30 PM", { hour: 7, minute: 30, meridiem: "pm" }],
    ["5:00 PM", { hour: 5, minute: 0, meridiem: "pm" }],
    ["noon", { hour: 12, minute: 0, meridiem: "pm" }],
    ["at 7", { hour: 7, minute: 0 }],
    ["Fri 5 Dec 2:00 PM", { hour: 2, minute: 0, meridiem: "pm" }],
    ["13pm", undefined],
  ]);
});

test("times: a bare number is a time only when a time was asked for", () => {
  times([["19", { hour: 19, minute: 0 }], ["7", { hour: 7, minute: 0 }], ["7:30", { hour: 7, minute: 30 }], ["七", { hour: 7, minute: 0 }]], true);
  times([["19", undefined], ["7", undefined], ["我要 2 位", undefined], ["5號", undefined], ["12月5日", undefined], ["第3個", undefined], ["標準服務", undefined], ["", undefined]]);
  times([["我要 2 位", undefined], ["5號", undefined], ["12月5日", undefined], ["第3個", undefined]], true);
});

test("times: impossible values are refused", () => {
  times([["25:00", undefined], ["晚上25點", undefined], ["7:75", undefined], ["三點七十分", undefined], ["早上13點", undefined]]);
  times([["24:00", { hour: 0, minute: 0 }]]);
});

test("time candidates: the likely readings of an unmarked hour, and resolving against the free times", () => {
  assert.deepEqual(timeCandidates({ hour: 3, minute: 0 }), ["15:00", "03:00"]);
  assert.deepEqual(timeCandidates({ hour: 8, minute: 30 }), ["20:30", "08:30"]);
  assert.deepEqual(timeCandidates({ hour: 10, minute: 0 }), ["10:00", "22:00"]);
  assert.deepEqual(timeCandidates({ hour: 12, minute: 15 }), ["12:15", "00:15"]);
  assert.deepEqual(timeCandidates({ hour: 19, minute: 0 }), ["19:00"]);
  assert.deepEqual(timeCandidates({ hour: 0, minute: 5 }), ["00:05"]);
  assert.deepEqual(timeCandidates({ hour: 3, minute: 0, meridiem: "pm" }), ["15:00"]);
  assert.deepEqual(timeCandidates({ hour: 3, minute: 0, meridiem: "am" }), ["03:00"]);
  assert.deepEqual(timeCandidates({ hour: 12, minute: 0, meridiem: "pm" }), ["12:00"]);
  assert.deepEqual(timeCandidates({ hour: 12, minute: 0, meridiem: "am" }), ["00:00"]);
  assert.deepEqual(timeCandidates({ hour: 19, minute: 0, meridiem: "pm" }), ["19:00"]);
  assert.equal(resolveTime({ hour: 3, minute: 0 }, ["10:00", "15:00"]), "15:00");
  assert.equal(resolveTime({ hour: 10, minute: 0 }, ["10:00", "22:00"]), "10:00");
  assert.equal(resolveTime({ hour: 10, minute: 0 }, ["22:00"]), "22:00");
  assert.equal(resolveTime({ hour: 3, minute: 0, meridiem: "pm" }, ["03:00"]), undefined);
});

const service = (id: string, name: string, nameEn: string | undefined, aliases: string[]): ServiceInfo => ({ id, name, nameEn, durationMinutes: 60, aliases });
// A hair salon's menu exercises the matching rules well: other names, longer names, the spellings 髮 and 發, simplified 发.
const SERVICES = [
  service("cut", "剪髮", "Haircut", ["剪頭髮", "haircut"]),
  service("color", "染髮", "Hair colouring", ["染頭髮"]),
  service("treatment", "護髮", undefined, []),
  service("wash", "洗剪", "Shampoo & Cut", []),
];
const ids = (text: string, services = SERVICES): string[] => matchService(text, services).map((s) => s.id);

test("services: matched by name, English name or alias, longest match first", () => {
  assert.deepEqual(ids("我想剪頭髮"), ["cut"]);
  assert.deepEqual(ids("剪髮"), ["cut"]);
  assert.deepEqual(ids("洗剪"), ["wash"]);
  assert.deepEqual(ids("haircut"), ["cut"]);
  assert.deepEqual(ids("hair cut"), ["cut"]);
  assert.deepEqual(ids("I'd like a Haircut tomorrow"), ["cut"]);
  assert.deepEqual(ids("shampoo and cut"), ["wash"]);
  assert.deepEqual(ids("Shampoo & Cut please"), ["wash"]);
  assert.deepEqual(ids("hair colouring"), ["color"]);
  assert.deepEqual(ids("染髮加護髮"), ["color", "treatment"]);
  assert.deepEqual(ids("明天下午三點剪髮"), ["cut"]);
  assert.deepEqual(ids("剪 髮"), ["cut"], "stray spaces between Chinese characters");
  assert.deepEqual(ids("你好"), []);
  assert.deepEqual(ids("scutwork"), [], "Latin terms match whole words only");
  assert.deepEqual(ids(""), []);
  assert.deepEqual(ids("洗剪髮", [service("a", "剪髮", undefined, []), service("b", "洗剪髮", undefined, [])]), ["b"], "the longer name wins");
});

test("services: the sample shop's names, English names and other names all find their service", () => {
  const sample = sampleShops()[0]!.services;
  const of = (text: string): string[] => ids(text, sample);
  assert.deepEqual(of("我想預約標準服務"), ["standard"]);
  assert.deepEqual(of("加長方案"), ["extended"], "another name for the service");
  assert.deepEqual(of("a long session please"), ["extended"]);
  assert.deepEqual(of("an advisor"), ["advisory"]);
  assert.deepEqual(of("尊榮服務"), ["premium"]);
  assert.deepEqual(of("Premium service tomorrow"), ["premium"]);
  assert.deepEqual(of("標準服務加專屬顧問"), ["standard", "advisory"], "two services named in one message");
  assert.deepEqual(of("我想預約服務"), [], "the word 服務 alone names no service");
  assert.deepEqual(of("service"), []);
});

test("services: simplified Chinese, the spelling 剪發 and a shop that writes simplified all match each other", () => {
  assert.deepEqual(ids("我想剪头发"), ["cut"]);
  assert.deepEqual(ids("剪发"), ["cut"]);
  assert.deepEqual(ids("剪發"), ["cut"], "the common spelling in Taiwan");
  assert.deepEqual(ids("染发加护发"), ["color", "treatment"]);
  const simplifiedShop = [service("cut", "剪发", undefined, []), service("perm", "烫发", undefined, ["电烫"])];
  assert.deepEqual(ids("我想剪髮", simplifiedShop), ["cut"], "traditional text, simplified service name");
  assert.deepEqual(ids("燙髮", simplifiedShop), ["perm"]);
  assert.deepEqual(ids("電燙", simplifiedShop), ["perm"]);
  assert.deepEqual(ids("你好", simplifiedShop), []);
});

test("intents: starting over, changing a booking and greeting", () => {
  for (const text of ["重新開始", "重來", "算了", "不用了", "先不要", "取消", "start over", "Start again!", "never mind", "reset", "我想重新開始", "重新開始吧", "new booking"]) assert.equal(isResetIntent(text), true, text);
  for (const text of ["我想預約明天", "我要重新開始預約一個明天下午的時段，謝謝你", "取消預約", "hello", "start the service"]) assert.equal(isResetIntent(text), false, text);
  for (const text of ["取消預約", "我要取消我的預約", "取消訂位", "改期", "改時間", "更改預約", "修改預約", "改預約", "換時間", "延期", "退訂", "cancel my booking", "I need to cancel my appointment", "change my booking", "reschedule", "Move my booking to Friday"]) assert.equal(isChangeIntent(text), true, text);
  for (const text of ["我想預約明天", "預約標準服務", "I want to book an appointment", "a standard service tomorrow", "change the time please", "其他時間", "換一天"]) assert.equal(isChangeIntent(text), false, text);
  for (const text of ["你好", "您好!", "哈囉", "嗨", "hi", "Hello!", "hey", "早安", "good morning"]) assert.equal(isGreeting(text), true, text);
  for (const text of ["你好我想預約標準服務", "hi there I want a standard service", "標準服務", ""]) assert.equal(isGreeting(text), false, text);
});

test("normalizeText folds case, full-width forms and punctuation", () => {
  assert.equal(normalizeText("Shampoo & Cut！"), "shampoo and cut");
  assert.equal(normalizeText("標準服務（60 分鐘）"), "標準服務 60 分鐘");
  assert.equal(normalizeText("ＡＢＣ"), "abc");
});

test("a part of the day", () => {
  const cases: Array<[string, string | undefined]> = [
    ["這個週末下午有空檔嗎？想預約尊榮服務", "afternoon"], ["明天早上", "morning"], ["上午", "morning"], ["今晚", "evening"], ["晚上七點以後", "evening"], ["中午", "noon"],
    ["this afternoon", "afternoon"], ["Saturday morning", "morning"], ["in the evening", "evening"], ["tonight", "evening"],
    ["最早什麼時候可以預約加長服務", undefined], ["標準服務", undefined], ["早安", undefined], ["", undefined],
  ];
  for (const [text, expected] of cases) assert.equal(parseDayPart(text), expected, text);
});

test("weekends: this one, the next one, and when today is already in it", () => {
  const sat = ["2026-12-05", "2026-12-06"];
  const nextSat = ["2026-12-12", "2026-12-13"];
  for (const text of ["這個週末", "週末", "這週末下午", "本週末", "this weekend", "weekend afternoon", "any time on the weekend"]) assert.deepEqual(parseWeekend(text, TODAY), { which: "this", dates: sat }, text);
  for (const text of ["下週末", "下個週末", "next weekend"]) assert.deepEqual(parseWeekend(text, TODAY), { which: "next", dates: nextSat }, text);
  assert.deepEqual(parseWeekend("下下週末", TODAY), { which: "next", dates: ["2026-12-19", "2026-12-20"] });
  assert.deepEqual(parseWeekend("this weekend", "2026-12-05"), { which: "this", dates: sat }); // on the Saturday itself
  assert.deepEqual(parseWeekend("this weekend", "2026-12-06"), { which: "this", dates: ["2026-12-06"] }); // on the Sunday only the Sunday is left
  assert.deepEqual(parseWeekend("next weekend", "2026-12-06"), { which: "next", dates: nextSat });
  for (const text of ["週六", "this saturday", "明天", "weekdays"]) assert.equal(parseWeekend(text, TODAY), undefined, text);
});

test("intents: the soonest time, and questions about services and prices", () => {
  for (const text of ["最快什麼時候可以預約？", "最早的時段", "盡快", "越快越好", "最近有空的時段", "什麼時候有空", "哪天有空", "earliest time for the extended service", "What's the soonest?", "ASAP please", "first available", "next available slot"]) assert.equal(isEarliestIntent(text), true, text);
  for (const text of ["我想預約這週六下午 2 點的標準服務，有空檔嗎？", "明天下午三點標準服務", "週六有空嗎", "我想預約標準服務", "tomorrow at 3pm", "最近很忙"]) assert.equal(isEarliestIntent(text), false, text);
  for (const text of ["有哪些服務和價格？", "價格", "標準服務多少錢", "服務項目", "價目表", "加長服務要多久", "What services and prices do you have?", "how much is the premium service", "price list", "menu", "how long does the extended service take"]) assert.equal(isMenuIntent(text), true, text);
  for (const text of ["我想預約這週六下午 2 點的標準服務，有空檔嗎？", "預約服務", "明天", "hello", "I'd like a standard service", "這個週末下午有空檔嗎？想預約尊榮服務"]) assert.equal(isMenuIntent(text), false, text);
});
