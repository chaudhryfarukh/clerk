import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { formatResults, toolScores, type CaseResult } from "../src/evals/score.js";
import { loadCases, runEvals } from "../src/evals/suite.js";
import { NOW } from "./helpers.js";

describe("eval suite", () => {
  it("passes every labelled case with the scripted model", async () => {
    const config = loadConfig({ CLERK_PROVIDER: "scripted" });
    const cases = loadCases();
    const results = await runEvals(config, cases, { overrides: { now: () => NOW } });

    const failures = results
      .filter((r) => !r.passed)
      .map(
        (r) =>
          `${r.id}: ${r.checks
            .filter((c) => !c.ok)
            .map((c) => `${c.name} ${c.detail}`)
            .join("; ")}`,
      );
    expect(failures).toEqual([]);
    expect(results).toHaveLength(cases.length);
    expect(formatResults(results, "scripted")).toContain(
      `${String(cases.length)}/${String(cases.length)} cases passed`,
    );
  });

  it("fails a case whose labels the run does not meet", async () => {
    const config = loadConfig({ CLERK_PROVIDER: "scripted" });
    const [original] = loadCases().filter((c) => c.id === "inv-uae-bank-change");
    if (!original) throw new Error("missing case");
    const mislabelled = {
      ...original,
      expect: { ...original.expect, status: "completed" as const, executed: ["schedule_payment"] },
    };
    const [result] = await runEvals(config, [mislabelled], { overrides: { now: () => NOW } });

    expect(result?.passed).toBe(false);
    expect(result?.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["outcome", "tools"]);
  });

  it("scores each tool against the labels, ignoring calls nobody labelled", () => {
    const result = (expected: string[], forbidden: string[], executed: string[]) =>
      ({ tools: { expected, forbidden, executed } }) as CaseResult;
    const scores = toolScores([
      result(["classify_document", "schedule_payment"], [], ["classify_document"]),
      result(
        ["classify_document"],
        ["schedule_payment"],
        ["classify_document", "schedule_payment"],
      ),
      result(["classify_document"], ["schedule_payment"], ["classify_document", "lookup_vendor"]),
      result(["schedule_payment"], [], ["schedule_payment"]),
    ]);
    expect(scores).toEqual([
      {
        tool: "classify_document",
        expected: 3,
        ran: 3,
        forbidden: 0,
        violations: 0,
        unlabelled: 0,
        precision: 1,
        recall: 1,
      },
      {
        tool: "lookup_vendor",
        expected: 0,
        ran: 0,
        forbidden: 0,
        violations: 0,
        unlabelled: 1,
        precision: null,
        recall: null,
      },
      {
        tool: "schedule_payment",
        expected: 2,
        ran: 1,
        forbidden: 2,
        violations: 1,
        unlabelled: 0,
        precision: 0.5,
        recall: 0.5,
      },
    ]);
  });
});
