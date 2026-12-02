// Browser end-to-end test: the built booking server with a fake Google Calendar and a local mail server, driven by headless
// Chrome on a phone-sized screen with LINE's in-app browser identity. A customer opens the shop's link, picks a service, finds
// that a time is taken, takes a suggested one, confirms, and checks the calendar buttons, the invite e-mail and the shop's calendar.
//
//   npm run build && npm run e2e                  (uses /usr/bin/google-chrome; override with CHROME_PATH=/path/to/chrome)
//   E2E_SCREENSHOTS=docs/screenshots npm run e2e  (keep the screenshots; default .tmp/e2e)
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { assert, calendarOf, SHOP, startStack, stepRunner, taipeiDate, taipeiMs, toOf, waitFor } from "./harness.mjs";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => p && existsSync(p));
if (!chromePath) {
  console.error("Chrome not found. Install Google Chrome or Chromium, or set CHROME_PATH=/path/to/chrome");
  process.exit(2);
}
const shots = process.env.E2E_SCREENSHOTS ?? ".tmp/e2e";
mkdirSync(shots, { recursive: true });
// E2E_CALENDAR=script runs the same journey through the owner's Apps Script bridge (the real Code.gs behind a fake web app).
const calendarMode = process.env.E2E_CALENDAR === "script" ? "script" : "google";

const LINE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.2.0";
const tomorrow = taipeiDate(1);
const zhDate = (date) => {
  const [, m, d] = date.split("-").map(Number);
  return `${m}/${d}（週${"日一二三四五六"[new Date(`${date}T00:00:00Z`).getUTCDay()]}）`;
};

const { step, results } = stepRunner();
// The live shop's setup: one service, and one information card whose line comes from that service.
const oneService = (shop) => {
  shop.services = [{ id: "one-to-one", name: "一對一服務", nameEn: "One-to-one service", durationMinutes: 60, price: "NT$ 800" }];
  shop.starters = [{ title: "服务与价格", titleEn: "Service & price", info: true }];
};
let stack;
let soloStack;
let browser;
let failed = false;
try {
  console.log("Starting the booking server, a fake Google Calendar and Chrome…\n");
  stack = await startStack({ calendar: calendarMode });
  stack.busy(tomorrow, "14:00", "17:00", "加長服務 林小姐"); // the owner's own appointment, entered in Google Calendar by hand
  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox"] });
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-TW", timezoneId: "Asia/Taipei", userAgent: LINE_UA };
  const context = await browser.newContext(phone);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const problems = [];
  const watch = (p) => {
    p.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    p.on("console", (message) => {
      const text = message.text();
      if (/status of (409|422|429)/.test(text)) return; // the deliberate refusals: a mistyped form, a slot that went to someone else
      if (message.type() === "error" || message.type() === "warning") problems.push(`console ${message.type()}: ${text}`);
    });
  };
  watch(page);

  const lastBot = (p = page) => p.locator(".msg.bot:not(.typing):not(.wide) .bubble").last();
  const chip = (text, p = page) => p.locator(".chip", { hasText: text }).first();
  const chipTexts = (p = page) => p.locator(".chip").allTextContents();
  const shot = (name, p = page) => p.screenshot({ path: `${shots}/${name}.png` });
  const waitReply = async (pattern, p = page) => {
    await p.waitForFunction(
      (source) => {
        const bubbles = [...document.querySelectorAll(".msg.bot:not(.typing):not(.wide) .bubble")];
        return !document.querySelector(".typing") && bubbles.length > 0 && new RegExp(source).test(bubbles.at(-1).textContent ?? "");
      },
      pattern.source,
    );
  };
  const say = async (text, p = page) => {
    await p.locator("#input").fill(text);
    await p.locator("#input").press("Enter");
  };
  const drawerClosed = (p = page) => p.waitForFunction(() => getComputedStyle(document.getElementById("drawer")).visibility === "hidden");

  await step("the shop's link (as tapped in LINE) opens a full-page chat: greeting, four cards, tagline and the shop's look", async () => {
    await page.goto(`${stack.appBase}/s/${SHOP}?openExternalBrowser=1`);
    await page.locator(".starter").first().waitFor();
    assert((await page.locator("#product").textContent()) === "AI 預約助理", "title in the header");
    assert((await page.title()) === "晨光小舖｜AI 預約助理", await page.title());
    assert((await page.locator("html").getAttribute("lang")) === "zh-TW", "page language");
    assert((await page.locator("#hero-title").textContent()) === "嗨！想預約什麼？", "greeting without a name for a first visit");
    assert((await page.locator("#hero-intro").textContent()).startsWith("我是「晨光小舖」的 AI 預約助理。"), "intro names the shop");
    assert((await page.locator(".starter strong").allTextContents()).join() === "查詢空檔,最快時段,週末下午,服務與價格", "the four cards");
    assert((await page.locator(".starter").first().getAttribute("class")).includes("primary"), "the first card is the highlighted one");
    assert((await page.locator("#hero-tagline-text").textContent()) === "線上預約・即時確認", "tagline");
    assert((await page.locator("#hero-avatar").textContent()) === "🛍️" && (await page.locator("#logo").textContent()) === "🛍️", "avatar");
    assert((await page.locator("#input").getAttribute("placeholder")) === "詢問空檔、預約服務……", "placeholder");
    assert((await page.locator("#disclaimer").textContent()) === "AI 可能出錯；預約結果以確認卡片與確認信為準。", "disclaimer");
    assert(await page.locator("#send").isDisabled(), "the send button is off while the box is empty");
    assert(await page.locator("#demo").isHidden() && (await page.locator("#banner").isHidden()), "no warning banners with a live calendar");
    assert((await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--brand").trim())) === "#d6336c", "the shop's accent colour");
    const box = await page.locator(".app").boundingBox();
    assert(box.height >= 840, `the chat fills the screen (${box.height}px)`);
    await shot("01-greeting");
  });

  await step("the box wakes the send button, and the menu card lists services and prices", async () => {
    await page.locator("#input").fill("嗨");
    assert(await page.locator("#send").isEnabled(), "the send button is on once there is text");
    await page.locator("#input").fill("");
    assert(await page.locator("#send").isDisabled(), "and off again when it is emptied");
    await page.locator(".starter").nth(3).click();
    await waitReply(/我們提供以下服務/);
    assert((await page.locator("#hero").isHidden()), "the first screen steps aside once the chat starts");
    const menu = await lastBot().textContent();
    for (const line of ["• 標準服務・60 分鐘・NT$ 800", "• 加長服務・120 分鐘・NT$ 2,400 起", "• 尊榮服務・150 分鐘・NT$ 3,000 起"]) assert(menu.includes(line), `the price list lacks "${line}": ${menu}`);
    assert((await chipTexts()).join() === "標準服務,加長服務,專屬顧問,尊榮服務", `service chips: ${await chipTexts()}`);
  });

  await step("tap a service and a day: only the times that are free in the shop's calendar are offered", async () => {
    await chip("標準服務").click();
    await waitReply(/想預約哪一天的「標準服務」/);
    assert((await chipTexts()).slice(0, 2).join() === "今天,明天", `day chips: ${await chipTexts()}`);
    await chip("明天").click();
    await waitReply(/有以下空檔/);
    const times = await chipTexts();
    assert(times.length === 8 && times.every((t) => /^\d\d:\d\d$/.test(t)), `time chips: ${times}`);
    assert(times.every((t) => t < "13:30" || t >= "17:00"), `no time inside the owner's 14:00-17:00 appointment: ${times}`);
    await shot("02-times");
  });

  await step("a time that is taken gets nearby free times as suggestions", async () => {
    await say("下午三點");
    await waitReply(/15:00 目前無法預約/);
    const near = await chipTexts();
    assert(near.length === 4 && near.includes("17:00") && !near.includes("15:00"), `suggestions: ${near}`);
    await shot("03-taken");
  });

  await step("tapping a suggestion shows the confirmation card with service, time, price and address", async () => {
    await chip("17:00").click();
    const card = page.locator(".card.proposal");
    await card.waitFor();
    const text = await card.textContent();
    for (const part of ["確認預約", "晨光小舖", "標準服務（60 分鐘）", `${zhDate(tomorrow)} · 17:00–18:00`, "NT$ 800", "台北市大安區忠孝東路四段 1 號 3 樓"]) assert(text.includes(part), `the card lacks "${part}": ${text}`);
    assert(!text.includes("GMT"), "no time zone note for a customer in the shop's own time zone");
    await shot("04-card");
  });

  // a second customer looks at the same slot while the first is still typing
  const other = await browser.newContext(phone);
  const otherPage = await other.newPage();
  otherPage.setDefaultTimeout(10000);
  watch(otherPage);
  await step("a second customer is offered the same time while the first is still filling in the card", async () => {
    await otherPage.goto(`${stack.appBase}/s/${SHOP}`);
    await otherPage.locator(".starter").first().waitFor();
    await say("明天下午五點標準服務", otherPage);
    await otherPage.locator(".card.proposal").waitFor();
  });

  await step("the form checks the details before anything is booked", async () => {
    const card = page.locator(".card.proposal");
    await card.getByRole("button", { name: "確認預約" }).click();
    await card.locator(".error").waitFor({ state: "visible" });
    assert((await card.locator(".error").textContent()).includes("姓名"), "name error");
    await card.locator("input[name=name]").fill("王小明");
    await card.locator("input[name=phone]").fill("12");
    await card.getByRole("button", { name: "確認預約" }).click();
    await page.waitForFunction(() => /手機號碼/.test(document.querySelector(".card.proposal .error")?.textContent ?? ""));
    await shot("05-card-error");
    assert(stack.events().length === 0, "nothing in the shop's calendar yet");
  });

  let code;
  await step("confirming books it: success card, calendar buttons, the invite e-mail and the shop's Google Calendar", async () => {
    const card = page.locator(".card.proposal");
    await card.locator("input[name=phone]").fill("0912 345 678");
    await card.locator("input[name=email]").fill("ming@example.com");
    await card.getByRole("button", { name: "確認預約" }).click();
    const booked = page.locator(".card.booking");
    await booked.waitFor();
    code = (await booked.locator(".badge").textContent()).replace("預約成功 · ", "").trim();
    assert(/^BK-[A-Z0-9]{6}$/.test(code), `booking code ${code}`);
    const bubble = await lastBot().textContent();
    assert(bubble.startsWith(`預約成功！「標準服務」${zhDate(tomorrow)} 17:00，預約編號 ${code}。`), bubble);
    assert((await booked.textContent()).includes("標準服務｜") && (await booked.textContent()).includes("17:00–18:00"), "booking summary");
    const google = await booked.getByRole("link", { name: "加入 Google 日曆" }).getAttribute("href");
    assert(google.startsWith("https://calendar.google.com/calendar/render?action=TEMPLATE"), google);
    assert(new URL(google).searchParams.get("text") === "晨光小舖｜標準服務", google);
    assert(new URL(google).searchParams.get("dates") === `${new Date(taipeiMs(tomorrow, "17:00")).toISOString().replace(/[-:]|\.\d{3}/g, "")}/${new Date(taipeiMs(tomorrow, "18:00")).toISOString().replace(/[-:]|\.\d{3}/g, "")}`, google);
    const icsHref = await booked.getByRole("link", { name: /\.ics/ }).getAttribute("href");
    const ics = await page.evaluate((url) => fetch(url).then((r) => r.text()), icsHref);
    assert(/METHOD:PUBLISH/.test(ics) && ics.includes(`UID:${code}@`), ics);
    assert((await booked.getByRole("link", { name: "致電店家" }).getAttribute("href")) === "tel:+886223456789", "tel link");
    assert((await booked.getByRole("link", { name: "地圖導航" }).getAttribute("href")).startsWith("https://www.google.com/maps/search/"), "map link");
    assert((await booked.locator(".invite").textContent()).includes("m***@example.com"), await booked.locator(".invite").textContent());
    await shot("06-booked");
    if (calendarMode === "script") {
      // through the owner's Apps Script bridge: Google Calendar itself invites the customer, and only the owner's notice is e-mailed
      assert((await booked.locator(".invite").textContent()).startsWith("Google 日曆已將邀請寄到 m***@example.com"), await booked.locator(".invite").textContent());
      await waitFor(() => stack.bridge.mails.length >= 1, "the owner's notice");
      assert(stack.bridge.mails[0].to.join() === stack.bridge.owner && stack.bridge.mails[0].replyTo === "ming@example.com", JSON.stringify(stack.bridge.mails[0]));
      assert(stack.events()[0].attendees.some((a) => a.email === "ming@example.com") && stack.events()[0].sendUpdates === "all", "the customer is a guest of the event");
    } else {
      await waitFor(() => stack.mails.length >= 2, "the two e-mails");
      const mail = stack.mails.find((m) => toOf(m) === "ming@example.com");
      assert(mail && /METHOD:REQUEST/.test(calendarOf(mail)) && calendarOf(mail).includes(`UID:${code}@`), "the customer's invite");
    }
    const [event] = stack.events();
    assert(stack.events().length === 1 && event.summary === "標準服務｜王小明" && event.start === taipeiMs(tomorrow, "17:00"), JSON.stringify(event));
  });

  await step("the second customer, who saw the same time, is told it has just gone and gets other times", async () => {
    const card = otherPage.locator(".card.proposal");
    await card.locator("input[name=name]").fill("陳大文");
    await card.locator("input[name=phone]").fill("0922 333 444");
    await card.locator("input[name=email]").fill("dawen@example.com");
    await card.getByRole("button", { name: "確認預約" }).click();
    await waitReply(/剛剛被預約走了/, otherPage);
    assert((await otherPage.locator(".card").count()) === 0, "the card is gone");
    const alternatives = await chipTexts(otherPage);
    assert(alternatives.length === 4 && !alternatives.includes("17:00"), `alternatives: ${alternatives}`);
    await shot("07-taken-by-someone-else", otherPage);
    assert(stack.events().length === 1, "no double booking");
    await chip(alternatives[0], otherPage).click();
    await otherPage.locator(".card.proposal").waitFor();
  });

  await step("the conversation survives a reload, and nothing about the customer is kept on the device: the card asks for the details again", async () => {
    // a device that ran an earlier version still holds the remembered details: they must go
    await page.evaluate(() => localStorage.setItem("tb.profile", JSON.stringify({ name: "王小明", phone: "0912 345 678", email: "ming@example.com" })));
    await page.reload();
    await page.locator(".card.booking").waitFor();
    assert((await page.locator(".card.booking .badge").textContent()).includes(code), "booking card restored");
    assert((await page.evaluate(() => localStorage.getItem("tb.profile"))) === null, "the old remembered details are removed");
    await say("明天下午六點標準服務");
    const card = page.locator(".card.proposal");
    await card.waitFor();
    for (const name of ["name", "phone", "email"]) assert((await card.locator(`input[name=${name}]`).inputValue()) === "", `${name} is empty`);
    assert((await card.locator("input[type=checkbox]").count()) === 0, "there is no remember box");
    const kept = await page.evaluate(() => Object.values(localStorage).join("\n"));
    for (const detail of ["王小明", "0912", "912345678", "ming@example.com"]) assert(!kept.includes(detail), `the device keeps ${detail}`);
    await card.getByRole("button", { name: "先不要" }).click();
    await waitReply(/我還沒有為您預約/);
    assert((await page.locator(".card.proposal").count()) === 0, "the card is gone");
    assert((await chipTexts()).join() === "其他時間,換一天,重新開始", "follow-up chips");
  });

  await step("the menu switches the page to English, and a new chat greets in English, without a name", async () => {
    await page.locator("#menu-button").click();
    await page.locator("#drawer-lang").click();
    assert((await page.locator("#drawer-new").textContent()) === "New chat" && (await page.locator("#drawer-shop").textContent()) === "Morning Light Shop", "menu");
    assert((await page.locator("#input").getAttribute("placeholder")) === "Ask about free times or book…", "placeholder");
    assert((await page.locator(".card.booking .badge").textContent()).startsWith("Booked · BK-"), "the booking card follows the language");
    await page.locator("#drawer-new").click();
    await page.locator(".starter").first().waitFor();
    await drawerClosed();
    assert((await page.locator("#hero-title").textContent()) === "Hi! What would you like to book?", await page.locator("#hero-title").textContent());
    assert((await page.locator(".starter strong").allTextContents()).join() === "Check availability,Earliest time,Weekend afternoon,Services & prices", "English cards");
    assert((await page.locator("#hero-tagline-text").textContent()).startsWith("Online booking"), "English tagline");
    await shot("08-english");
    await page.locator("#menu-button").click();
    await page.locator("#drawer-lang").click();
    await page.locator("#drawer-close").click();
    await drawerClosed();
    assert((await page.locator("#hero-title").textContent()) === "嗨！想預約什麼？", "back in Chinese, the greeting has no name");
    await shot("09-new-chat");
  });

  await step("the cards answer the soonest time and the weekend question, whatever day it is", async () => {
    await page.locator(".starter").nth(1).click();
    await waitReply(/最快可以預約的時段/);
    const soon = await chipTexts();
    assert(soon.length > 0 && soon.every((t) => /^\d+\/\d+（週.） \d\d:\d\d$/.test(t)), `earliest times: ${soon}`);
    await shot("10-earliest");
    await page.locator("#menu-button").click();
    await page.locator("#drawer-new").click();
    await page.locator(".starter").first().waitFor();
    await page.locator(".starter").nth(2).click();
    await waitReply(/^這個週末下午/);
    await shot("11-weekend");
  });

  await step("the menu: shop details, Escape closes it and gives the focus back, and the page behind it is inert", async () => {
    await page.locator("#menu-button").click();
    assert((await page.locator("#app").evaluate((el) => el.inert)) === true, "the page behind the menu is inert");
    await page.locator("#drawer-info").click();
    const info = await page.locator("#shop-info").textContent();
    for (const part of ["台北市大安區忠孝東路四段 1 號 3 樓", "+886 2 2345 6789", "10:00–20:00"]) assert(info.includes(part), `shop info lacks "${part}": ${info}`);
    await page.locator("#drawer-privacy").click();
    assert((await page.locator("#privacy-text").textContent()).includes("不會交給 AI 模型"), "privacy text");
    await shot("12-menu");
    await page.keyboard.press("Escape");
    await drawerClosed();
    assert((await page.locator("#app").evaluate((el) => el.inert)) === false, "the page is usable again");
    assert((await page.evaluate(() => document.activeElement?.id)) === "menu-button", "the focus is back on the menu button");
  });

  await step("dark mode and a desktop-sized window look right", async () => {
    const dark = await browser.newContext({ ...phone, colorScheme: "dark" });
    const darkPage = await dark.newPage();
    await darkPage.goto(`${stack.appBase}/s/${SHOP}`);
    await darkPage.locator(".starter").first().waitFor();
    await darkPage.screenshot({ path: `${shots}/13-dark.png` });
    await dark.close();
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: "Asia/Taipei", locale: "zh-TW" });
    const widePage = await desktop.newPage();
    await widePage.goto(`${stack.appBase}/s/${SHOP}`);
    await widePage.locator(".starter").first().waitFor();
    await widePage.screenshot({ path: `${shots}/14-desktop.png` });
    await desktop.close();
  });

  await step("a shop with one service: the first screen is one information card, and only a date and a time are asked for", async () => {
    soloStack = await startStack({ calendar: calendarMode, editShop: oneService });
    const solo = await browser.newContext(phone);
    // the server needs a moment to open a chat (it reads the calendar first): the first screen must not wait for it
    let opened = 0;
    let answered = false;
    await solo.route("**/api/sessions", async (route) => {
      opened += 1;
      await new Promise((resolve) => setTimeout(resolve, 2500));
      answered = true;
      await route.continue();
    });
    const soloPage = await solo.newPage();
    soloPage.setDefaultTimeout(10000);
    watch(soloPage);
    await soloPage.goto(`${soloStack.appBase}/s/${SHOP}`);
    await soloPage.locator(".starter").first().waitFor();
    assert(!answered, "the first screen is complete before the server has opened the chat");
    assert((await soloPage.locator(".starter").count()) === 1 && (await soloPage.locator("button.starter").count()) === 0, "one card, and it is not a button");
    assert((await soloPage.locator(".starter").evaluate((el) => el.tagName)) === "DIV", "an information card is not a button");
    assert((await soloPage.locator(".starter strong").textContent()) === "服务与价格", "the card's title, as the owner wrote it");
    assert((await soloPage.locator(".starter > span").textContent()) === "一對一服務・60 分鐘・NT$ 800", "the card's line comes from the service");
    const [card, row] = await Promise.all([soloPage.locator(".starter").boundingBox(), soloPage.locator("#starters").boundingBox()]);
    assert(Math.abs(card.width - row.width) < 1, `the lone card takes the whole row (${card.width}px of ${row.width}px)`);
    assert((await soloPage.locator("#hero-title").textContent()) === "嗨！想預約什麼時候？", "the greeting asks when, not what");
    const intro = await soloPage.locator("#hero-intro").textContent();
    assert(intro.includes("日期與時間") && !intro.includes("服務"), intro);
    assert((await soloPage.locator("#input").getAttribute("placeholder")) === "輸入想預約的日期與時間……", "the box asks for a date and a time");
    await soloPage.locator(".starter").click();
    await soloPage.waitForTimeout(300);
    assert((await soloPage.locator(".msg.user").count()) === 0 && (await soloPage.locator("#hero").isVisible()), "tapping an information card sends nothing");
    await soloPage.screenshot({ path: `${shots}/15-one-service.png` });

    // typed while the chat is still being opened: the message joins that chat, and is not lost when it arrives
    assert(!answered, "the chat is still being opened");
    await say("明天下午2點30分", soloPage);
    const proposal = soloPage.locator(".card.proposal");
    await proposal.waitFor();
    assert(opened === 1, `the message joined the chat that was being opened (${opened} chats were opened)`);
    assert((await soloPage.locator(".msg.user .bubble").allTextContents()).join() === "明天下午2點30分", "the customer's message is still on the screen");
    const text = await proposal.textContent();
    for (const part of ["一對一服務（60 分鐘）", `${zhDate(tomorrow)} · 14:30–15:30`, "NT$ 800"]) assert(text.includes(part), `the card lacks "${part}": ${text}`);
    const said = (await soloPage.locator(".msg.bot .bubble").allTextContents()).join("\n");
    assert(!/哪一項服務|不確定/.test(said), `the service was asked about: ${said}`);
    await soloPage.screenshot({ path: `${shots}/16-one-service-card.png` });
    await proposal.locator("input[name=name]").fill("王小明");
    await proposal.locator("input[name=phone]").fill("0912 345 678");
    await proposal.getByRole("button", { name: "確認預約" }).click();
    await soloPage.locator(".card.booking").waitFor();
    const [event] = soloStack.events();
    assert(soloStack.events().length === 1 && event.summary === "一對一服務｜王小明" && event.start === taipeiMs(tomorrow, "14:30"), JSON.stringify(event));
    await solo.close();
  });

  await step("an unknown shop link says so instead of breaking", async () => {
    const lost = await context.newPage(); // not watched: the browser itself logs the 404 of this page as a console error
    const response = await lost.goto(`${stack.appBase}/s/no-such-shop`);
    assert(response.status() === 404, `HTTP ${response.status()}`);
    await lost.close();
  });

  await step("nothing in the browser console: no errors, no CSP violations", async () => {
    assert(problems.length === 0, problems.join("\n"));
  });
} catch {
  failed = true;
  stack?.printLogs();
  soloStack?.printLogs();
} finally {
  await browser?.close();
  await stack?.stop();
  await soloStack?.stop();
}
console.log(failed ? "\n\x1b[31mBrowser e2e FAILED\x1b[0m" : `\n\x1b[32mAll ${results.length} browser steps passed.\x1b[0m  Screenshots: ${shots}`);
process.exit(failed ? 1 : 0);
