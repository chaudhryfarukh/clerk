import { describe, expect, it } from "vitest";
import type { Clerk } from "../src/clerk.js";
import type { Approval } from "../src/agent/tools.js";
import type { Message, ModelClient } from "../src/model/client.js";
import {
  done,
  lastResults,
  message,
  MURABBA_INVOICE,
  ReplayModel,
  resultOf,
  sample,
  testClerk,
  text,
  toolUse,
} from "./helpers.js";

async function process(clerk: Clerk, document: string, sourceName = "doc.txt") {
  const { run } = clerk.submit({ document, sourceName, idempotencyKey: null });
  return clerk.agent.run(run.id);
}

async function decide(clerk: Clerk, runId: string, approval: Approval) {
  clerk.claim(runId);
  return clerk.agent.resume(runId, approval);
}

function toolSteps(clerk: Clerk, runId: string) {
  return clerk.runs
    .steps(runId)
    .filter((s) => s.kind === "tool")
    .map((s) => `${s.name}:${s.status}`);
}

describe("agent loop with the scripted model", () => {
  it("pays a clean invoice and records a full trace", async () => {
    const clerk = testClerk();
    const run = await process(clerk, sample("invoice-01.txt"));

    expect(run.status).toBe("completed");
    expect(run.documentType).toBe("invoice");
    expect(run.summary).toMatch(/Payment pay_\w+ is scheduled for 2027-01-07/);
    expect(toolSteps(clerk, run.id)).toEqual([
      "classify_document:ok",
      "extract_invoice_fields:ok",
      "lookup_vendor:ok",
      "schedule_payment:ok",
    ]);
    expect(run.modelCalls).toBe(5);
    expect(run.inputTokens).toBeGreaterThan(0);
    expect(() => clerk.runs.loadState(run.id)).toThrow(/no resumable state/);
    expect(clerk.business.findPayment("V-1001", "AMS-2026-0587")).toMatchObject({
      amountMinor: 483000,
      approvedBy: null,
    });
  });

  it("pauses for approval when vendor bank details changed, then pays once approved", async () => {
    const clerk = testClerk();
    const paused = await process(clerk, sample("invoice-02.txt"));

    expect(paused.status).toBe("awaiting_approval");
    expect(clerk.business.findPayment("V-1002", "CFS-INV-11872")).toBeUndefined();
    const held = clerk.runs.steps(paused.id).at(-1);
    expect(held).toMatchObject({ name: "schedule_payment", status: "awaiting_approval" });
    expect(JSON.stringify(held?.policy)).toContain("payment.bank_details_recently_changed");

    const resumed = await decide(clerk, paused.id, {
      approved: true,
      reviewer: "maha.alharbi",
      note: "Called Creekline on the number on file; change confirmed.",
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.summary).toMatch(/approved by maha\.alharbi/);
    expect(clerk.business.findPayment("V-1002", "CFS-INV-11872")?.approvedBy).toBe("maha.alharbi");
    expect(toolSteps(clerk, paused.id).slice(-2)).toEqual([
      "schedule_payment:awaiting_approval",
      "schedule_payment:ok",
    ]);
    expect(
      clerk.runs.steps(paused.id).some((s) => s.kind === "approval" && s.name === "approved"),
    ).toBe(true);
    expect(resumed.activeMs).toBeGreaterThanOrEqual(paused.activeMs);
  });

  it("routes the invoice to accounts payable when the reviewer rejects", async () => {
    const clerk = testClerk();
    const paused = await process(clerk, sample("invoice-04-ar.txt"));
    expect(paused.status).toBe("awaiting_approval");

    const resumed = await decide(clerk, paused.id, {
      approved: false,
      reviewer: "omar.k",
      note: "Q4 hosting is disputed; hold until the contract review.",
    });
    expect(resumed.status).toBe("completed");
    expect(clerk.business.findPayment("V-1005", "GCS-2026-0931")).toBeUndefined();
    expect(toolSteps(clerk, paused.id).slice(-2)).toEqual([
      "schedule_payment:rejected",
      "route_to_team:ok",
    ]);
    expect(resumed.summary).toMatch(/rejected this call/);
  });

  it("re-checks deny rules at approval time", async () => {
    const clerk = testClerk();
    const paused = await process(clerk, sample("invoice-02.txt"));
    // Another run paid the same invoice while this one waited.
    clerk.business.insertPayment({
      id: "pay_other",
      invoiceId: null,
      vendorId: "V-1002",
      invoiceNumber: "CFS-INV-11872",
      amountMinor: 1942500,
      currency: "AED",
      payOn: "2026-12-21",
      runId: "run_other",
      approvedBy: "someone",
    });
    const resumed = await decide(clerk, paused.id, {
      approved: true,
      reviewer: "maha",
      note: null,
    });

    expect(toolSteps(clerk, paused.id).slice(-2)).toEqual([
      "schedule_payment:blocked",
      "route_to_team:ok",
    ]);
    expect(
      clerk.business.listPayments().filter((p) => p.invoiceNumber === "CFS-INV-11872"),
    ).toHaveLength(1);
    expect(resumed.status).toBe("completed");
  });

  it("lets the model recover from a policy block", async () => {
    const clerk = testClerk();
    const run = await process(clerk, sample("invoice-05-duplicate.txt"));
    expect(toolSteps(clerk, run.id).slice(-2)).toEqual([
      "schedule_payment:blocked",
      "route_to_team:ok",
    ]);
    expect(run.summary).toMatch(/already paid/);
  });

  it("does nothing beyond classification for marketing mail", async () => {
    const clerk = testClerk();
    const run = await process(clerk, sample("other-01-newsletter.txt"));
    expect(run.documentType).toBe("other");
    expect(toolSteps(clerk, run.id)).toEqual(["classify_document:ok"]);
  });

  it("keeps personal data out of persisted traces", async () => {
    const clerk = testClerk();
    const run = await process(clerk, sample("ticket-01-2fa.txt"));
    const persisted = JSON.stringify([clerk.runs.mustGet(run.id), clerk.runs.steps(run.id)]);
    expect(persisted).not.toContain("priya.natarajan@danforthpayroll.ca");
    expect(persisted).not.toContain("555-0142");
    expect(persisted).toContain("[email]");
  });
});

describe("agent loop edge cases", () => {
  it("returns invalid input as an error the model can correct", async () => {
    const model = new ReplayModel([
      message(
        [toolUse("extract_invoice_fields", { ...MURABBA_INVOICE, issue_date: "08/12/2026" })],
        "tool_use",
      ),
      message([toolUse("extract_invoice_fields", MURABBA_INVOICE)], "tool_use"),
      done(),
    ]);
    const clerk = testClerk({ model });
    const run = await process(clerk, "invoice text");

    const firstResult = lastResults(model.requests.slice(0, 2)) as {
      is_error?: boolean;
      content: string;
    }[];
    expect(firstResult[0]?.is_error).toBe(true);
    expect(firstResult[0]?.content).toMatch(/YYYY-MM-DD form\n {2}→ at issue_date/);
    expect(toolSteps(clerk, run.id)).toEqual([
      "extract_invoice_fields:invalid",
      "extract_invoice_fields:ok",
    ]);
    expect(run.status).toBe("completed");
  });

  it("accepts a tool name that differs only in case and rejects unknown tools", async () => {
    const model = new ReplayModel([
      message(
        [
          toolUse("Classify_Document", {
            document_type: "other",
            language: "en",
            confidence: 0.9,
            rationale: "test",
          }),
          toolUse("send_email", { to: "x" }),
        ],
        "tool_use",
      ),
      done(),
    ]);
    const clerk = testClerk({ model });
    const run = await process(clerk, "hello");
    const results = lastResults(model.requests) as { is_error?: boolean; content: string }[];
    expect(results[0]?.is_error).toBeUndefined();
    expect(results[1]).toMatchObject({ is_error: true });
    expect(results[1]?.content).toMatch(/unknown tool "send_email"; available: classify_document/);
    expect(run.documentType).toBe("other");
  });

  it("runs an allowed call immediately and holds its sibling, returning results in order", async () => {
    const model = new ReplayModel([
      message(
        [
          toolUse("extract_invoice_fields", {
            ...MURABBA_INVOICE,
            subtotal: 60000,
            vat_amount: 9000,
            total: 69000,
          }),
        ],
        "tool_use",
      ),
      (req) =>
        message(
          [
            toolUse("schedule_payment", {
              invoice_id: resultOf(req).invoice_id,
              vendor_id: "V-1001",
              amount: 69000,
              currency: "SAR",
              pay_on: null,
            }),
            toolUse("lookup_vendor", { name: null, tax_id: "302147896500003" }),
          ],
          "tool_use",
        ),
      done(),
    ]);
    const clerk = testClerk({ model });
    const paused = await process(clerk, "invoice");
    expect(paused.status).toBe("awaiting_approval");
    expect(toolSteps(clerk, paused.id)).toEqual([
      "extract_invoice_fields:ok",
      "schedule_payment:awaiting_approval",
      "lookup_vendor:ok",
    ]);

    await decide(clerk, paused.id, { approved: true, reviewer: "cfo", note: "ok" });
    const sent = model.requests.at(-1)?.at(-1);
    const blocks = sent?.content as { type: string; tool_use_id?: string; text?: string }[];
    expect(blocks.map((b) => b.type)).toEqual(["tool_result", "tool_result", "text"]);
    const assistant = model.requests.at(-1)?.at(-2)?.content as { id: string }[];
    expect(blocks.slice(0, 2).map((b) => b.tool_use_id)).toEqual(assistant.map((b) => b.id));
    expect(blocks[2]?.text).toBe("Note from reviewer cfo: ok");
  });

  it("replays thinking blocks unchanged after a pause", async () => {
    const thinking = { type: "thinking" as const, thinking: "", signature: "sig-abc123" };
    const model = new ReplayModel([
      message(
        [
          thinking,
          toolUse("request_human_approval", { reason: "odd request", proposed_action: "ignore" }),
        ],
        "tool_use",
      ),
      done(),
    ]);
    const clerk = testClerk({ model });
    const paused = await process(clerk, "doc");
    expect(paused.status).toBe("awaiting_approval");

    await decide(clerk, paused.id, { approved: false, reviewer: "sec", note: null });
    const history = model.requests.at(-1) ?? [];
    expect(history[1]?.content).toEqual(
      expect.arrayContaining([{ type: "thinking", thinking: "", signature: "sig-abc123" }]),
    );
    // A declined approval request is an answer, not a failed call.
    const [result] = lastResults(model.requests) as { is_error?: boolean; content: string }[];
    expect(result?.is_error).toBeUndefined();
    expect(JSON.parse(result?.content ?? "{}")).toEqual({ approved: false, reviewer: "sec" });
  });

  it("stops at the step budget", async () => {
    const loop = () =>
      message([toolUse("lookup_vendor", { name: "Al Murabba", tax_id: null })], "tool_use");
    const clerk = testClerk({
      model: new ReplayModel([loop, loop, loop, loop]),
      env: { CLERK_MAX_STEPS: "3" },
    });
    const run = await process(clerk, "doc");
    expect(run).toMatchObject({ status: "failed", failureReason: "step_budget", modelCalls: 3 });
  });

  it("stops at the token budget", async () => {
    const big = () =>
      message([toolUse("lookup_vendor", { name: "Al Murabba", tax_id: null })], "tool_use", {
        input: 6000,
        output: 1000,
      });
    const clerk = testClerk({
      model: new ReplayModel([big, big, big]),
      env: { CLERK_MAX_TOKENS: "10000" },
    });
    const run = await process(clerk, "doc");
    expect(run).toMatchObject({ status: "failed", failureReason: "token_budget", modelCalls: 2 });
  });

  it("times out a hung model call", async () => {
    const hanging: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: (_req, signal) =>
        new Promise<Message>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        }),
    };
    const clerk = testClerk({ model: hanging, env: { CLERK_RUN_TIMEOUT_MS: "50" } });
    const run = await process(clerk, "doc");
    expect(run).toMatchObject({ status: "failed", failureReason: "timeout" });
    expect(clerk.runs.steps(run.id)[0]).toMatchObject({ kind: "model", status: "error" });
  });

  it("marks the run interrupted when shutdown aborts it", async () => {
    const controller = new AbortController();
    const hanging: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: (_req, signal) =>
        new Promise<Message>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          controller.abort();
        }),
    };
    const clerk = testClerk({ model: hanging });
    const { run } = clerk.submit({ document: "doc", sourceName: null, idempotencyKey: null });
    const result = await clerk.agent.run(run.id, controller.signal);
    expect(result).toMatchObject({ status: "failed", failureReason: "interrupted" });
  });

  it("fails cleanly on a refusal", async () => {
    const refusal = message([text("")], "refusal");
    refusal.stop_details = {
      type: "refusal",
      category: "cyber",
      explanation: null,
      fallback_credit_token: null,
      fallback_has_prefill_claim: null,
      recommended_model: null,
    };
    const clerk = testClerk({ model: new ReplayModel([refusal]) });
    const run = await process(clerk, "doc");
    expect(run).toMatchObject({
      status: "failed",
      failureReason: "refusal",
      failureDetail: "cyber",
    });
  });

  it("fails for good when the API rejects the request", async () => {
    const broken: ModelClient = {
      model: "claude-sonnet-5-5",
      createMessage: () => Promise.reject(new Error("400 tools.3.input_schema: invalid")),
    };
    const clerk = testClerk({ model: broken });
    const run = await process(clerk, "doc");
    expect(run).toMatchObject({
      status: "failed",
      failureReason: "model_error",
      failureDetail: "400 tools.3.input_schema: invalid",
      retryable: false,
    });
  });

  it("prices real-model usage per call", async () => {
    const clerk = testClerk({
      model: new ReplayModel([
        message([text("ok")], "end_turn", { input: 1_000_000, output: 100_000 }),
      ]),
    });
    const run = await process(clerk, "doc");
    // claude-sonnet-5-5: $2 per million input tokens, $10 per million output tokens.
    expect(run.costUsd).toBeCloseTo(3, 6);
    expect(run.standInFor).toBeNull();
  });

  it("prices scripted calls at the list prices of the model it stands in for", async () => {
    const clerk = testClerk();
    const run = await process(clerk, sample("ticket-01-2fa.txt"));
    const expected = (run.inputTokens * 2 + run.outputTokens * 10) / 1_000_000;

    expect(run.model).toBe("scripted");
    expect(run.standInFor).toBe("claude-sonnet-5-5");
    expect(run.costUsd).toBeGreaterThan(0);
    expect(run.costUsd).toBeCloseTo(expected, 5);
  });
});
