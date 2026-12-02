// Environment configuration. Every problem is collected, so an operator sees all of them at once instead of one per restart.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

export interface GoogleConfig {
  /** The service account's JSON key (file contents). */
  serviceAccountJson?: string;
  oauth?: { clientId: string; clientSecret: string; refreshToken: string };
  /** Only for tests: a different calendar API / token endpoint. */
  apiBase?: string;
  tokenUrl?: string;
  timeoutMs: number;
}

/** The owner's Google Apps Script bridge: reads their calendar, writes bookings into it, invites the customer and e-mails the owner. */
export interface AppsScriptConfig {
  url: string;
  secret: string;
  timeoutMs: number;
}

/** The company proxy that calls to Google and the AI model leave through: the usual HTTPS_PROXY, HTTP_PROXY and NO_PROXY variables. */
export interface ProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

export interface Config {
  env: "development" | "production" | "test";
  port: number;
  bind: string;
  /** The address this server is known by (no trailing slash): it is always an allowed Host, and must be https in production. */
  publicOrigin: string;
  /** The hosting service this server found itself on (from the environment it provides), when it is one we know. */
  hosted?: string;
  allowedHosts: Set<string>;
  /** Optional shared secret for /api (Bearer): turns the shop link into a private one while you are still testing. */
  accessCode?: string;
  /** HMAC key for signed calendar links. When unset a random key is created and kept in the database. */
  signingSecret?: string;
  dbPath: string;
  trustProxyHops: number;
  /** JSON file with the shops (services, hours, calendar). Unset: config/shops.json when it exists, else a built-in sample. */
  shopsFile?: string;
  /** The same JSON written straight into the environment (hosts without files). Wins over the file. */
  shopsJson?: string;
  /** Set when this computer reaches the internet through a proxy (an office network). Unset on a normal host. */
  proxy?: ProxyConfig;
  calendar: {
    mode: "google" | "script" | "demo";
    google: GoogleConfig;
    script?: AppsScriptConfig;
    /** How long a browsing calendar read is reused. Bookings always read fresh. */
    cacheMs: number;
  };
  llm: {
    enabled: boolean;
    baseUrl: string;
    apiKey?: string;
    model?: string;
    /** How long one request to the model may take. */
    timeoutMs: number;
    /** How long the model may take for one customer message in all (it may be asked several times): past that the message is answered in guided mode. */
    turnTimeoutMs: number;
    /** Sent to the model as `reasoning_effort`; unset = the model's own default. */
    reasoningEffort?: string;
    /** Customer messages the AI model answers per day, for the whole server: past that the chat continues in guided mode. */
    maxTurnsPerDay: number;
  };
  mail: {
    /** "script": the shop's notice goes through the Apps Script bridge (the owner's own Gmail), over https. */
    transport: "smtp" | "script" | "file";
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    /** Sender display name; unset = the shop's name. */
    fromName?: string;
    fromEmail: string;
    outboxDir: string;
    /** Extra addresses that receive a copy of every booking (on top of each shop's own notifyEmail). */
    copyTo: string[];
    timeoutMs: number;
  };
  invites: {
    reminderMinutes: number;
    uidDomain: string;
    /** The owner's phone-calendar accounts (OWNER_CALENDAR_EMAIL): Google Calendar invites them to every booking, next to the customer. */
    ownerEmails: string[];
  };
  defaultPhoneCountryCode?: string;
  rateLimit: { chatPerMinute: number; confirmPerMinute: number; sessionsPerHour: number; bookingsPerDay: number; bookingsPerEmailPerDay: number };
  log: { level: LogLevel; format: "pretty" | "json" };
}

const EMAIL_RE = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;
export const isEmail = (value: string): boolean => value.length <= 254 && EMAIL_RE.test(value);

// "127.0.0.1:8790" -> "127.0.0.1", "[::1]:8790" -> "[::1]", "Example.com" -> "example.com"; a bare IPv6 address is kept whole.
export function hostNameOf(host: string | undefined): string {
  if (!host) return "";
  const lower = host.trim().toLowerCase();
  if (lower.startsWith("[")) return lower.slice(0, lower.indexOf("]") + 1);
  if (lower.split(":").length > 2) return lower;
  return lower.replace(/:\d+$/, "");
}

export const isLoopbackHost = (host: string): boolean => {
  const name = hostNameOf(host);
  return name === "localhost" || name === "[::1]" || name === "::1" || name.startsWith("127.");
};

// Hosting services tell the app its own public address through the environment. Knowing it saves the owner a setting that
// cannot be known before the first deploy (the address is only assigned then).
const HOSTS: Array<{ name: string; url: (env: Record<string, string | undefined>) => string | undefined }> = [
  { name: "Render", url: (env) => env.RENDER_EXTERNAL_URL },
  { name: "Railway", url: (env) => (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : undefined) },
  { name: "Zeabur", url: (env) => env.ZEABUR_WEB_URL },
  { name: "Koyeb", url: (env) => (env.KOYEB_PUBLIC_DOMAIN ? `https://${env.KOYEB_PUBLIC_DOMAIN}` : undefined) },
  { name: "Hugging Face Spaces", url: (env) => (env.SPACE_HOST ? `https://${env.SPACE_HOST}` : undefined) },
  { name: "Fly.io", url: (env) => (env.FLY_APP_NAME ? `https://${env.FLY_APP_NAME}.fly.dev` : undefined) },
];

export function detectHost(env: Record<string, string | undefined>): { name: string; url: string } | undefined {
  for (const host of HOSTS) {
    const url = host.url(env)?.trim();
    if (url && /^https:\/\/[^\s/]+\/?$/.test(url)) return { name: host.name, url: url.replace(/\/$/, "") };
  }
  return undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const problems: string[] = [];
  const text = (key: string, fallback = ""): string => (env[key] ?? "").trim() || fallback;
  const list = (key: string): string[] =>
    text(key)
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const raw = text(key);
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${key} must be a whole number between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return value;
  };
  const oneOf = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const raw = text(key).toLowerCase();
    if (!raw) return fallback;
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${key} must be one of: ${allowed.join(", ")} (got "${raw}")`);
    return fallback;
  };
  const url = (key: string, fallback: string): URL => {
    const raw = text(key, fallback);
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
      return parsed;
    } catch {
      problems.push(`${key} must be an http(s) URL (got "${raw}")`);
      return new URL(fallback);
    }
  };

  const hosted = detectHost(env);
  const nodeEnv = oneOf("NODE_ENV", ["development", "production", "test"] as const, hosted ? "production" : "development");
  const production = nodeEnv === "production";
  const port = int("PORT", 8790, 0, 65535);
  const bind = text("BIND", hosted ? "0.0.0.0" : "127.0.0.1");

  const publicUrl = url("PUBLIC_BASE_URL", hosted?.url ?? `http://127.0.0.1:${port}`);
  const publicOrigin = publicUrl.origin;
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) problems.push("PUBLIC_BASE_URL must be an origin only (scheme, host and port: no path)");
  if (production && (publicUrl.protocol !== "https:" || isLoopbackHost(publicUrl.host))) {
    problems.push("PUBLIC_BASE_URL must be the public https:// URL of this server when NODE_ENV=production (it is the address customers open from LINE)");
  }

  const accessCode = text("ACCESS_CODE") || undefined;
  if (accessCode && accessCode.length < 8) problems.push("ACCESS_CODE must be at least 8 characters");

  const allowedHosts = new Set<string>([hostNameOf(publicUrl.host), ...list("ALLOWED_HOSTS").map(hostNameOf)]);
  if (!production) for (const host of ["localhost", "127.0.0.1", "[::1]"]) allowedHosts.add(host);

  const signingSecret = text("SIGNING_SECRET") || undefined;
  if (signingSecret && signingSecret.length < 16) problems.push("SIGNING_SECRET must be at least 16 characters");

  // ----- Google Calendar -----
  let serviceAccountJson = text("GOOGLE_SERVICE_ACCOUNT_JSON") || undefined;
  const keyFile = text("GOOGLE_SERVICE_ACCOUNT_FILE");
  if (keyFile && !serviceAccountJson) {
    try {
      serviceAccountJson = readFileSync(keyFile, "utf8");
    } catch (error) {
      problems.push(`GOOGLE_SERVICE_ACCOUNT_FILE cannot be read (${keyFile}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const oauthId = text("GOOGLE_OAUTH_CLIENT_ID");
  const oauthSecret = text("GOOGLE_OAUTH_CLIENT_SECRET");
  const oauthRefresh = text("GOOGLE_OAUTH_REFRESH_TOKEN");
  const oauthParts = [oauthId, oauthSecret, oauthRefresh].filter(Boolean).length;
  if (oauthParts > 0 && oauthParts < 3) {
    problems.push(
      /^https?:\/\/script\.google\.com\//i.test(oauthId)
        ? "GOOGLE_OAUTH_CLIENT_ID holds an Apps Script Web app URL: that belongs in APPS_SCRIPT_URL. Leave the three GOOGLE_OAUTH_... lines empty (nothing after the =)"
        : "GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REFRESH_TOKEN must be set together. You do not need them with the Apps Script bridge: leave all three empty (nothing after the =)",
    );
  }
  const oauth = oauthParts === 3 ? { clientId: oauthId, clientSecret: oauthSecret, refreshToken: oauthRefresh } : undefined;
  if (serviceAccountJson && oauth) problems.push("Use either a Google service account or OAuth credentials, not both");
  const hasGoogleCredentials = Boolean(serviceAccountJson || oauth);

  // The owner's Google Apps Script bridge (the easy way: no Google Cloud project, and it works over https only).
  const scriptUrl = text("APPS_SCRIPT_URL") || undefined;
  const scriptSecret = text("APPS_SCRIPT_SECRET") || undefined;
  if (Boolean(scriptUrl) !== Boolean(scriptSecret)) problems.push("APPS_SCRIPT_URL and APPS_SCRIPT_SECRET must be set together");
  if (scriptSecret && scriptSecret.length < 20) problems.push("APPS_SCRIPT_SECRET must be at least 20 characters: a long random string, the same one that is written into the script");
  if (scriptUrl) {
    const googleScript = /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/\s]+\/)?macros\/s\/[\w-]+\/exec$/.test(scriptUrl);
    const local = !production && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(scriptUrl);
    if (!googleScript && !local) {
      const hint = /\/dev(?:[?#].*)?$/.test(scriptUrl) ? " (yours ends in /dev, the test address: use the one ending in /exec)" : !/^https?:\/\//i.test(scriptUrl) ? " (it must start with https://)" : "";
      problems.push(`APPS_SCRIPT_URL must be the Web app URL that Google shows after you deploy the script: https://script.google.com/macros/s/<deployment id>/exec${hint}`);
    }
  }
  const hasScript = Boolean(scriptUrl && scriptSecret);
  if (hasScript && hasGoogleCredentials && !text("CALENDAR_MODE")) problems.push("Both the Apps Script bridge and Google credentials are set: choose one with CALENDAR_MODE=script or CALENDAR_MODE=google");
  const calendarMode = oneOf("CALENDAR_MODE", ["google", "script", "demo"] as const, hasScript ? "script" : hasGoogleCredentials ? "google" : "demo");
  if (calendarMode === "script" && !hasScript) problems.push("CALENDAR_MODE=script needs APPS_SCRIPT_URL and APPS_SCRIPT_SECRET");
  if (calendarMode === "google" && !hasGoogleCredentials && !problems.some((p) => p.startsWith("GOOGLE_"))) {
    problems.push("CALENDAR_MODE=google needs GOOGLE_SERVICE_ACCOUNT_FILE (recommended) or the three GOOGLE_OAUTH_* settings");
  }
  const googleApiBase = text("GOOGLE_API_BASE") || undefined;
  const googleTokenUrl = text("GOOGLE_TOKEN_URL") || undefined;
  if (production && (googleApiBase || googleTokenUrl)) problems.push("GOOGLE_API_BASE and GOOGLE_TOKEN_URL are for tests only: remove them in production");

  // ----- company proxy -----
  // The variables curl, npm and git use. Like curl, an address without a scheme ("proxy.example.com:8080") counts as http://.
  const proxyAddress = (names: string[]): string | undefined => {
    for (const name of names) {
      const raw = text(name);
      if (!raw) continue;
      const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
      try {
        const parsed = new URL(address);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
        return address;
      } catch {
        // The value stays out of the message: a proxy address may carry a password.
        problems.push(`${name} must be the address of an http or https proxy, for example http://proxy.example.com:8080 (the value is not shown here: it may contain a password)`);
        return undefined;
      }
    }
    return undefined;
  };
  const httpsProxy = proxyAddress(["HTTPS_PROXY", "https_proxy"]);
  const httpProxy = proxyAddress(["HTTP_PROXY", "http_proxy"]);
  const noProxy = text("NO_PROXY") || text("no_proxy") || undefined;

  // ----- AI model -----
  const llmBase = text("LLM_BASE_URL") || text("OPENAI_BASE_URL") || "https://api.openai.com/v1";
  try {
    const parsed = new URL(llmBase);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
  } catch {
    problems.push(`LLM_BASE_URL must be an http(s) URL (got "${llmBase}")`);
  }
  const llmKey = text("LLM_API_KEY") || text("OPENAI_API_KEY") || undefined;
  const llmModel = text("LLM_MODEL") || text("OPENAI_MODEL") || undefined;
  let llmLocal = false;
  try {
    llmLocal = isLoopbackHost(new URL(llmBase).host);
  } catch {
    // reported above
  }
  if (llmKey && !llmModel) problems.push("LLM_API_KEY is set but LLM_MODEL is not: name the model to use (for example LLM_MODEL=<model id from your provider>)");
  const llmEffort = text("LLM_REASONING_EFFORT").toLowerCase();
  if (llmEffort && !["minimal", "low", "medium", "high", "xhigh", "none"].includes(llmEffort)) {
    problems.push(`LLM_REASONING_EFFORT must be one of: minimal, low, medium, high, xhigh, none (got "${llmEffort}"); leave it empty to use the model's own setting`);
  }
  const llmEnabled = Boolean(llmModel) && (Boolean(llmKey) || llmLocal);

  // ----- mail -----
  const smtpUser = text("SMTP_USER") || undefined;
  const smtpPass = text("SMTP_PASS").replace(/\s+/g, "") || undefined; // Gmail shows app passwords in groups of four
  if (Boolean(smtpUser) !== Boolean(smtpPass)) problems.push("SMTP_USER and SMTP_PASS must be set together (use a Gmail app password, not your normal password)");
  if (smtpUser && !isEmail(smtpUser)) problems.push(`SMTP_USER must be an e-mail address (got "${smtpUser}")`);
  const smtpPort = int("SMTP_PORT", 465, 1, 65535);
  const secureRaw = text("SMTP_SECURE").toLowerCase();
  const secure = secureRaw ? ["1", "true", "yes", "on"].includes(secureRaw) : smtpPort === 465;

  const fromRaw = text("MAIL_FROM");
  let fromName: string | undefined;
  let fromEmail = smtpUser ?? "bookings@ai-booking-chatbot.local";
  if (fromRaw) {
    const named = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(fromRaw);
    const address = named ? named[2]!.trim() : fromRaw;
    if (!isEmail(address)) problems.push(`MAIL_FROM must be an address like  Morning Light <you@gmail.com>  (got "${fromRaw}")`);
    else {
      fromEmail = address;
      if (named && named[1]!.trim()) fromName = named[1]!.trim();
    }
  }

  const copyTo = list("CALENDAR_COPY_TO");
  for (const address of copyTo) if (!isEmail(address)) problems.push(`CALENDAR_COPY_TO contains an invalid address: "${address}"`);

  const ownerEmails = list("OWNER_CALENDAR_EMAIL").filter((address, i, all) => all.findIndex((other) => other.toLowerCase() === address.toLowerCase()) === i);
  for (const address of ownerEmails) if (!isEmail(address)) problems.push(`OWNER_CALENDAR_EMAIL contains an invalid address: "${address}"`);
  // The Apps Script bridge invites three people to one event at most (MAX_ATTENDEES in google-apps-script/Code.gs): the customer and two of these.
  if (ownerEmails.length > 2) problems.push("OWNER_CALENDAR_EMAIL may list two addresses at most");

  const countryCode = text("DEFAULT_PHONE_COUNTRY_CODE").replace(/^\+/, "");
  if (countryCode && !/^\d{1,3}$/.test(countryCode)) problems.push("DEFAULT_PHONE_COUNTRY_CODE must be 1-3 digits, for example 886 or 65");

  const logFormat = oneOf("LOG_FORMAT", ["pretty", "json"] as const, production ? "json" : "pretty");
  // Everything that can be wrong is read before the check below, so every problem is reported.
  // Behind a hosting service's proxy every customer would otherwise look like the same address (the proxy's), which would turn the
  // per-customer limits into limits for everybody. One proxy in front is the usual case, and the entry it appends cannot be forged.
  const trustProxyHops = int("TRUST_PROXY_HOPS", hosted ? 1 : 0, 0, 5);
  const googleTimeoutMs = int("GOOGLE_TIMEOUT_MS", 10000, 1000, 120000);
  const scriptTimeoutMs = int("APPS_SCRIPT_TIMEOUT_MS", 25000, 1000, 120000);
  const cacheMs = int("CALENDAR_CACHE_SECONDS", 10, 0, 300) * 1000;
  const llmTimeoutMs = int("LLM_TIMEOUT_MS", 20000, 1000, 300000);
  const llmTurnTimeoutMs = int("LLM_TURN_TIMEOUT_MS", 25000, 1000, 300000);
  const llmMaxTurnsPerDay = int("LLM_MAX_TURNS_PER_DAY", 400, 1, 100000);
  const smtpTimeoutMs = int("SMTP_TIMEOUT_MS", 15000, 1000, 120000);
  const reminderMinutes = int("REMINDER_MINUTES", 60, 0, 1440);
  const rateLimit = {
    chatPerMinute: int("RATE_LIMIT_CHAT_PER_MINUTE", 30, 1, 10000),
    confirmPerMinute: int("RATE_LIMIT_CONFIRM_PER_MINUTE", 10, 1, 10000),
    sessionsPerHour: int("RATE_LIMIT_SESSIONS_PER_HOUR", 30, 1, 10000),
    bookingsPerDay: int("RATE_LIMIT_BOOKINGS_PER_DAY", 10, 1, 10000),
    bookingsPerEmailPerDay: int("RATE_LIMIT_BOOKINGS_PER_EMAIL_PER_DAY", 3, 1, 1000),
  };
  const logLevel = oneOf("LOG_LEVEL", ["debug", "info", "warn", "error"] as const, "info");

  if (problems.length) throw new ConfigError(problems);

  return {
    env: nodeEnv,
    port,
    bind,
    publicOrigin,
    ...(hosted ? { hosted: hosted.name } : {}),
    allowedHosts,
    accessCode,
    signingSecret,
    dbPath: text("DB_PATH", join("data", "bookings.db")),
    trustProxyHops,
    shopsFile: text("SHOPS_FILE") || undefined,
    shopsJson: text("SHOPS_JSON") || undefined,
    ...(httpProxy || httpsProxy ? { proxy: { httpProxy, httpsProxy, noProxy } } : {}),
    calendar: {
      mode: calendarMode,
      google: { serviceAccountJson, oauth, apiBase: googleApiBase, tokenUrl: googleTokenUrl, timeoutMs: googleTimeoutMs },
      ...(scriptUrl && scriptSecret ? { script: { url: scriptUrl, secret: scriptSecret, timeoutMs: scriptTimeoutMs } } : {}),
      cacheMs,
    },
    llm: {
      enabled: llmEnabled,
      baseUrl: llmBase.replace(/\/+$/, ""),
      apiKey: llmKey,
      model: llmModel,
      timeoutMs: llmTimeoutMs,
      turnTimeoutMs: llmTurnTimeoutMs,
      ...(llmEffort ? { reasoningEffort: llmEffort } : {}),
      maxTurnsPerDay: llmMaxTurnsPerDay,
    },
    mail: {
      transport: smtpUser && smtpPass ? "smtp" : calendarMode === "script" ? "script" : "file",
      host: text("SMTP_HOST", "smtp.gmail.com"),
      port: smtpPort,
      secure,
      user: smtpUser,
      pass: smtpPass,
      fromName,
      fromEmail,
      outboxDir: text("OUTBOX_DIR", join("data", "outbox")),
      copyTo,
      timeoutMs: smtpTimeoutMs,
    },
    invites: { reminderMinutes, uidDomain: text("UID_DOMAIN", "ai-booking-chatbot.local"), ownerEmails },
    defaultPhoneCountryCode: countryCode || undefined,
    rateLimit,
    log: { level: logLevel, format: logFormat },
  };
}
