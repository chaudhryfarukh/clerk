import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { backoffMs, MAX_ATTEMPTS, sign, Webhooks } from "../src/webhooks.js";
import { NOW, sample, testClerk } from "./helpers.js";

const SECRET = "whsec-test-0123456789";

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

interface Reply {
  status: number;
  headers?: Record<string, string>;
}

const servers: Server[] = [];

/** A receiver that answers with the given statuses in turn, then 200. */
async function receiver(replies: Reply[] = []) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      const reply = replies[received.length - 1] ?? { status: 200 };
      res.writeHead(reply.status, reply.headers);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/hooks/clerk`,
    received,
    close: () => stop(server),
  };
}

function stop(server: Server): Promise<unknown> {
  // Closing twice reports an error; either way the server is down.
  return new Promise((resolve) => {
    server.close(resolve);
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(stop));
});

function clock() {
  let now = NOW.getTime();
  return {
    now: () => new Date(now),
    advance: (ms: number) => (now += ms),
  };
}

async function pausedClerk(url: string, now: () => Date = () => NOW) {
  const clerk = testClerk({
    env: { CLERK_WEBHOOK_URL: url, CLERK_WEBHOOK_SECRET: SECRET },
    now,
  });
  const { run } = clerk.submit({
    document: sample("invoice-02.txt"),
    sourceName: "invoice-02.txt",
    idempotencyKey: null,
  });
  await clerk.agent.run(run.id);
  if (!clerk.webhooks) throw new Error("webhooks are not configured");
  return { clerk, webhooks: clerk.webhooks, runId: run.id };
}

describe("webhooks", () => {
  it("announces a pause with a signature the receiver can check", async () => {
    const { url, received } = await receiver();
    const { webhooks, runId } = await pausedClerk(url);

    expect(await webhooks.deliverDue()).toBe(1);
    const [delivery] = received;
    if (!delivery) throw new Error("nothing delivered");

    const signature = String(delivery.headers["x-clerk-signature"]);
    const t = Number(/^t=(\d+),/.exec(signature)?.[1]);
    expect(signature).toBe(sign(SECRET, t, delivery.body));
    expect(signature).not.toBe(sign("some-other-secret-value", t, delivery.body));

    const event = JSON.parse(delivery.body) as {
      id: string;
      type: string;
      data: {
        run_id: string;
        approver_role: string;
        held: { tool: string; rules: { rule: string }[] }[];
      };
    };
    expect(delivery.headers["x-clerk-delivery"]).toBe(event.id);
    expect(delivery.headers["x-clerk-event"]).toBe("run.awaiting_approval");
    expect(event.data).toMatchObject({
      run_id: runId,
      approver_role: "reviewer",
      held: [
        {
          tool: "schedule_payment",
          rules: [{ rule: "payment.bank_details_recently_changed" }],
        },
      ],
    });
    expect(webhooks.deliveries(runId)).toMatchObject([{ status: "delivered", attempts: 1 }]);
  });

  it("announces the decision, with personal data redacted from the note", async () => {
    const { url, received } = await receiver();
    const { clerk, webhooks, runId } = await pausedClerk(url);
    clerk.claim(runId);
    await clerk.agent.resume(runId, {
      approved: false,
      reviewer: "omar.khalil",
      note: "Vendor says the change is fake; they wrote from accounts@creekline-fm.example",
    });

    expect(await webhooks.deliverDue()).toBe(2);
    const decided = JSON.parse(received[1]?.body ?? "{}") as { type: string; data: unknown };
    expect(decided).toMatchObject({
      type: "run.decided",
      data: {
        run_id: runId,
        decision: "rejected",
        reviewer: "omar.khalil",
        note: "Vendor says the change is fake; they wrote from [email]",
        calls: ["schedule_payment"],
      },
    });
  });

  it("retries 5xx and 429 with backoff, honouring Retry-After", async () => {
    const { url, received } = await receiver([
      { status: 503 },
      { status: 429, headers: { "retry-after": "300" } },
    ]);
    const time = clock();
    const { webhooks, runId } = await pausedClerk(url, time.now);

    expect(await webhooks.deliverDue()).toBe(0);
    expect(webhooks.deliveries(runId)[0]).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError: "HTTP 503",
    });
    // Not due yet: the first retry waits about 30 seconds.
    expect(await webhooks.deliverDue()).toBe(0);
    expect(received).toHaveLength(1);

    time.advance(40_000);
    expect(await webhooks.deliverDue()).toBe(0);
    expect(received).toHaveLength(2);
    // The backoff alone would allow another try after about a minute; the receiver asked for five.
    time.advance(120_000);
    expect(await webhooks.deliverDue()).toBe(0);
    expect(received).toHaveLength(2);

    time.advance(200_000);
    expect(await webhooks.deliverDue()).toBe(1);
    expect(webhooks.deliveries(runId)[0]).toMatchObject({ status: "delivered", attempts: 3 });
  });

  it("gives up at once on a client error and after the last attempt on server errors", async () => {
    const gone = await receiver([{ status: 410 }]);
    const first = await pausedClerk(gone.url);
    await first.webhooks.deliverDue();
    expect(first.webhooks.deliveries()[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 410",
    });

    const down = await receiver(Array.from({ length: 20 }, () => ({ status: 500 })));
    const time = clock();
    const second = await pausedClerk(down.url, time.now);
    for (let i = 0; i < 20; i++) {
      await second.webhooks.deliverDue();
      time.advance(2 * 60 * 60_000);
    }
    expect(down.received).toHaveLength(MAX_ATTEMPTS);
    expect(second.webhooks.deliveries()[0]).toMatchObject({
      status: "failed",
      attempts: MAX_ATTEMPTS,
    });
  });

  it("does not send one event twice when two processes share the outbox", async () => {
    const { url, received } = await receiver();
    const { clerk, webhooks } = await pausedClerk(url);
    const other = new Webhooks(clerk.db, { url, secret: SECRET }, clerk.log, () => NOW);

    const counts = await Promise.all([webhooks.deliverDue(), other.deliverDue()]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(received).toHaveLength(1);
  });

  it("keeps events in the outbox when the receiver is unreachable", async () => {
    const { url, close } = await receiver();
    await close();

    const { webhooks } = await pausedClerk(url);
    expect(await webhooks.deliverDue()).toBe(0);
    expect(webhooks.deliveries()[0]).toMatchObject({ status: "pending", attempts: 1 });
  });
});

describe("webhook settings", () => {
  it("backs off exponentially with jitter, up to an hour", () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4].map((n) => backoffMs(n, mid))).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffMs(20, mid)).toBe(3_600_000);
    expect(backoffMs(1, () => 0)).toBe(24_000);
    expect(backoffMs(1, () => 0.999999)).toBeLessThanOrEqual(36_000);
  });

  it("needs a secret with a URL", () => {
    expect(() => loadConfig({ CLERK_WEBHOOK_URL: "https://hooks.example.com/clerk" })).toThrow(
      /CLERK_WEBHOOK_SECRET: required/,
    );
    expect(() =>
      loadConfig({ CLERK_WEBHOOK_URL: "ftp://hooks.example.com", CLERK_WEBHOOK_SECRET: SECRET }),
    ).toThrow(/CLERK_WEBHOOK_URL/);
    expect(loadConfig({}).webhook).toBeNull();
  });
});
