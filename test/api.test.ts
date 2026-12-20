import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer, type Server } from "../src/api/server.js";
import type { Message, ModelClient } from "../src/model/client.js";
import { ScriptedModel } from "../src/model/scripted.js";
import type { Run } from "../src/store/runs.js";
import {
  done,
  message,
  MURABBA_INVOICE,
  ReplayModel,
  resultOf,
  sample,
  testClerk,
  toolUse,
} from "./helpers.js";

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

  it("filters by document type and by day in the business time zone", async () => {
    const { app, runner, clerk } = start();
    const ids: string[] = [];
    for (const name of ["invoice-01.txt", "ticket-01-2fa.txt", "invoice-03.txt"]) {
      const res = await app.inject({
        method: "POST",
        url: "/runs",
        payload: { text: sample(name) },
      });
      ids.push(res.json<{ run: Run }>().run.id);
      await runner.settled(ids.at(-1) ?? "");
    }
    // 23:30 on the 19th in UTC is already the 20th in Riyadh (CLERK_TIMEZONE's default).
    const created = [
      "2026-12-19T20:30:00.000Z",
      "2026-12-19T23:30:00.000Z",
      "2026-12-21T08:00:00.000Z",
    ];
    ids.forEach((id, i) => {
      clerk.db.prepare("UPDATE runs SET created_at = ? WHERE id = ?").run(created[i], id);
    });
    const list = async (query: string) =>
      (await app.inject({ method: "GET", url: `/runs?${query}` }))
        .json<{ runs: Run[] }>()
        .runs.map((r) => ids.indexOf(r.id));

    expect(await list("type=invoice")).toEqual([2, 0]);
    expect(await list("type=support_ticket")).toEqual([1]);
    expect(await list("from=2026-12-20")).toEqual([2, 1]);
    expect(await list("to=2026-12-19")).toEqual([0]);
    expect(await list("from=2026-12-20&to=2026-12-20")).toEqual([1]);
    expect(await list("type=invoice&from=2026-12-20&to=2026-12-21")).toEqual([2]);
    expect((await app.inject({ method: "GET", url: "/runs?from=20-12-2026" })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: "GET", url: "/runs?type=receipt" })).statusCode).toBe(400);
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
    const maha = ctx.clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const omar = ctx.clerk.reviewers.create("omar.khalil", "reviewer").token;
    return { ...ctx, runId: run.id, maha, omar };
  }

  const as = (token: string) => ({ authorization: `Bearer ${token}` });

  it("resumes a paused run on approve and records the authenticated reviewer", async () => {
    const { app, runner, runId, clerk, maha } = await pausedRun();
    expect(clerk.runs.mustGet(runId).status).toBe("awaiting_approval");

    const res = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as(maha),
      payload: { note: "verified by phone" },
    });
    expect(res.statusCode).toBe(202);
    await runner.settled(runId);
    expect(clerk.runs.mustGet(runId).status).toBe("completed");
    expect(clerk.business.findPayment("V-1002", "CFS-INV-11872")?.approvedBy).toBe("maha.alharbi");
    const approval = clerk.runs.steps(runId).find((s) => s.kind === "approval");
    expect(approval?.input).toMatchObject({
      reviewer: "maha.alharbi",
      reviewer_id: clerk.reviewers.byName("maha.alharbi")?.id,
    });
  });

  it("accepts an approval without a body", async () => {
    const { app, runner, runId, maha } = await pausedRun();
    const res = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as(maha),
    });
    expect(res.statusCode).toBe(202);
    await runner.settled(runId);
  });

  it("refuses decisions without a valid reviewer token", async () => {
    const { app, runId, clerk, maha } = await pausedRun();
    const anonymous = await app.inject({ method: "POST", url: `/runs/${runId}/approve` });
    expect(anonymous.statusCode).toBe(401);
    const claimed = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as("clerk_not-a-real-token"),
      payload: { note: "trust me" },
    });
    expect(claimed.statusCode).toBe(401);
    // A name in the body is not an identity.
    const named = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as(maha),
      payload: { reviewer: "cfo" },
    });
    expect(named.statusCode).toBe(400);

    clerk.reviewers.disable("maha.alharbi");
    const disabled = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as(maha),
    });
    expect(disabled.statusCode).toBe(401);
    expect(clerk.runs.mustGet(runId).status).toBe("awaiting_approval");
  });

  it("does not accept the service token as a reviewer", async () => {
    const ctx = start({ env: { CLERK_API_TOKEN: "s3cret-token-for-tests" } });
    const res = await ctx.app.inject({
      method: "POST",
      url: "/runs",
      headers: as("s3cret-token-for-tests"),
      payload: { text: sample("invoice-02.txt") },
    });
    const { run } = res.json<{ run: Run }>();
    await ctx.runner.settled(run.id);
    const decision = await ctx.app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: as("s3cret-token-for-tests"),
    });
    expect(decision.statusCode).toBe(401);
  });

  it("lets exactly one of two concurrent decisions through", async () => {
    const { app, runner, runId, clerk, maha, omar } = await pausedRun();
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: `/runs/${runId}/approve`, headers: as(maha) }),
      app.inject({
        method: "POST",
        url: `/runs/${runId}/reject`,
        headers: as(omar),
        payload: { reason: "no" },
      }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    await runner.settled(runId);
    expect(clerk.runs.steps(runId).filter((s) => s.kind === "approval")).toHaveLength(1);
  });

  it("validates decisions and refuses runs that are not waiting", async () => {
    const { app, runner, runId, maha, omar } = await pausedRun();
    const noReason = await app.inject({
      method: "POST",
      url: `/runs/${runId}/reject`,
      headers: as(omar),
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);

    await app.inject({
      method: "POST",
      url: `/runs/${runId}/reject`,
      headers: as(omar),
      payload: { reason: "fraud check" },
    });
    await runner.settled(runId);
    const late = await app.inject({
      method: "POST",
      url: `/runs/${runId}/approve`,
      headers: as(maha),
    });
    expect(late.statusCode).toBe(409);
    expect(late.json<{ error: string }>().error).toMatch(/is completed, not awaiting_approval/);

    const missing = await app.inject({
      method: "POST",
      url: "/runs/run_nope/approve",
      headers: as(maha),
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe("separation of duties", () => {
  it("records who submitted a run and stops them approving it", async () => {
    const { app, runner, clerk } = start();
    const maha = clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const omar = clerk.reviewers.create("omar.khalil", "admin").token;
    const as = (token: string) => ({ authorization: `Bearer ${token}` });

    const submit = async (name: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/runs",
        headers: as(maha),
        payload: { text: sample(name) },
      });
      const { run } = res.json<{ run: Run }>();
      await runner.settled(run.id);
      return run;
    };

    const run = await submit("invoice-02.txt");
    expect(run.requester).toEqual({
      id: clerk.reviewers.byName("maha.alharbi")?.id,
      name: "maha.alharbi",
    });
    const own = await app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: as(maha),
    });
    expect(own.statusCode).toBe(403);
    expect(own.json<{ error: string }>().error).toMatch(/submitted run .* and cannot approve it/);
    expect(clerk.runs.mustGet(run.id).status).toBe("awaiting_approval");

    // Being an admin does not lift the rule; a different person does.
    const other = await app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: as(omar),
    });
    expect(other.statusCode).toBe(202);
    await runner.settled(run.id);
    expect(clerk.business.findPayment("V-1002", "CFS-INV-11872")?.approvedBy).toBe("omar.khalil");

    // Withdrawing your own submission is allowed.
    const second = await submit("invoice-04-ar.txt");
    expect(clerk.runs.mustGet(second.id).status).toBe("awaiting_approval");
    const withdrawn = await app.inject({
      method: "POST",
      url: `/runs/${second.id}/reject`,
      headers: as(maha),
      payload: { reason: "sent the wrong file" },
    });
    expect(withdrawn.statusCode).toBe(202);
    await runner.settled(second.id);
  });

  it("lets anyone approve a run that came in without a reviewer", async () => {
    const { app, runner, clerk } = start();
    const maha = clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: sample("invoice-02.txt") },
    });
    const { run } = res.json<{ run: Run }>();
    expect(run.requester).toBeNull();
    await runner.settled(run.id);
    const approved = await app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: { authorization: `Bearer ${maha}` },
    });
    expect(approved.statusCode).toBe(202);
    await runner.settled(run.id);
  });
});

describe("admin-only holds", () => {
  it("needs an admin to approve a payment far above the threshold", async () => {
    const large = { ...MURABBA_INVOICE, subtotal: 600_000, vat_amount: 90_000, total: 690_000 };
    const model = new ReplayModel([
      message([toolUse("extract_invoice_fields", large)], "tool_use"),
      (req) =>
        message(
          [
            toolUse("schedule_payment", {
              invoice_id: resultOf(req).invoice_id,
              vendor_id: "V-1001",
              amount: 690_000,
              currency: "SAR",
              pay_on: null,
            }),
          ],
          "tool_use",
        ),
      done(),
    ]);
    const { app, runner, clerk } = start({ model });
    const maha = clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const omar = clerk.reviewers.create("omar.khalil", "admin").token;
    const res = await app.inject({ method: "POST", url: "/runs", payload: { text: "invoice" } });
    const { run } = res.json<{ run: Run }>();
    await runner.settled(run.id);

    const reviewer = await app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: { authorization: `Bearer ${maha}` },
    });
    expect(reviewer.statusCode).toBe(403);
    expect(reviewer.json<{ error: string }>().error).toMatch(/only an admin can approve/);

    const admin = await app.inject({
      method: "POST",
      url: `/runs/${run.id}/approve`,
      headers: { authorization: `Bearer ${omar}` },
    });
    expect(admin.statusCode).toBe(202);
    await runner.settled(run.id);
    expect(clerk.business.findPayment("V-1001", "AMS-2026-0587")?.approvedBy).toBe("omar.khalil");
  });
});

describe("reviewer management", () => {
  it("lets admins create, list and disable reviewers, and no one else", async () => {
    const { app, clerk } = start();
    const admin = clerk.reviewers.create("omar.khalil", "admin").token;
    const reviewer = clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const as = (token: string) => ({ authorization: `Bearer ${token}` });

    const me = await app.inject({ method: "GET", url: "/reviewers/me", headers: as(reviewer) });
    expect(me.json()).toMatchObject({ reviewer: { name: "maha.alharbi", role: "reviewer" } });
    expect((await app.inject({ method: "GET", url: "/reviewers/me" })).statusCode).toBe(401);

    const forbidden = await app.inject({
      method: "POST",
      url: "/reviewers",
      headers: as(reviewer),
      payload: { name: "sneaky" },
    });
    expect(forbidden.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: "/reviewers",
      headers: as(admin),
      payload: { name: "layla.haddad" },
    });
    expect(created.statusCode).toBe(201);
    const { token } = created.json<{ token: string }>();
    expect(clerk.reviewers.authenticate(token)?.name).toBe("layla.haddad");

    const invalid = await app.inject({
      method: "POST",
      url: "/reviewers",
      headers: as(admin),
      payload: { name: "has spaces" },
    });
    expect(invalid.statusCode).toBe(400);
    const duplicate = await app.inject({
      method: "POST",
      url: "/reviewers",
      headers: as(admin),
      payload: { name: "Layla.Haddad" },
    });
    expect(duplicate.statusCode).toBe(409);

    const list = await app.inject({ method: "GET", url: "/reviewers", headers: as(admin) });
    expect(list.json<{ reviewers: { name: string }[] }>().reviewers.map((r) => r.name)).toEqual([
      "layla.haddad",
      "maha.alharbi",
      "omar.khalil",
    ]);
    expect(list.body).not.toContain("token");

    const disabled = await app.inject({
      method: "POST",
      url: "/reviewers/layla.haddad/disable",
      headers: as(admin),
    });
    expect(disabled.statusCode).toBe(200);
    expect(clerk.reviewers.authenticate(token)).toBeUndefined();
    const self = await app.inject({
      method: "POST",
      url: "/reviewers/omar.khalil/disable",
      headers: as(admin),
    });
    expect(self.statusCode).toBe(409);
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
    const { app, runner, clerk } = start({ env: { CLERK_API_TOKEN: "s3cret-token-for-tests" } });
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
    const reviewer = clerk.reviewers.create("maha.alharbi", "reviewer").token;
    const asReviewer = await app.inject({
      method: "POST",
      url: "/runs",
      headers: { authorization: `Bearer ${reviewer}` },
      payload: { text: sample("other-01-newsletter.txt") },
    });
    expect(asReviewer.statusCode).toBe(202);
    await runner.settled(asReviewer.json<{ run: Run }>().run.id);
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
      queued_runs: 0,
    });
  });

  it("queues runs beyond CLERK_MAX_CONCURRENT_RUNS and fails queued ones on shutdown", async () => {
    let calls = 0;
    const hanging: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: (_req, signal) => {
        calls++;
        return new Promise<Message>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    };
    const { app, runner, clerk } = start({
      model: hanging,
      env: { CLERK_MAX_CONCURRENT_RUNS: "1" },
    });
    const ids: string[] = [];
    for (const text of ["first", "second", "third"]) {
      const res = await app.inject({ method: "POST", url: "/runs", payload: { text } });
      ids.push(res.json<{ run: Run }>().run.id);
    }
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.json()).toMatchObject({ active_runs: 1, queued_runs: 2 });
    expect(calls).toBe(1);

    await runner.drain(20);
    // Only the first run reached the model; the queued ones stopped before calling it.
    expect(calls).toBe(1);
    for (const id of ids) {
      expect(clerk.runs.mustGet(id)).toMatchObject({
        status: "failed",
        failureReason: "interrupted",
        retryable: true,
      });
    }
    expect(clerk.runs.steps(ids[2] ?? "")).toEqual([]);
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
