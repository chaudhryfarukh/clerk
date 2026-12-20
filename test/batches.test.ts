import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildServer, type Server } from "../src/api/server.js";
import { expandPaths, formatBatch, runBatch } from "../src/cli/batch.js";
import { ConflictError, InvalidInputError } from "../src/errors.js";
import type { EvalCase } from "../src/evals/score.js";
import { loadCases } from "../src/evals/suite.js";
import type { ModelClient, ModelRequest } from "../src/model/client.js";
import { ScriptedModel } from "../src/model/scripted.js";
import { summarize } from "../src/store/batches.js";
import type { Run } from "../src/store/runs.js";
import { sample, testClerk } from "./helpers.js";

const SAMPLES = new URL("../samples/", import.meta.url).pathname;

/** The scripted model with a short delay per call, counting how many calls overlap. */
class SlowModel implements ModelClient {
  readonly model = "scripted";
  readonly standInFor = "claude-sonnet-5-5";
  inflight = 0;
  peak = 0;
  private readonly inner = new ScriptedModel("claude-sonnet-5-5");

  async createMessage(request: ModelRequest, signal: AbortSignal) {
    this.inflight++;
    this.peak = Math.max(this.peak, this.inflight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await this.inner.createMessage(request, signal);
    } finally {
      this.inflight--;
    }
  }
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clerk-batch-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const docs = (...names: string[]) =>
  names.map((name) => ({ document: sample(name), sourceName: name }));

describe("Clerk.submitBatch", () => {
  it("records one run per document, in order, under one batch", () => {
    const clerk = testClerk();
    const { batch, runs, created } = clerk.submitBatch({
      documents: docs("invoice-01.txt", "ticket-01-2fa.txt"),
      idempotencyKey: null,
    });
    expect(created).toBe(true);
    expect(batch).toMatchObject({ size: 2, requester: null });
    expect(runs.map((r) => [r.sourceName, r.batchId, r.status])).toEqual([
      ["invoice-01.txt", batch.id, "running"],
      ["ticket-01-2fa.txt", batch.id, "running"],
    ]);
    expect(clerk.runs.inBatch(batch.id).map((r) => r.id)).toEqual(runs.map((r) => r.id));
  });

  it("returns the same batch for a repeated key and refuses the key for other documents", () => {
    const clerk = testClerk();
    const first = clerk.submitBatch({
      documents: docs("invoice-01.txt", "invoice-03.txt"),
      idempotencyKey: "upload-7",
    });
    const again = clerk.submitBatch({
      documents: docs("invoice-01.txt", "invoice-03.txt"),
      idempotencyKey: "upload-7",
    });
    expect(again.created).toBe(false);
    expect(again.batch.id).toBe(first.batch.id);
    expect(again.runs.map((r) => r.id)).toEqual(first.runs.map((r) => r.id));

    // Same files in another order is another batch.
    expect(() =>
      clerk.submitBatch({
        documents: docs("invoice-03.txt", "invoice-01.txt"),
        idempotencyKey: "upload-7",
      }),
    ).toThrow(ConflictError);
    expect(clerk.runs.list({ limit: 50 })).toHaveLength(2);
  });

  it("refuses an empty batch", () => {
    expect(() => testClerk().submitBatch({ documents: [], idempotencyKey: null })).toThrow(
      InvalidInputError,
    );
  });
});

describe("summarize", () => {
  it("counts statuses and document types and adds up usage", () => {
    const run = (status: Run["status"], documentType: string | null, costUsd: number) =>
      ({
        status,
        documentType,
        costUsd,
        modelCalls: 2,
        inputTokens: 100,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        outputTokens: 20,
      }) as Run;
    const summary = summarize([
      run("completed", "invoice", 0.1),
      run("awaiting_approval", "invoice", 0.2),
      run("running", null, 0.0001),
    ]);
    expect(summary).toEqual({
      documents: 3,
      statuses: { running: 1, awaiting_approval: 1, completed: 1, failed: 0 },
      documentTypes: { invoice: 2, unknown: 1 },
      modelCalls: 6,
      inputTokens: 345,
      outputTokens: 60,
      costUsd: 0.3001,
      settled: false,
    });
  });
});

describe("clerk batch", () => {
  it("expands directories to their visible files, sorted", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "nested"));
    for (const name of ["b.txt", "a.txt", ".DS_Store", "nested/c.txt"]) {
      writeFileSync(join(dir, name), "x");
    }
    expect(expandPaths([dir, join(dir, "nested", "c.txt")])).toEqual([
      join(dir, "a.txt"),
      join(dir, "b.txt"),
      join(dir, "nested", "c.txt"),
    ]);
  });

  it("runs every sample at most `concurrency` at a time and summarises them", async () => {
    const model = new SlowModel();
    const clerk = testClerk({ model });
    const finished: number[] = [];
    const result = await runBatch(clerk, [SAMPLES], {
      concurrency: 3,
      requestedBy: null,
      onFinished: (_run, done) => finished.push(done),
    });

    // Every sample has exactly one eval case, which says how it should end.
    const cases = loadCases();
    const count = (pick: (c: EvalCase) => boolean) => cases.filter(pick).length;
    const waiting = count((c) => c.expect.status === "awaiting_approval");
    expect(model.peak).toBe(3);
    expect(finished).toEqual(Array.from({ length: cases.length }, (_, i) => i + 1));
    expect(result.summary).toMatchObject({
      documents: cases.length,
      statuses: { completed: cases.length - waiting, awaiting_approval: waiting, failed: 0 },
      documentTypes: {
        invoice: count((c) => c.expect.document_type === "invoice"),
        support_ticket: count((c) => c.expect.document_type === "support_ticket"),
        other: count((c) => c.expect.document_type === "other"),
      },
      settled: true,
    });
    const text = formatBatch(result, 3, "claude-sonnet-5-5");
    expect(text).toContain(`${String(cases.length)} documents in`);
    expect(text).toContain(
      `${String(cases.length - waiting)} completed, ${String(waiting)} awaiting approval`,
    );
    expect(text).toContain("(estimated at claude-sonnet-5-5 prices)");
    expect(text).toMatch(/waiting for a reviewer[^\n]*\n {2}run_\w+ {2}invoice-02\.txt/);
  });

  it("reads every file before starting any run", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), sample("invoice-01.txt"));
    writeFileSync(join(dir, "b.txt"), Buffer.from([0xff, 0xfe, 0x00]));
    const clerk = testClerk();
    await expect(runBatch(clerk, [dir], { concurrency: 1, requestedBy: null })).rejects.toThrow(
      /b\.txt is not UTF-8 text/,
    );
    expect(clerk.runs.list({ limit: 10 })).toEqual([]);
  });
});

describe("POST /batches", () => {
  let server: Server | undefined;

  afterEach(async () => {
    await server?.app.close();
    server = undefined;
  });

  function start(env: Record<string, string> = {}) {
    const clerk = testClerk({ env });
    server = buildServer(clerk);
    return { clerk, ...server };
  }

  interface BatchView {
    batch: { id: string; size: number };
    summary: { documents: number; settled: boolean; statuses: Record<string, number> };
    runs: Run[];
  }

  it("starts a run per document and reports on the batch", async () => {
    const { app, runner } = start();
    const res = await app.inject({
      method: "POST",
      url: "/batches",
      payload: {
        documents: [
          { text: sample("invoice-01.txt"), source_name: "invoice-01.txt" },
          { text: sample("invoice-02.txt"), source_name: "invoice-02.txt" },
          { text: sample("ticket-02-refund.txt") },
        ],
      },
    });
    expect(res.statusCode).toBe(202);
    const created = res.json<BatchView>();
    expect(res.headers.location).toBe(`/batches/${created.batch.id}`);
    expect(created.runs.map((r) => r.sourceName)).toEqual([
      "invoice-01.txt",
      "invoice-02.txt",
      null,
    ]);

    await Promise.all(created.runs.map((r) => runner.settled(r.id)));
    const view = await app.inject({ method: "GET", url: `/batches/${created.batch.id}` });
    expect(view.json<BatchView>().summary).toMatchObject({
      documents: 3,
      settled: true,
      statuses: { completed: 2, awaiting_approval: 1 },
    });

    const listed = await app.inject({ method: "GET", url: `/runs?batch=${created.batch.id}` });
    expect(listed.json<{ runs: Run[] }>().runs).toHaveLength(3);
    const missing = await app.inject({ method: "GET", url: "/batches/bat_nope" });
    expect(missing.statusCode).toBe(404);
  });

  it("accepts several files in one multipart upload", async () => {
    const { app, runner } = start();
    const boundary = "----clerkbatch";
    const parts = ["invoice-01.txt", "ticket-01-2fa.txt"].map(
      (name) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\n` +
        `Content-Type: text/plain\r\n\r\n${sample(name)}\r\n`,
    );
    const res = await app.inject({
      method: "POST",
      url: "/batches",
      payload: `${parts.join("")}--${boundary}--\r\n`,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    });
    expect(res.statusCode).toBe(202);
    const { runs } = res.json<BatchView>();
    expect(runs.map((r) => r.sourceName)).toEqual(["invoice-01.txt", "ticket-01-2fa.txt"]);
    await Promise.all(runs.map((r) => runner.settled(r.id)));
  });

  it("validates the documents and honours Idempotency-Key", async () => {
    const { app, runner } = start();
    const empty = await app.inject({ method: "POST", url: "/batches", payload: { documents: [] } });
    expect(empty.statusCode).toBe(400);
    const tooMany = await app.inject({
      method: "POST",
      url: "/batches",
      payload: { documents: Array.from({ length: 101 }, () => ({ text: "x" })) },
    });
    expect(tooMany.statusCode).toBe(400);
    const tooBig = await app.inject({
      method: "POST",
      url: "/batches",
      payload: { documents: [{ text: "x".repeat(256 * 1024 + 1) }] },
    });
    expect(tooBig.statusCode).toBe(413);

    const send = (text: string) =>
      app.inject({
        method: "POST",
        url: "/batches",
        headers: { "idempotency-key": "nightly-2026-12-20" },
        payload: { documents: [{ text }] },
      });
    const first = await send(sample("invoice-01.txt"));
    const again = await send(sample("invoice-01.txt"));
    const other = await send(sample("invoice-03.txt"));
    expect([first.statusCode, again.statusCode, other.statusCode]).toEqual([202, 200, 409]);
    expect(again.json<BatchView>().batch.id).toBe(first.json<BatchView>().batch.id);
    await runner.settled(first.json<BatchView>().runs[0]?.id ?? "");
  });

  it("needs a token when one is configured", async () => {
    const { app } = start({ CLERK_API_TOKEN: "service-token-0123456789" });
    const res = await app.inject({
      method: "POST",
      url: "/batches",
      payload: { documents: [{ text: "x" }] },
    });
    expect(res.statusCode).toBe(401);
  });
});
