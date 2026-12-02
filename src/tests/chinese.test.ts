import assert from "node:assert/strict";
import { test } from "node:test";
import { characterTable, matchForm, toTraditional } from "../chat/chinese";

test("chinese: every simplified character in the table has its own traditional form", () => {
  const simplified = [...characterTable.simplified];
  const traditional = [...characterTable.traditional];
  assert.equal(simplified.length, traditional.length, "the two rows of the table are as long as each other");
  assert.equal(new Set(simplified).size, simplified.length, "no character is listed twice");
  assert.ok(simplified.every((character, index) => character !== traditional[index]), "every entry changes something");
});

test("chinese: booking words are rewritten, characters that traditional text uses as well are not", () => {
  assert.equal(toTraditional("明天下午2点30分剪发"), "明天下午2點30分剪髮");
  assert.equal(toTraditional("预约标准服务、加长服务、专属顾问和尊荣服务"), "預約標準服務、加長服務、專屬顧問和尊榮服務", "the services of the sample shop");
  assert.equal(toTraditional("预约烫发护发，价格多少钱？"), "預約燙髮護髮，價格多少錢？");
  assert.equal(toTraditional("几点钟"), "幾點鐘");
  assert.equal(toTraditional("周六后天台里干表只"), "周六后天台里干表只", "left as typed: the parser reads both forms of the few that matter");
  assert.equal(toTraditional("剪髮 Haircut 12/5（週五）"), "剪髮 Haircut 12/5（週五）", "traditional and Latin text pass through");
  assert.equal(toTraditional(""), "");
});

test("chinese: words are compared in one script, and 發 counts as 髮", () => {
  assert.equal(matchForm("剪发"), matchForm("剪髮"));
  assert.equal(matchForm("剪發"), matchForm("剪髮"));
  assert.notEqual(matchForm("剪髮"), matchForm("染髮"));
});
