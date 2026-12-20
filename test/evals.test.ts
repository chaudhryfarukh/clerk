import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { formatResults } from "../src/evals/score.js";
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
});
