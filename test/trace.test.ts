import { describe, expect, it } from "vitest";
import { formatTrace } from "../src/cli/trace.js";
import { sample, testClerk } from "./helpers.js";

describe("formatTrace", () => {
  it("prints steps, policy holds and the next command for a paused run", async () => {
    const clerk = testClerk();
    const { run } = clerk.submit({
      document: sample("invoice-04-ar.txt"),
      sourceName: "invoice-04-ar.txt",
      idempotencyKey: null,
    });
    const paused = await clerk.agent.run(run.id);
    const out = formatTrace(paused, clerk.runs.steps(run.id), { color: false, width: 200 });

    expect(out).toContain(`${run.id}  invoice-04-ar.txt`);
    expect(out).toMatch(/status awaiting_approval {2}type invoice {2}model scripted/);
    expect(out).toMatch(/ {2}8 {2}tool {6}schedule_payment +awaiting_approval/);
    expect(out).toContain(
      "policy  require_approval payment.amount_threshold: SAR 78,200.00 is above the SAR 50,000.00 approval threshold",
    );
    expect(out).toContain(`clerk approve ${run.id} --reviewer <you>`);
    expect(out).toMatch(/est\. cost \$0\.\d{4} at claude-sonnet-5-5 prices/);
    // Scripted model calls show no latency; tool calls show measured time.
    expect(out).toMatch(/ {2}1 {2}model {5}scripted +tool_use +— /);
    expect(out).toMatch(/ {2}2 {2}tool {6}classify_document +ok +(<0\.1|\d+\.\d) ms/);
    expect(out).not.toContain("\u001b[");
  });

  it("shows the failure reason for a failed run", () => {
    const clerk = testClerk();
    const { run } = clerk.submit({ document: "x", sourceName: null, idempotencyKey: null });
    clerk.runs.finish(
      run.id,
      { status: "failed", reason: "timeout", detail: "exceeded 50 ms" },
      50,
    );
    const out = formatTrace(clerk.runs.mustGet(run.id), [], { color: true });
    expect(out).toContain("timeout: exceeded 50 ms");
    expect(out).toContain("\u001b[");
  });
});
