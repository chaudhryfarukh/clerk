import { describe, expect, it } from "vitest";
import { expiry } from "../src/agent/tools.js";
import { buildServer } from "../src/api/server.js";
import { loadConfig } from "../src/config.js";
import { NOW, sample, testClerk } from "./helpers.js";

const HOUR = 3_600_000;

function clock() {
  let now = NOW.getTime();
  return {
    now: () => new Date(now),
    advance: (ms: number) => (now += ms),
  };
}

/** A clerk with a one-hour approval window and webhooks queued but never sent. */
function expiringClerk(env: Record<string, string> = {}) {
  const time = clock();
  const clerk = testClerk({
    now: time.now,
    env: {
      CLERK_APPROVAL_TTL_HOURS: "1",
      CLERK_WEBHOOK_URL: "http://127.0.0.1:9/never",
      CLERK_WEBHOOK_SECRET: "whsec-test-0123456789",
      ...env,
    },
  });
  return { clerk, time };
}

async function paused(clerk: ReturnType<typeof testClerk>): Promise<string> {
  const { run } = clerk.submit({
    document: sample("invoice-02.txt"),
    sourceName: "invoice-02.txt",
    idempotencyKey: null,
  });
  expect((await clerk.agent.run(run.id)).status).toBe("awaiting_approval");
  return run.id;
}

/** Payments scheduled after the seed data was loaded. */
function newPayments(clerk: ReturnType<typeof testClerk>) {
  return clerk.business.listPayments().filter((p) => !p.id.startsWith("pay_seed_"));
}

function events(clerk: ReturnType<typeof testClerk>, runId: string) {
  return (clerk.webhooks?.deliveries(runId) ?? []).map(
    (d) => JSON.parse(d.payload) as { type: string; data: Record<string, unknown> },
  );
}

describe("approval expiry", () => {
  it("reads the window from CLERK_APPROVAL_TTL_HOURS", () => {
    expect(loadConfig({}).approvalTtlMs).toBe(72 * HOUR);
    expect(loadConfig({ CLERK_APPROVAL_TTL_HOURS: "0.5" }).approvalTtlMs).toBe(HOUR / 2);
    expect(loadConfig({ CLERK_APPROVAL_TTL_HOURS: "0" }).approvalTtlMs).toBeNull();
    expect(() => loadConfig({ CLERK_APPROVAL_TTL_HOURS: "-1" })).toThrow(/APPROVAL_TTL/);
  });

  it("says how long the window was in the note", () => {
    expect(expiry(72 * HOUR).note).toBe("No decision within 72 hours; rejected automatically.");
    expect(expiry(1.5 * HOUR).note).toMatch(/within 1.5 hours;/);
    expect(expiry(HOUR / 2).note).toMatch(/within 30 minutes;/);
    expect(expiry(1000).note).toMatch(/within 1 minute;/);
  });

  it("tells the webhook receiver when a waiting run will expire", async () => {
    const { clerk } = expiringClerk();
    const runId = await paused(clerk);
    const [awaiting] = events(clerk, runId);
    expect(awaiting?.type).toBe("run.awaiting_approval");
    expect(awaiting?.data.expires_at).toBe(new Date(NOW.getTime() + HOUR).toISOString());
    expect(clerk.runs.mustGet(runId).pausedAt).toBe(NOW.toISOString());
  });

  it("leaves runs alone inside the window and rejects them once it has passed", async () => {
    const { clerk, time } = expiringClerk();
    const runId = await paused(clerk);

    time.advance(HOUR - 1);
    expect(clerk.claimExpired()).toEqual([]);

    time.advance(1);
    expect(clerk.claimExpired()).toEqual([runId]);
    const result = await clerk.agent.resume(runId, expiry(HOUR));

    // The payment was not made; the invoice went to people instead.
    expect(result.status).toBe("completed");
    expect(newPayments(clerk)).toHaveLength(0);
    const steps = clerk.runs.steps(runId);
    const decision = steps.find((s) => s.kind === "approval");
    expect(decision).toMatchObject({
      name: "expired",
      status: "rejected",
      input: {
        reviewer: "system:expiry",
        note: "No decision within 1 hour; rejected automatically.",
      },
    });
    expect(steps.filter((s) => s.name === "route_to_team")).toHaveLength(1);
    expect(clerk.runs.mustGet(runId).summary).toMatch(/no reviewer decided in time/);

    const decided = events(clerk, runId).find((e) => e.type === "run.decided");
    expect(decided?.data).toMatchObject({ decision: "expired", reviewer: "system:expiry" });
  });

  it("does not expire a run a reviewer has already claimed", async () => {
    const { clerk, time } = expiringClerk();
    const runId = await paused(clerk);
    const { reviewer } = clerk.reviewers.create("maha.alharbi", "reviewer");

    time.advance(2 * HOUR);
    clerk.claim(runId, { reviewer, approved: true });
    expect(clerk.claimExpired()).toEqual([]);

    const result = await clerk.agent.resume(runId, {
      approved: true,
      reviewer: reviewer.name,
      reviewerId: reviewer.id,
      note: null,
    });
    expect(result.status).toBe("completed");
    expect(newPayments(clerk)).toHaveLength(1);
  });

  it("never expires anything when the window is 0", async () => {
    const { clerk, time } = expiringClerk({ CLERK_APPROVAL_TTL_HOURS: "0" });
    const runId = await paused(clerk);
    time.advance(10_000 * HOUR);
    expect(clerk.claimExpired()).toEqual([]);
    expect(events(clerk, runId)[0]?.data.expires_at).toBeNull();
  });

  it("is swept by the API runner", async () => {
    const { clerk, time } = expiringClerk();
    const { runner } = buildServer(clerk);
    const runId = await paused(clerk);

    expect(runner.expireApprovals()).toEqual([]);
    time.advance(HOUR);
    expect(runner.expireApprovals()).toEqual([runId]);
    await runner.settled(runId);
    expect(clerk.runs.mustGet(runId).status).toBe("completed");
    expect(runner.expireApprovals()).toEqual([]);
  });
});
