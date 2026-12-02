// Request-level protections: rate limiting, client address, shared-secret check.
import type { IncomingMessage } from "node:http";
import { safeEqual } from "../core/util";

// Sliding window per key: at most `limit` hits in the last `windowMs`.
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  /** 0 when the request may go ahead, otherwise the seconds to wait. Does not record anything. */
  peek(key: string, now: number = Date.now()): number {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    return recent.length >= this.limit ? Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000)) : 0;
  }

  /** Records one use of `key`. */
  hit(key: string, now: number = Date.now()): void {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) for (const [k, list] of this.hits) if (!list.some((t) => t > cutoff)) this.hits.delete(k);
  }

  /** 0 when the request may go ahead (and it is recorded), otherwise the seconds to wait. */
  check(key: string, now: number = Date.now()): number {
    const wait = this.peek(key, now);
    if (wait === 0) this.hit(key, now);
    return wait;
  }
}

// The caller's address. Behind `hops` trusted reverse proxies it is the entry that many places from the right of X-Forwarded-For.
export function clientIp(req: IncomingMessage, hops: number): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (hops <= 0) return peer;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return forwarded.length >= hops ? forwarded[forwarded.length - hops]! : peer;
}

export function bearerMatches(header: string | undefined, expected: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match ? safeEqual(match[1]!.trim(), expected) : false;
}
