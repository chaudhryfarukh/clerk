import { describe, expect, it } from "vitest";
import { Agent } from "../src/agent/loop.js";
import type { Clerk } from "../src/clerk.js";
import { ModelUnavailableError, type Message, type ModelClient } from "../src/model/client.js";
import { ScriptedModel } from "../src/model/scripted.js";
import {
  done,
  message,
  MURABBA_INVOICE,
  NOW,
  ReplayModel,
  resultOf,
  sample,
  testClerk,
  toolUse,
} from "./helpers.js";

/** Answers `calls` requests, then never answers again: the process "dies" mid-run. */
function dyingAfter(model: ModelClient, calls: number) {
  let n = 0;
  let died: () => void = () => undefined;
  const dead = new Promise<void>((resolve) => (died = resolve));
  const client: ModelClient = {
    model: model.model,
    standInFor: model.standInFor,
    createMessage(request, signal) {
      if (++n <= calls) return model.createMessage(request, signal);
      died();
      return new Promise<Message>(() => undefined);
    },
  };
  return { client, dead };
}

/** A second process working on the same database. */
function restartedAgent(clerk: Clerk, model: ModelClient): Agent {
  return new Agent({
    model,
    business: clerk.business,
    runs: clerk.runs,
    budget: clerk.config.budget,
    timeZone: clerk.config.timeZone,
    log: clerk.log,
    now: () => NOW,
  });
}

function toolSteps(clerk: Clerk, runId: string) {
  return clerk.runs
    .steps(runId)
    .filter((s) => s.kind === "tool")
    .map((s) => `${s.name}:${s.status}`);
}

describe("picking up a run after the process stopped", () => {
  it("answers a checkpointed turn from the ledger instead of paying twice", async () => {
    const { client, dead } = dyingAfter(
      new ReplayModel([
        message([toolUse("extract_invoice_fields", MURABBA_INVOICE)], "tool_use"),
        (req) =>
          message(
            [
              toolUse("schedule_payment", {
                invoice_id: resultOf(req).invoice_id,
                vendor_id: "V-1001",
                amount: 4830,
                currency: "SAR",
                pay_on: null,
              }),
            ],
            "tool_use",
          ),
      ]),
      2,
    );
    const clerk = testClerk({ model: client });
    const { run } = clerk.submit({ document: "invoice", sourceName: null, idempotencyKey: null });
    void clerk.agent.run(run.id);
    await dead;
    const [paid] = clerk.business.listPayments().filter((p) => p.runId === run.id);
    expect(paid).toBeDefined();

    const next = new ReplayModel([done("Paid.")]);
    const finished = await restartedAgent(clerk, next).run(run.id);

    expect(finished.status).toBe("completed");
    expect(clerk.business.listPayments().filter((p) => p.runId === run.id)).toHaveLength(1);
    expect(toolSteps(clerk, run.id)).toEqual([
      "extract_invoice_fields:ok",
      "schedule_payment:ok",
      "schedule_payment:replayed",
    ]);
    // The model sees the same result it would have seen without the crash.
    const [request] = next.requests;
    expect(resultOf({ system: "", tools: [], messages: request ?? [] })).toMatchObject({
      payment_id: paid?.id,
    });
  });

  it("keeps an approved payment approved when the process stops right after it", async () => {
    const clerk = testClerk();
    const { run } = clerk.submit({
      document: sample("invoice-02.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    expect((await clerk.agent.run(run.id)).status).toBe("awaiting_approval");

    const { client, dead } = dyingAfter(new ScriptedModel("claude-sonnet-5-5"), 0);
    clerk.claim(run.id);
    void restartedAgent(clerk, client).resume(run.id, {
      approved: true,
      reviewer: "maha.alharbi",
      note: null,
    });
    await dead;

    const finished = await restartedAgent(clerk, new ScriptedModel("claude-sonnet-5-5")).run(
      run.id,
    );
    expect(finished.status).toBe("completed");
    expect(finished.summary).toMatch(/approved by maha\.alharbi/);
    expect(
      clerk.business.listPayments().filter((p) => p.invoiceNumber === "CFS-INV-11872"),
    ).toMatchObject([{ approvedBy: "maha.alharbi" }]);
    expect(toolSteps(clerk, run.id).slice(-3)).toEqual([
      "schedule_payment:awaiting_approval",
      "schedule_payment:ok",
      "schedule_payment:replayed",
    ]);
  });

  it("forgets recorded results once the run ends", async () => {
    const clerk = testClerk();
    const { run } = clerk.submit({
      document: sample("invoice-01.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    await clerk.agent.run(run.id);
    const { n } = clerk.db
      .prepare("SELECT count(*) AS n FROM tool_executions WHERE run_id = ?")
      .get(run.id) as { n: number };
    expect(n).toBe(0);
  });
});

describe("tool_use ids", () => {
  it("are unique within a run even when another process continues it", async () => {
    const clerk = testClerk();
    const { run } = clerk.submit({
      document: sample("ticket-01-2fa.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    await clerk.agent.run(run.id);
    const ids = clerk.runs
      .steps(run.id)
      .filter((s) => s.kind === "model")
      .flatMap((s) => (s.output as { content: { type: string; id?: string }[] }).content)
      .filter((b) => b.type === "tool_use")
      .map((b) => b.id);
    expect(ids.length).toBeGreaterThan(3);
    expect(new Set(ids).size).toBe(ids.length);

    const again = testClerk();
    const second = again.submit({
      document: sample("ticket-01-2fa.txt"),
      sourceName: null,
      idempotencyKey: null,
    }).run;
    await again.agent.run(second.id);
    const secondIds = again.runs
      .steps(second.id)
      .filter((s) => s.kind === "model")
      .flatMap((s) => (s.output as { content: { type: string; id?: string }[] }).content)
      .filter((b) => b.type === "tool_use")
      .map((b) => b.id);
    // Deterministic, so traces of the same document compare equal.
    expect(secondIds).toEqual(ids);
  });

  it("refuses to replay a recorded result for a different tool", async () => {
    const model = new ReplayModel([
      message([toolUse("lookup_vendor", { name: "Al Murabba", tax_id: null }, "dup")], "tool_use"),
      message(
        [toolUse("lookup_customer", { email: "x@example.com", name: null }, "dup")],
        "tool_use",
      ),
    ]);
    const clerk = testClerk({ model });
    const { run } = clerk.submit({ document: "doc", sourceName: null, idempotencyKey: null });
    const failed = await clerk.agent.run(run.id);
    expect(failed).toMatchObject({ status: "failed", failureReason: "internal_error" });
    expect(failed.failureDetail).toMatch(/tool_use id dup was already used for lookup_vendor/);
  });
});

describe("retrying failed runs", () => {
  it("continues an interrupted run from its checkpoint", async () => {
    const { client, dead } = dyingAfter(new ScriptedModel("claude-sonnet-5-5"), 3);
    const clerk = testClerk({ model: client });
    const { run } = clerk.submit({
      document: sample("invoice-01.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    void clerk.agent.run(run.id);
    await dead;

    // What `clerk serve` does on start-up with runs a previous process left behind.
    expect(clerk.runs.failInterrupted()).toBe(1);
    expect(clerk.runs.mustGet(run.id)).toMatchObject({
      status: "failed",
      failureReason: "interrupted",
      retryable: true,
    });

    clerk.claimRetry(run.id);
    const finished = await restartedAgent(clerk, new ScriptedModel("claude-sonnet-5-5")).run(
      run.id,
    );
    expect(finished).toMatchObject({ status: "completed", failureReason: null, retryable: false });
    expect(finished.modelCalls).toBe(5);
    expect(clerk.business.findPayment("V-1001", "AMS-2026-0587")).toBeDefined();
  });

  it("keeps a run whose model stayed unavailable and continues it later", async () => {
    const scripted = new ScriptedModel("claude-sonnet-5-5");
    let calls = 0;
    // What reaches the loop once the SDK has used up its own retries on a 529.
    const overloadedOnThirdCall: ModelClient = {
      model: scripted.model,
      standInFor: scripted.standInFor,
      createMessage: (req, signal) =>
        ++calls === 3
          ? Promise.reject(new ModelUnavailableError("529 Overloaded"))
          : scripted.createMessage(req, signal),
    };
    const clerk = testClerk({ model: overloadedOnThirdCall });
    const { run } = clerk.submit({
      document: sample("invoice-03.txt"),
      sourceName: null,
      idempotencyKey: null,
    });

    const failed = await clerk.agent.run(run.id);
    expect(failed).toMatchObject({
      status: "failed",
      failureReason: "model_unavailable",
      failureDetail: "529 Overloaded",
      retryable: true,
      modelCalls: 2,
    });

    clerk.claimRetry(run.id);
    const finished = await clerk.agent.run(run.id);
    expect(finished).toMatchObject({ status: "completed", modelCalls: 5 });
    expect(clerk.business.findPayment("V-1004", "HBF-30418")).toBeDefined();
  });

  it("refuses runs that finished or failed for good", async () => {
    const clerk = testClerk({ env: { CLERK_MAX_STEPS: "1" } });
    const submit = (name: string) =>
      clerk.submit({ document: sample(name), sourceName: null, idempotencyKey: null }).run;

    const budget = await clerk.agent.run(submit("invoice-01.txt").id);
    expect(budget).toMatchObject({ failureReason: "step_budget", retryable: false });
    expect(() => {
      clerk.claimRetry(budget.id);
    }).toThrow(/failed with step_budget, which cannot be retried/);

    const fresh = testClerk();
    const { run } = fresh.submit({
      document: sample("other-01-newsletter.txt"),
      sourceName: null,
      idempotencyKey: null,
    });
    const completed = await fresh.agent.run(run.id);
    expect(completed.status).toBe("completed");
    expect(() => {
      fresh.claimRetry(completed.id);
    }).toThrow(/is completed; only failed runs can be retried/);
    expect(() => {
      clerk.claimRetry("run_nope");
    }).toThrow(/not found/);
  });
});
