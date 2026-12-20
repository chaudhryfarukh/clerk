import { createHmac } from "node:crypto";
import type { Logger } from "./log.js";
import { newId } from "./store/business.js";
import type { Db } from "./store/db.js";

export type WebhookEvent =
  | {
      type: "run.awaiting_approval";
      data: {
        run_id: string;
        /** When the run will be rejected if nobody decides; null if it never expires. */
        expires_at: string | null;
        source_name: string | null;
        document_type: string | null;
        requester: string | null;
        approver_role: "reviewer" | "admin";
        held: { tool: string; input: unknown; rules: { rule: string; reason: string }[] }[];
      };
    }
  | {
      type: "run.decided";
      data: {
        run_id: string;
        decision: "approved" | "rejected" | "expired";
        reviewer: string;
        note: string | null;
        calls: string[];
      };
    };

export interface Delivery {
  id: string;
  event: string;
  runId: string | null;
  payload: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
}

type Row = Record<string, unknown>;

function toDelivery(r: Row): Delivery {
  return {
    id: r.id as string,
    event: r.event as string,
    runId: r.run_id as string | null,
    payload: r.payload as string,
    status: r.status as Delivery["status"],
    attempts: r.attempts as number,
    nextAttemptAt: r.next_attempt_at as string,
    lastError: r.last_error as string | null,
    deliveredAt: r.delivered_at as string | null,
  };
}

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. The timestamp is signed with
 * the body so a receiver can refuse old deliveries replayed at it.
 */
export function sign(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret)
    .update(`${String(timestamp)}.${body}`)
    .digest("hex");
  return `t=${String(timestamp)},v1=${mac}`;
}

export const MAX_ATTEMPTS = 8;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
// A claimed delivery is pushed this far into the future while it is in flight, so another
// process sending from the same outbox skips it, and a crash mid-send only delays it.
const LEASE_MS = 60_000;

/** Exponential backoff with +/-20% jitter: 30 s, 1 min, 2 min, ... capped at an hour. */
export function backoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
  return Math.round(base * (0.8 + random() * 0.4));
}

function retryAfterMs(header: string | null): number {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_MS) : 0;
}

class PermanentFailure extends Error {}

/**
 * Outgoing webhooks through an outbox table. `enqueue` is synchronous so it can share a
 * transaction with the change it reports; `deliverDue` sends whatever is due. Delivery is
 * at least once: receivers should de-duplicate on the event id.
 */
export class Webhooks {
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<number> | undefined;

  constructor(
    private readonly db: Db,
    private readonly target: { url: string; secret: string },
    private readonly log: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  enqueue(event: WebhookEvent): string {
    const id = newId("evt");
    const created = this.now().toISOString();
    const payload = JSON.stringify({ id, type: event.type, created_at: created, data: event.data });
    this.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, event, run_id, payload, status, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, event.type, event.data.run_id, payload, created, created);
    return id;
  }

  deliveries(runId?: string): Delivery[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM webhook_deliveries WHERE @runId IS NULL OR run_id = @runId ORDER BY created_at, id",
      )
      .all({ runId: runId ?? null }) as Row[];
    return rows.map(toDelivery);
  }

  /** Sends every delivery that is due, one at a time, and returns how many succeeded. */
  async deliverDue(): Promise<number> {
    // Overlapping calls (the timer and a CLI flush) share one pass.
    this.inflight ??= this.sendDue().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** Delivers on an interval until stop() is called. */
  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      void this.deliverDue();
    }, intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.inflight;
  }

  private async sendDue(): Promise<number> {
    const due = this.db
      .prepare(
        `SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at LIMIT 50`,
      )
      .all(this.now().toISOString()) as Row[];
    let delivered = 0;
    for (const delivery of due.map(toDelivery)) {
      if (!this.claim(delivery)) continue;
      if (await this.send(delivery)) delivered++;
    }
    return delivered;
  }

  private claim(delivery: Delivery): boolean {
    const now = this.now();
    const result = this.db
      .prepare(
        `UPDATE webhook_deliveries SET next_attempt_at = ?
         WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?`,
      )
      .run(new Date(now.getTime() + LEASE_MS).toISOString(), delivery.id, now.toISOString());
    return result.changes === 1;
  }

  private async send(delivery: Delivery): Promise<boolean> {
    const attempts = delivery.attempts + 1;
    const timestamp = Math.floor(this.now().getTime() / 1000);
    let wait = 0;
    try {
      const res = await fetch(this.target.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "clerk-webhooks",
          "x-clerk-event": delivery.event,
          "x-clerk-delivery": delivery.id,
          "x-clerk-signature": sign(this.target.secret, timestamp, delivery.payload),
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
      await res.body?.cancel();
      if (res.ok) {
        this.db
          .prepare(
            `UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_error = NULL,
               delivered_at = ? WHERE id = ?`,
          )
          .run(attempts, this.now().toISOString(), delivery.id);
        this.log.info({ delivery: delivery.id, event: delivery.event }, "webhook delivered");
        return true;
      }
      // The receiver understood and said no; sending the same bytes again will not help.
      if (res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw new PermanentFailure(`HTTP ${String(res.status)}`);
      }
      wait = retryAfterMs(res.headers.get("retry-after"));
      throw new Error(`HTTP ${String(res.status)}`);
    } catch (err) {
      const message = (err as Error).message;
      const give = err instanceof PermanentFailure || attempts >= MAX_ATTEMPTS;
      const next = new Date(this.now().getTime() + Math.max(backoffMs(attempts), wait));
      this.db
        .prepare(
          `UPDATE webhook_deliveries SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?
           WHERE id = ?`,
        )
        .run(give ? "failed" : "pending", attempts, message, next.toISOString(), delivery.id);
      this.log.warn(
        { delivery: delivery.id, event: delivery.event, attempts, error: message },
        give ? "webhook failed for good" : "webhook failed; will retry",
      );
      return false;
    }
  }
}
