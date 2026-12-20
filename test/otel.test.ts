import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.js";
import { loadConfig } from "../src/config.js";
import type { ModelClient } from "../src/model/client.js";
import { toOtlp, type KeyValue, type OtlpSpan } from "../src/otel.js";
import { sample, testClerk } from "./helpers.js";

const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

function attr(span: OtlpSpan | undefined, key: string): unknown {
  const kv = span?.attributes.find((a: KeyValue) => a.key === key);
  if (!kv) return undefined;
  const v = kv.value as Record<string, unknown>;
  return v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? v.arrayValue;
}

async function approvedRun() {
  const clerk = testClerk();
  const { reviewer } = clerk.reviewers.create("maha.alharbi", "reviewer");
  const { run } = clerk.submit({
    document: sample("invoice-02.txt"),
    sourceName: "invoice-02.txt",
    idempotencyKey: null,
  });
  await clerk.agent.run(run.id);
  clerk.claim(run.id, { reviewer, approved: true });
  const done = await clerk.agent.resume(run.id, {
    approved: true,
    reviewer: reviewer.name,
    reviewerId: reviewer.id,
    note: "Confirmed by phone",
  });
  return { clerk, run: done };
}

describe("toOtlp", () => {
  it("exports a run as one root span with a child per step", async () => {
    const { clerk, run } = await approvedRun();
    const steps = clerk.runs.steps(run.id);
    const body = toOtlp(run, steps);
    const [resource] = body.resourceSpans;
    expect(resource?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "clerk" } },
      { key: "service.version", value: { stringValue: VERSION } },
    ]);
    const spans = resource?.scopeSpans[0]?.spans ?? [];
    const [root, ...children] = spans;
    expect(children).toHaveLength(steps.length);

    expect(root?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root?.parentSpanId).toBeUndefined();
    expect(new Set(spans.map((s) => s.spanId)).size).toBe(spans.length);
    for (const span of children) {
      expect(span.traceId).toBe(root?.traceId);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(span.parentSpanId).toBe(root?.spanId);
      expect(BigInt(span.startTimeUnixNano)).toBeGreaterThanOrEqual(
        BigInt(root?.startTimeUnixNano ?? 0),
      );
      expect(BigInt(span.endTimeUnixNano)).toBeLessThanOrEqual(BigInt(root?.endTimeUnixNano ?? 0));
    }
    // The same run exports with the same ids, so a backend can de-duplicate.
    expect(toOtlp(run, steps)).toEqual(body);

    expect(root).toMatchObject({ name: "invoke_agent clerk", kind: 1, status: { code: 1 } });
    expect(attr(root, "gen_ai.operation.name")).toBe("invoke_agent");
    expect(attr(root, "gen_ai.conversation.id")).toBe(run.id);
    expect(attr(root, "clerk.document.type")).toBe("invoice");
    expect(attr(root, "gen_ai.usage.output_tokens")).toBe(String(run.outputTokens));

    const model = children.find((s) => s.name === "chat scripted");
    expect(model?.kind).toBe(3);
    expect(attr(model, "gen_ai.request.model")).toBe("scripted");
    // The scripted model is not Anthropic's API; it only stands in for a Claude model.
    expect(attr(model, "gen_ai.provider.name")).toBeUndefined();
    expect(attr(model, "clerk.model.stand_in_for")).toBe("claude-sonnet-5-5");

    const held = children.find(
      (s) =>
        s.name === "execute_tool schedule_payment" &&
        attr(s, "clerk.step.status") === "awaiting_approval",
    );
    expect(attr(held, "clerk.policy.effect")).toBe("require_approval");
    expect(attr(held, "clerk.policy.rules")).toEqual({
      values: [{ stringValue: "payment.bank_details_recently_changed" }],
    });
    expect(held?.status).toEqual({ code: 0 });

    const approval = children.find((s) => s.name === "approval approved");
    expect(attr(approval, "clerk.approval.reviewer")).toBe("maha.alharbi");
  });

  it("marks a failed run and its failed model call as errors", async () => {
    const broken: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: () => Promise.reject(new Error("400 invalid_request_error")),
    };
    const clerk = testClerk({ model: broken });
    const { run } = clerk.submit({ document: "doc", sourceName: null, idempotencyKey: null });
    const failed = await clerk.agent.run(run.id);
    const spans = toOtlp(failed, clerk.runs.steps(run.id)).resourceSpans[0]?.scopeSpans[0]?.spans;
    expect(spans?.[0]?.status).toEqual({ code: 2, message: "model_error" });
    expect(spans?.[1]).toMatchObject({
      name: "chat claude-sonnet-5-5",
      status: { code: 2, message: "400 invalid_request_error" },
    });
    expect(attr(spans?.[1], "gen_ai.provider.name")).toBe("anthropic");
  });

  it("keeps sub-millisecond latencies in nanoseconds", async () => {
    const { clerk, run } = await approvedRun();
    const [step] = clerk.runs.steps(run.id).filter((s) => s.kind === "tool");
    if (!step) throw new Error("no tool step");
    const span = toOtlp(run, [{ ...step, startedAt: "2026-12-20T09:00:00.000Z", latencyMs: 0.25 }])
      .resourceSpans[0]?.scopeSpans[0]?.spans[1];
    expect(span?.startTimeUnixNano).toBe("1797757200000000000");
    expect(span?.endTimeUnixNano).toBe("1797757200000250000");
  });
});

describe("OTLP export", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function collector(status = 200) {
    const received: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.writeHead(status).end();
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${String(port)}/v1/traces`, received };
  }

  it("sends a run's trace once it finishes, not while it waits for a reviewer", async () => {
    const otlp = await collector();
    const clerk = testClerk({
      env: { CLERK_OTLP_ENDPOINT: otlp.url, CLERK_OTLP_HEADERS: "x-api-key=abc%3D1, X-Team = ops" },
    });
    const submit = (name: string) =>
      clerk.submit({ document: sample(name), sourceName: name, idempotencyKey: null }).run.id;

    const paid = submit("invoice-01.txt");
    await clerk.agent.run(paid);
    const waiting = submit("invoice-02.txt");
    await clerk.agent.run(waiting);
    await clerk.otlp?.flush();

    expect(otlp.received).toHaveLength(1);
    const [request] = otlp.received;
    expect(request?.headers).toMatchObject({
      "content-type": "application/json",
      "x-api-key": "abc=1",
      "x-team": "ops",
    });
    const body = JSON.parse(request?.body ?? "{}") as ReturnType<typeof toOtlp>;
    const root = body.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(attr(root, "clerk.run.id")).toBe(paid);
  });

  it("logs and drops a failed export without failing the run", async () => {
    const otlp = await collector(503);
    const clerk = testClerk({ env: { CLERK_OTLP_ENDPOINT: otlp.url } });
    const { run } = clerk.submit({
      document: sample("invoice-01.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    expect((await clerk.agent.run(run.id)).status).toBe("completed");
    await clerk.otlp?.flush();
    expect(otlp.received).toHaveLength(1);
  });

  it("parses header settings and refuses malformed ones", () => {
    expect(() =>
      loadConfig({
        CLERK_OTLP_ENDPOINT: "http://localhost:4318/v1/traces",
        CLERK_OTLP_HEADERS: "x",
      }),
    ).toThrow(/CLERK_OTLP_HEADERS/);
    expect(
      loadConfig({
        CLERK_OTLP_ENDPOINT: "http://localhost:4318/v1/traces",
        CLERK_OTLP_HEADERS: "x-api-key=100%",
      }).otlp?.headers,
    ).toEqual({ "x-api-key": "100%" });
    expect(loadConfig({}).otlp).toBeNull();
  });
});

describe("GET /runs/:id/otel", () => {
  it("returns the trace as OTLP/JSON", async () => {
    const clerk = testClerk();
    const { app, runner } = buildServer(clerk);
    const res = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { text: sample("invoice-01.txt") },
    });
    const { run } = res.json<{ run: { id: string } }>();
    await runner.settled(run.id);
    const otel = await app.inject({ method: "GET", url: `/runs/${run.id}/otel` });
    expect(otel.statusCode).toBe(200);
    expect(
      otel.json<ReturnType<typeof toOtlp>>().resourceSpans[0]?.scopeSpans[0]?.spans.length,
    ).toBe(clerk.runs.steps(run.id).length + 1);
    expect((await app.inject({ method: "GET", url: "/runs/run_nope/otel" })).statusCode).toBe(404);
    await app.close();
  });
});
