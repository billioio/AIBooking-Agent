// Structured logger. Personal data never reaches the log: known sensitive keys are redacted and long strings are cut.
import type { LogLevel } from "./config";

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
  child(fields: Fields): Logger;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE = new Set(["guest", "guest_name", "guest_phone", "guest_email", "name", "phone", "email", "to", "recipients", "cookie", "idempotency_key", "message", "text"]);
const SENSITIVE_SUFFIX = /(token|secret|password|pass|authorization|apikey|api_key|code)$/i;
const MAX_STRING = 300;

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (depth >= 4) return "[depth]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Fields)) {
    // "confirmation_code" and "code" identify a booking and are safe to log; access/api codes are not (matched below).
    const sensitive = SENSITIVE.has(key.toLowerCase()) || (SENSITIVE_SUFFIX.test(key) && !/^(confirmation_)?code$/i.test(key));
    out[key] = sensitive ? "[redacted]" : redact(v, depth + 1);
  }
  return out;
}

export interface LoggerOptions {
  level: LogLevel;
  format: "pretty" | "json";
  sink?: (line: string) => void;
  base?: Fields;
}

export function createLogger(options: LoggerOptions): Logger {
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const make = (base: Fields): Logger => {
    const write = (level: LogLevel, message: string, fields?: Fields): void => {
      if (ORDER[level] < ORDER[options.level]) return;
      const merged = redact({ ...base, ...fields }) as Fields;
      if (options.format === "json") {
        sink(JSON.stringify({ ts: new Date().toISOString(), level, msg: message, ...merged }));
        return;
      }
      const time = new Date().toISOString().slice(11, 23);
      const rest = Object.entries(merged)
        .map(([k, v]) => `${k}=${typeof v === "string" && /[\s"]/.test(v) ? JSON.stringify(v) : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" ");
      sink(`${time} ${level.toUpperCase().padEnd(5)} ${message}${rest ? ` ${rest}` : ""}`);
    };
    return {
      debug: (m, f) => write("debug", m, f),
      info: (m, f) => write("info", m, f),
      warn: (m, f) => write("warn", m, f),
      error: (m, f) => write("error", m, f),
      child: (fields) => make({ ...base, ...fields }),
    };
  };
  return make(options.base ?? {});
}

export const silentLogger: Logger = createLogger({ level: "error", format: "json", sink: () => undefined });
