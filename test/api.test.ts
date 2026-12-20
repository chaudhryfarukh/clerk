import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer, type Server } from "../src/api/server.js";
import type { Message, ModelClient } from "../src/model/client.js";
import { ScriptedModel } from "../src/model/scripted.js";
import type { Run } from "../src/store/runs.js";
import { sample, testClerk } from "./helpers.js";

let server: Server | undefined;

function start(options: Parameters<typeof testClerk>[0] = {}) {
  const clerk = testClerk(options);
  server = buildServer(clerk);
  return { clerk, ...server };
}

afterEach(async () => {
  await server?.app.close();
  server = undefined;
});

function multipart(filename: string, content: Buffer) {
  const boundary = "----clerktest";
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    payload: body,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

describe("POST /runs", () => {
  it("accepts JSON text, runs it in the background and exposes the trace", async () => {
    const { app, runner } = start();
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: sample("ticket-02-refund.txt"), source_name: "ticket-02-refund.txt" },
    });
    expect(res.statusCode).toBe(202);
    const { run } = res.json<{ run: Run }>();
    expect(res.headers.location).toBe(`/runs/${run.id}`);

    await runner.settled(run.id);
    const detail = await app.inject({ method: "GET", url: `/runs/${run.id}` });
    const body = detail.json<{ run: Run; steps: { kind: string; name: string }[] }>();
    expect(body.run).toMatchObject({ status: "completed", documentType: "support_ticket" });
    expect(body.steps.filter((s) => s.kind === "tool").map((s) => s.name)).toContain("draft_reply");
  });

  it("accepts a multipart file upload", async () => {
    const { app, runner } = start();
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      ...multipart("invoice-01.txt", Buffer.from(sample("invoice-01.txt"))),
    });
    expect(res.statusCode).toBe(202);
    const { run } = res.json<{ run: Run }>();
    expect(run.sourceName).toBe("invoice-01.txt");
    await runner.settled(run.id);
  });

  it("rejects files that are not UTF-8 text", async () => {
    const { app } = start();
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      ...multipart("scan.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0xc3])),
    });
    expect(res.statusCode).toBe(415);
  });

  it("validates the JSON body", async () => {
    const { app } = start();
    const empty = await app.inject({ method: "POST", url: "/runs", payload: { text: "   " } });
    expect(empty.statusCode).toBe(400);
    expect(empty.json<{ error: string }>().error).toMatch(/text is empty/);
    const extra = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: "x", model: "y" },
    });
    expect(extra.statusCode).toBe(400);
  });

  it("is idempotent per Idempotency-Key and refuses to reuse a key for another document", async () => {
    const { app, runner } = start();
    const send = (text: string) =>
      app.inject({
        method: "POST",
        url: "/runs",
        headers: { "idempotency-key": "mail-4471" },
        payload: { text },
      });

    const first = await send(sample("invoice-01.txt"));
    const { run } = first.json<{ run: Run }>();
    await runner.settled(run.id);
    const again = await send(sample("invoice-01.txt"));
    expect(again.statusCode).toBe(200);
    expect(again.json<{ run: Run }>().run.id).toBe(run.id);

    const other = await send(sample("invoice-03.txt"));
    expect(other.statusCode).toBe(409);
  });
});

describe("GET /runs", () => {
  it("lists runs newest first and filters by status", async () => {
    const { app, runner } = start();
    for (const name of ["invoice-01.txt", "invoice-02.txt"]) {
      const res = await app.inject({
        method: "POST",
        url: "/runs",
        payload: { text: sample(name) },
      });
      await runner.settled(res.json<{ run: Run }>().run.id);
    }
    const all = (await app.inject({ method: "GET", url: "/runs" })).json<{ runs: Run[] }>();
    expect(all.runs).toHaveLength(2);
    const waiting = await app.inject({ method: "GET", url: "/runs?status=awaiting_approval" });
    expect(waiting.json<{ runs: Run[] }>().runs.map((r) => r.status)).toEqual([
      "awaiting_approval",
    ]);
    expect((await app.inject({ method: "GET", url: "/runs?limit=0" })).statusCode).toBe(400);
  });

  it("returns 404 for an unknown run", async () => {
    const { app } = start();
    expect((await app.inject({ method: "GET", url: "/runs/run_nope" })).statusCode).toBe(404);
  });
});

describe("approvals", () => {
  async function pausedRun() {
    const ctx = start();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: sample("invoice-02.txt") },
    });
    const { run } = res.json<{ run: Run }>();
    await ctx.runner.settled(run.id);
    return { ...ctx, runId: run.id };
  }

  it("resumes a paused run on approve", async () => {
    const { app, runner, runId, clerk } = await pausedRun();
    expect(clerk.runs.mustGet(runId).status).toBe("awaiting_approval");

    const res = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      payload: { reviewer: "maha.alharbi", note: "verified by phone" },
    });
    expect(res.statusCode).toBe(202);
    await runner.settled(runId);
    expect(clerk.runs.mustGet(runId).status).toBe("completed");
    expect(clerk.business.findPayment("V-1002", "CFS-INV-11872")?.approvedBy).toBe("maha.alharbi");
  });

  it("lets exactly one of two concurrent decisions through", async () => {
    const { app, runner, runId, clerk } = await pausedRun();
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: `/runs/${runId}/approve`, payload: { reviewer: "a" } }),
      app.inject({
        method: "POST",
        url: `/runs/${runId}/reject`,
        payload: { reviewer: "b", reason: "no" },
      }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    await runner.settled(runId);
    expect(clerk.runs.steps(runId).filter((s) => s.kind === "approval")).toHaveLength(1);
  });

  it("validates decisions and refuses runs that are not waiting", async () => {
    const { app, runner, runId } = await pausedRun();
    const noReason = await app.inject({
      method: "POST",
      url: `/runs/${runId}/reject`,
      payload: { reviewer: "b" },
    });
    expect(noReason.statusCode).toBe(400);

    await app.inject({
      method: "POST",
      url: `/runs/${runId}/reject`,
      payload: { reviewer: "b", reason: "fraud check" },
    });
    await runner.settled(runId);
    const late = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      payload: { reviewer: "a" },
    });
    expect(late.statusCode).toBe(409);
    expect(late.json<{ error: string }>().error).toMatch(/is completed, not awaiting_approval/);

    const missing = await app.inject({
      method: "POST",
      url: "/runs/run_nope/approve",
      payload: { reviewer: "a" },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe("POST /runs/:id/retry", () => {
  it("continues a run interrupted by a restart and refuses one that is not retryable", async () => {
    const scripted = new ScriptedModel("claude-sonnet-5-5");
    let calls = 0;
    // The first process stops while waiting for its second model response.
    const stalling: ModelClient = {
      model: scripted.model,
      standInFor: scripted.standInFor,
      createMessage: (req, signal) =>
        ++calls === 2 ? new Promise<Message>(() => undefined) : scripted.createMessage(req, signal),
    };
    const { app, runner, clerk } = start({ model: stalling });
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: sample("invoice-01.txt") },
    });
    const { run } = res.json<{ run: Run }>();
    await vi.waitFor(() => {
      expect(calls).toBe(2);
    });
    clerk.runs.failInterrupted();

    const retried = await app.inject({ method: "POST", url: `/runs/${run.id}/retry` });
    expect(retried.statusCode).toBe(202);
    expect(retried.json<{ run: Run }>().run.status).toBe("running");
    await runner.settled(run.id);
    expect(clerk.runs.mustGet(run.id)).toMatchObject({ status: "completed", retryable: false });

    const again = await app.inject({ method: "POST", url: `/runs/${run.id}/retry` });
    expect(again.statusCode).toBe(409);
    const missing = await app.inject({ method: "POST", url: "/runs/run_nope/retry" });
    expect(missing.statusCode).toBe(404);
  });
});

describe("auth, static files and shutdown", () => {
  it("requires the bearer token on writes when one is configured", async () => {
    const { app, runner } = start({ env: { CLERK_API_TOKEN: "s3cret-token-for-tests" } });
    const denied = await app.inject({ method: "POST", url: "/runs", payload: { text: "hello" } });
    expect(denied.statusCode).toBe(401);
    const wrong = await app.inject({
      method: "POST",
      url: "/runs",
      headers: { authorization: "Bearer nope" },
      payload: { text: "hello" },
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await app.inject({
      method: "POST",
      url: "/runs",
      headers: { authorization: "Bearer s3cret-token-for-tests" },
      payload: { text: sample("other-01-newsletter.txt") },
    });
    expect(ok.statusCode).toBe(202);
    await runner.settled(ok.json<{ run: Run }>().run.id);
    expect((await app.inject({ method: "GET", url: "/runs" })).statusCode).toBe(200);
  });

  it("serves the dashboard and a health check", async () => {
    const { app } = start();
    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.json()).toEqual({
      status: "ok",
      model: "scripted",
      stand_in_for: "claude-sonnet-5-5",
      active_runs: 0,
    });
  });

  it("aborts runs that outlive the shutdown grace period", async () => {
    const hanging: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: (_req, signal) =>
        new Promise<Message>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    };
    const { app, runner, clerk } = start({ model: hanging });
    const res = await app.inject({ method: "POST", url: "/runs", payload: { text: "doc" } });
    const { run } = res.json<{ run: Run }>();
    expect(runner.active).toBe(1);

    await runner.drain(20);
    expect(runner.active).toBe(0);
    expect(clerk.runs.mustGet(run.id)).toMatchObject({
      status: "failed",
      failureReason: "interrupted",
      retryable: true,
    });
  });
});
