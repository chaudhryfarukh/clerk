import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicModel } from "../src/model/anthropic.js";
import { ModelUnavailableError } from "../src/model/client.js";
import { message, text } from "./helpers.js";

// The real client against a local stand-in for the API, so these tests exercise the SDK's
// retry behaviour as configured here rather than a mock of it.

interface Reply {
  status: number;
  body: unknown;
}

const overloaded: Reply = {
  status: 529,
  body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
};
const rateLimited: Reply = {
  status: 429,
  body: { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } },
};
const ok: Reply = { status: 200, body: message([text("ok")], "end_turn") };

let server: Server | undefined;

async function fakeApi(replies: Reply[]) {
  const seen: IncomingHttpHeaders[] = [];
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.headers);
      const reply = replies[seen.length - 1] ?? ok;
      // A 1 ms retry-after keeps the SDK's backoff out of the test's run time.
      res.writeHead(reply.status, { "content-type": "application/json", "retry-after-ms": "1" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${String(port)}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
  return { seen };
}

function model(maxRetries: number) {
  return new AnthropicModel({
    model: "claude-sonnet-5-5",
    effort: "medium",
    requestTimeoutMs: 5_000,
    maxRetries,
    logLevel: "silent",
  });
}

const request = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

async function stopServer() {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopServer();
});

describe("AnthropicModel", () => {
  it("retries overloaded and rate-limited responses, then returns the message", async () => {
    const { seen } = await fakeApi([overloaded, rateLimited, ok]);
    const result = await model(3).createMessage(request, new AbortController().signal);

    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "ok" })]);
    expect(seen.map((h) => h["x-stainless-retry-count"])).toEqual(["0", "1", "2"]);
  });

  it("reports the model as unavailable once the retries are used up", async () => {
    const { seen } = await fakeApi([overloaded, overloaded, overloaded, overloaded]);
    const error = await model(3)
      .createMessage(request, new AbortController().signal)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ModelUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(Anthropic.OverloadedError);
    expect(seen).toHaveLength(4);
  });

  it("does not retry a request the API rejected as invalid", async () => {
    const { seen } = await fakeApi([
      {
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "bad tools" } },
      },
    ]);
    const error = await model(3)
      .createMessage(request, new AbortController().signal)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Anthropic.BadRequestError);
    expect(error).not.toBeInstanceOf(ModelUnavailableError);
    expect(seen).toHaveLength(1);
  });

  it("treats a refused connection as unavailable", async () => {
    await fakeApi([]);
    await stopServer();
    const error = await model(0)
      .createMessage(request, new AbortController().signal)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ModelUnavailableError);
  });
});
