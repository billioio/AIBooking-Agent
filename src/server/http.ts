// The HTTP server: the shop's booking page (the link a shop pastes into LINE), the chat API, the signed calendar download and the
// static web app.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, normalize, resolve, sep } from "node:path";
import { icsEventFor, verifyDownload } from "../calendar/event";
import { buildIcs } from "../calendar/ics";
import type { BookingService } from "../booking/service";
import { shopView, type ChatService } from "../chat/service";
import { hostNameOf, type Config } from "../core/config";
import type { Logger } from "../core/log";
import { shopName } from "../core/shops";
import { isLang, type Lang, type ShopInfo } from "../core/types";
import type { Mailer } from "../mail/mailer";
import { bearerMatches, clientIp, RateLimiter } from "./security";

export interface AppDeps {
  config: Config;
  chat: ChatService;
  shops: ShopInfo[];
  booking: BookingService;
  mailMode: Mailer["mode"];
  signingSecret: string;
  log: Logger;
  /** Folder with the built web app (index.html, chat.js, chat.css ...). */
  webRoot: string;
  now?: () => Date;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 32 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 200): string => (typeof value === "string" ? value.slice(0, max) : "");
const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const DESCRIPTION: Record<Lang, string> = {
  "zh-TW": "用 AI 聊天選擇服務與時間，依店家行事曆即時查詢空檔並完成預約。",
  en: "Chat with the AI assistant: pick a service and a time, see the shop's free slots in real time and book.",
};
const PRODUCT: Record<Lang, string> = { "zh-TW": "AI 預約助理", en: "AI booking assistant" };

export function createApp(deps: AppDeps): Server {
  const { config, chat, shops, booking, log } = deps;
  const now = (): Date => deps.now?.() ?? new Date();
  const webRoot = resolve(deps.webRoot);
  const chatLimiter = new RateLimiter(config.rateLimit.chatPerMinute);
  const sessionLimiter = new RateLimiter(config.rateLimit.sessionsPerHour, 3_600_000);
  const confirmLimiter = new RateLimiter(config.rateLimit.confirmPerMinute);
  const dailyBookingLimiter = new RateLimiter(config.rateLimit.bookingsPerDay, 86_400_000);
  const lightLimiter = new RateLimiter(120);
  const authFailureLimiter = new RateLimiter(10);

  const send = (res: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}): void => {
    res.writeHead(status, {
      "content-type": type,
      "content-length": Buffer.byteLength(body),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": CSP,
      ...headers,
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void =>
    send(res, status, JSON.stringify(body), "application/json; charset=utf-8", { "cache-control": "no-store", ...headers });

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) throw new HttpError(415, "send application/json");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, "request too large");
      chunks.push(chunk);
    }
    try {
      const raw = Buffer.concat(chunks).toString("utf8");
      const value: unknown = raw ? JSON.parse(raw) : {};
      if (!isRecord(value)) throw new Error("not an object");
      return value;
    } catch {
      throw new HttpError(400, "invalid JSON");
    }
  };

  const limited = (res: ServerResponse, limiter: RateLimiter, req: IncomingMessage): boolean => {
    const wait = limiter.check(clientIp(req, config.trustProxyHops));
    if (wait === 0) return false;
    json(res, 429, { error: "too many requests, slow down a little" }, { "retry-after": String(wait) });
    return true;
  };
  const authorized = (req: IncomingMessage): boolean => !config.accessCode || bearerMatches(req.headers.authorization, config.accessCode);

  async function status(): Promise<Record<string, unknown>> {
    const calendars = await Promise.all(shops.map(async (shop) => ({ shop: shop.id, ...(await booking.ping(shop)) })));
    return {
      ai: chat.brain === "llm" ? { mode: "llm", model: config.llm.model } : { mode: "guided" },
      calendar: { mode: booking.kind, shops: calendars },
      mail: { mode: deps.mailMode },
      shops: shops.map((s) => s.id),
      accessCodeRequired: Boolean(config.accessCode),
    };
  }

  // ---------- pages ----------

  async function readTemplate(): Promise<string> {
    try {
      return await readFile(join(webRoot, "index.html"), "utf8");
    } catch {
      throw new HttpError(404, "not found");
    }
  }

  // The page behind a shop's link. The shop's name and a short description go into the <head> (and the Open Graph tags that LINE
  // reads for the link preview) on the server, so the preview is right before any script runs. The shop itself (its cards, services and
  // hours) goes into the page too, so the first screen is complete before the chat has asked the server for anything; behind an access
  // code it stays out of the page, as it stays out of the API.
  async function shopPage(res: ServerResponse, shop: ShopInfo | undefined, url: URL, head: boolean): Promise<void> {
    const asked = url.searchParams.get("lang");
    const lang: Lang = asked && isLang(asked) ? asked : (shop?.language ?? "zh-TW");
    const title = shop ? `${shopName(shop, lang)}｜${PRODUCT[lang]}` : PRODUCT[lang];
    const link = shop ? `${config.publicOrigin}/s/${shop.id}` : config.publicOrigin;
    const tags = [
      `<meta name="description" content="${esc(DESCRIPTION[lang])}" />`,
      `<meta property="og:type" content="website" />`,
      `<meta property="og:title" content="${esc(title)}" />`,
      `<meta property="og:description" content="${esc(DESCRIPTION[lang])}" />`,
      `<meta property="og:url" content="${esc(link)}" />`,
      ...(shop?.logoUrl ? [`<meta property="og:image" content="${esc(shop.logoUrl)}" />`] : []),
    ].join("\n    ");
    const avatar = shop ? (shop.avatar ?? Array.from(shop.name)[0] ?? "約") : "約";
    const page = (await readTemplate())
      .replaceAll("{{LANG}}", () => lang)
      .replaceAll("{{TITLE}}", () => esc(title))
      .replaceAll("{{SHOP}}", () => esc(shop ? shopName(shop, lang) : PRODUCT[lang]))
      .replaceAll("{{PRODUCT}}", () => esc(PRODUCT[lang]))
      .replaceAll("{{AVATAR}}", () => esc(avatar))
      .replaceAll("{{SHOP_DATA}}", () => (shop && !config.accessCode ? esc(JSON.stringify(shopView(shop, lang))) : ""))
      .replaceAll("{{HEAD}}", () => tags);
    send(res, 200, head ? "" : page, "text/html; charset=utf-8", { "cache-control": "no-cache", ...(head ? { "content-length": String(Buffer.byteLength(page)) } : {}) });
  }

  function shopList(res: ServerResponse): void {
    const items = shops.map((s) => `<li><a href="/s/${esc(s.id)}">${esc(s.name)}</a></li>`).join("");
    send(res, 200, `<!doctype html><html lang="zh-TW"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${esc(PRODUCT["zh-TW"])}</title><link rel="stylesheet" href="/chat.css" /></head><body><main class="shop-list"><h1>${esc(PRODUCT["zh-TW"])}</h1><ul>${items}</ul></main></body></html>`, "text/html; charset=utf-8", { "cache-control": "no-cache" });
  }

  async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    let relative: string;
    try {
      relative = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, "bad path");
    }
    const file = resolve(join(webRoot, normalize(relative)));
    const type = MIME[file.slice(file.lastIndexOf("."))];
    if (!file.startsWith(webRoot + sep) || !type || file.endsWith(`${sep}index.html`)) throw new HttpError(404, "not found");
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new HttpError(404, "not found");
    }
    send(res, 200, data, type, { "cache-control": "no-cache" });
  }

  // ---------- routes ----------

  async function route(req: IncomingMessage, res: ServerResponse, pathname: string, url: URL): Promise<void> {
    const method = req.method ?? "GET";

    if (pathname === "/healthz") return json(res, 200, { status: "ok" });

    if (pathname === "/api/status" && method === "GET") {
      if (limited(res, lightLimiter, req)) return;
      return json(res, 200, await status());
    }

    if (pathname === "/api/calendar.ics" && method === "GET") {
      if (limited(res, lightLimiter, req)) return;
      const details = verifyDownload(deps.signingSecret, url.searchParams.get("d") ?? "", url.searchParams.get("s") ?? "");
      if (!details) throw new HttpError(404, "this calendar link is not valid");
      let ics: string;
      try {
        ics = buildIcs(icsEventFor(details, { method: "PUBLISH", now: now(), reminderMinutes: config.invites.reminderMinutes, uidDomain: config.invites.uidDomain }));
      } catch {
        throw new HttpError(404, "this calendar link is not valid");
      }
      return send(res, 200, ics, "text/calendar; charset=utf-8", {
        "content-disposition": `inline; filename="booking-${details.code.replace(/[^A-Za-z0-9_-]/g, "")}.ics"`,
        "cache-control": "private, max-age=300",
      });
    }

    if (pathname.startsWith("/api/")) {
      if (!authorized(req)) {
        if (limited(res, authFailureLimiter, req)) return; // guessing the access code is slowed down, not just refused
        throw new HttpError(401, "access code required");
      }
      if (method !== "POST") throw new HttpError(405, "POST only");

      if (pathname === "/api/sessions") {
        if (limited(res, sessionLimiter, req) || limited(res, chatLimiter, req)) return;
        const body = await readJson(req);
        const lang = text(body.lang, 8);
        const result = await chat.createSession(text(body.shop, 60), { timeZone: text(body.timeZone, 64), lang: isLang(lang) ? lang : undefined });
        return "error" in result ? json(res, 404, result) : json(res, 200, result);
      }
      if (pathname === "/api/chat") {
        if (limited(res, chatLimiter, req)) return;
        const body = await readJson(req);
        const message = text(body.message, 2000).trim();
        if (!message) throw new HttpError(400, "message is empty");
        const lang = text(body.lang, 8);
        const result = await chat.message(text(body.sessionId, 80), message, isLang(lang) ? lang : undefined);
        return "error" in result ? json(res, 404, result) : json(res, 200, result);
      }
      const proposal = /^\/api\/proposals\/([\w-]{1,64})\/(confirm|dismiss)$/.exec(pathname);
      if (proposal) {
        if (limited(res, confirmLimiter, req)) return;
        const body = await readJson(req);
        const sessionId = text(body.sessionId, 80);
        if (proposal[2] === "dismiss") {
          const result = chat.dismiss(sessionId, proposal[1]!);
          return json(res, result.ok ? 200 : 404, result);
        }
        const ip = clientIp(req, config.trustProxyHops);
        const wait = dailyBookingLimiter.peek(ip);
        if (wait > 0) return json(res, 429, { error: "too many bookings from this connection today, please call the shop" }, { "retry-after": String(wait) });
        const lang = text(body.lang, 8);
        const result = await chat.confirm(sessionId, proposal[1]!, { name: body.name, phone: body.phone, email: body.email }, isLang(lang) ? lang : undefined);
        if (result.ok) dailyBookingLimiter.hit(ip);
        const code = result.ok ? 200 : result.next === "expired" ? 404 : result.next === "fix" ? 422 : result.next === "retry" ? 502 : 409;
        return json(res, code, result);
      }
      const resend = /^\/api\/bookings\/([\w-]{1,40})\/resend$/.exec(pathname);
      if (resend) {
        if (limited(res, confirmLimiter, req)) return;
        const body = await readJson(req);
        const result = await chat.resend(text(body.sessionId, 80), resend[1]!);
        return "error" in result ? json(res, 404, result) : json(res, 200, result);
      }
      throw new HttpError(404, "not found");
    }

    if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "not allowed");
    const head = method === "HEAD";
    if (pathname === "/") {
      if (shops.length === 1) return void res.writeHead(302, { location: `/s/${shops[0]!.id}${url.search}`, "cache-control": "no-cache" }).end();
      return shopList(res);
    }
    const page = /^\/s\/([a-z0-9-]{2,40})\/?$/.exec(pathname);
    if (page) {
      const shop = shops.find((s) => s.id === page[1]);
      if (!shop) throw new HttpError(404, "unknown shop");
      return shopPage(res, shop, url, head);
    }
    return serveStatic(res, pathname);
  }

  return createServer((req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    res.on("finish", () => {
      if (url.pathname.startsWith("/api/")) log.debug("request", { method: req.method, path: url.pathname.replace(/\/(?:prp|BK)[\w-]+/g, "/:id"), status: res.statusCode, ms: Date.now() - started });
    });
    void (async () => {
      try {
        // DNS-rebinding protection: only answer for host names this server is known by.
        if (url.pathname !== "/healthz" && !config.allowedHosts.has(hostNameOf(req.headers.host))) throw new HttpError(421, "host not allowed (see ALLOWED_HOSTS)");
        await route(req, res, url.pathname, url);
      } catch (error) {
        if (res.headersSent) return void res.end();
        if (error instanceof HttpError) return json(res, error.status, { error: error.message });
        log.error("request failed", { path: url.pathname, error });
        json(res, 500, { error: "internal_error" });
      }
    })();
  });
}
