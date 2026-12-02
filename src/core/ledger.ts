// The ledger (node:sqlite) keeps two things, neither of them personal data (contact details only ever go to the shop's calendar and
// the customer's own inbox):
//  - bookings: the time slots we have taken, so two customers can never get the same slot even while the calendar is lagging;
//  - invites: which calendar e-mails were sent for which booking, so a double click or a retry can never send one twice.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Interval } from "./types";

export type InviteKind = "customer" | "shop";
export type InviteState = "sending" | "sent" | "failed" | "skipped";

export interface InviteRow {
  code: string;
  kind: InviteKind;
  state: InviteState;
  attempts: number;
  recipients: string | null;
  error: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
}

export type Claim = { outcome: "claimed"; attempts: number } | { outcome: "busy" } | { outcome: "done"; row: InviteRow };

export type BookingState = "pending" | "confirmed" | "failed";

export interface BookingRow {
  code: string;
  proposal_id: string;
  shop_id: string;
  service_id: string;
  start_ms: number;
  end_ms: number;
  state: BookingState;
  event_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewBooking {
  code: string;
  /** The confirmation card's id: asking again with the same id never takes a second slot. */
  proposalId: string;
  shopId: string;
  serviceId: string;
  startMs: number;
  endMs: number;
}

export type Reservation = { outcome: "reserved"; row: BookingRow } | { outcome: "existing"; row: BookingRow } | { outcome: "conflict" };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  code        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('customer', 'shop')),
  state       TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'failed', 'skipped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  recipients  TEXT,
  error       TEXT,
  lease_until TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (code, kind)
);
CREATE TABLE IF NOT EXISTS bookings (
  code        TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  shop_id     TEXT NOT NULL,
  service_id  TEXT NOT NULL,
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'failed')),
  event_id    TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bookings_by_shop_time ON bookings (shop_id, start_ms);
`;

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---------- booked time slots ----------

  /**
   * Takes the slot, atomically. `pending` rows (the calendar write is still in flight, or its outcome is unknown) hold the slot for
   * `holdMs`; confirmed rows hold it for good. The same proposal asking twice gets its own row back instead of a second slot.
   */
  reserve(booking: NewBooking, options: { nowMs: number; holdMs: number; bufferMs: number }): Reservation {
    const at = new Date(options.nowMs).toISOString();
    const cutoff = new Date(options.nowMs - options.holdMs).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.bookingByProposal(booking.proposalId);
      if (existing && existing.state !== "failed") {
        this.db.exec("COMMIT");
        return { outcome: "existing", row: existing };
      }
      const clash = this.db
        .prepare(
          `SELECT 1 FROM bookings
           WHERE shop_id = ? AND code != ? AND (state = 'confirmed' OR (state = 'pending' AND updated_at > ?))
             AND start_ms < ? AND end_ms > ? LIMIT 1`,
        )
        .get(booking.shopId, existing?.code ?? "", cutoff, booking.endMs + options.bufferMs, booking.startMs - options.bufferMs);
      if (clash) {
        this.db.exec("COMMIT");
        return { outcome: "conflict" };
      }
      if (existing) {
        this.db.prepare("UPDATE bookings SET state = 'pending', start_ms = ?, end_ms = ?, updated_at = ? WHERE code = ?").run(booking.startMs, booking.endMs, at, existing.code);
      } else {
        this.db
          .prepare("INSERT INTO bookings (code, proposal_id, shop_id, service_id, start_ms, end_ms, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
          .run(booking.code, booking.proposalId, booking.shopId, booking.serviceId, booking.startMs, booking.endMs, at, at);
      }
      const row = this.bookingByProposal(booking.proposalId)!;
      this.db.exec("COMMIT");
      return { outcome: "reserved", row };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bookingByProposal(proposalId: string): BookingRow | undefined {
    return this.db.prepare("SELECT * FROM bookings WHERE proposal_id = ?").get(proposalId) as BookingRow | undefined;
  }

  bookingByCode(code: string): BookingRow | undefined {
    return this.db.prepare("SELECT * FROM bookings WHERE code = ?").get(code) as BookingRow | undefined;
  }

  markConfirmed(code: string, eventId: string, nowMs: number): void {
    this.db.prepare("UPDATE bookings SET state = 'confirmed', event_id = ?, updated_at = ? WHERE code = ?").run(eventId, new Date(nowMs).toISOString(), code);
  }

  markFailed(code: string, nowMs: number): void {
    this.db.prepare("UPDATE bookings SET state = 'failed', updated_at = ? WHERE code = ?").run(new Date(nowMs).toISOString(), code);
  }

  /** The slots this shop has taken that overlap [fromMs, toMs). */
  busyFor(shopId: string, fromMs: number, toMs: number, nowMs: number, holdMs: number): Interval[] {
    const cutoff = new Date(nowMs - holdMs).toISOString();
    const rows = this.db
      .prepare("SELECT start_ms, end_ms FROM bookings WHERE shop_id = ? AND start_ms < ? AND end_ms > ? AND (state = 'confirmed' OR (state = 'pending' AND updated_at > ?))")
      .all(shopId, toMs, fromMs, cutoff) as Array<{ start_ms: number; end_ms: number }>;
    return rows.map((row) => ({ start: row.start_ms, end: row.end_ms }));
  }

  // ---------- invite e-mails ----------

  get(code: string, kind: InviteKind): InviteRow | undefined {
    return this.db.prepare("SELECT * FROM invites WHERE code = ? AND kind = ?").get(code, kind) as InviteRow | undefined;
  }

  // Atomically takes the right to send one invite. A failed attempt (or one whose lease ran out) may be taken again; an
  // invite that is sent, skipped or being sent right now may not.
  claim(code: string, kind: InviteKind, now: Date = new Date(), leaseMs = 120_000): Claim {
    const at = now.toISOString();
    const lease = new Date(now.getTime() + leaseMs).toISOString();
    const taken = this.db
      .prepare(
        `INSERT INTO invites (code, kind, state, attempts, lease_until, created_at, updated_at)
         VALUES (?, ?, 'sending', 1, ?, ?, ?)
         ON CONFLICT (code, kind) DO UPDATE SET
           state = 'sending', attempts = invites.attempts + 1, lease_until = excluded.lease_until, error = NULL, updated_at = excluded.updated_at
           WHERE invites.state = 'failed' OR (invites.state = 'sending' AND invites.lease_until < excluded.updated_at)
         RETURNING attempts`,
      )
      .get(code, kind, lease, at, at) as { attempts: number } | undefined;
    if (taken) return { outcome: "claimed", attempts: taken.attempts };
    const existing = this.get(code, kind);
    if (!existing || existing.state === "sending") return { outcome: "busy" };
    return { outcome: "done", row: existing };
  }

  finish(code: string, kind: InviteKind, result: { state: "sent" | "failed" | "skipped"; recipients?: string[]; error?: string }, now: Date = new Date()): void {
    this.db
      .prepare("UPDATE invites SET state = ?, recipients = ?, error = ?, lease_until = NULL, updated_at = ? WHERE code = ? AND kind = ?")
      .run(result.state, result.recipients?.join(", ") ?? null, result.error?.slice(0, 300) ?? null, now.toISOString(), code, kind);
  }

  // Records that nothing will be sent for this booking (no address given). Never overwrites.
  skip(code: string, kind: InviteKind, reason: string, now: Date = new Date()): void {
    const at = now.toISOString();
    this.db.prepare("INSERT OR IGNORE INTO invites (code, kind, state, attempts, error, created_at, updated_at) VALUES (?, ?, 'skipped', 0, ?, ?, ?)").run(code, kind, reason, at, at);
  }

  // The key behind signed calendar links: SIGNING_SECRET when configured, otherwise a random one that survives restarts.
  secret(configured?: string): string {
    if (configured) return configured;
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('signing_secret', ?)").run(randomBytes(32).toString("hex"));
    return (this.db.prepare("SELECT value FROM meta WHERE key = 'signing_secret'").get() as { value: string }).value;
  }
}
