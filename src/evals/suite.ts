import { readFileSync } from "node:fs";
import { pino } from "pino";
import { z } from "zod";
import { createClerk } from "../clerk.js";
import type { Config } from "../config.js";
import type { ModelClient } from "../model/client.js";
import { EvalCase, scoreRun, type CaseResult } from "./score.js";

const ROOT = new URL("../../", import.meta.url);

export function loadCases(): EvalCase[] {
  const raw: unknown = JSON.parse(readFileSync(new URL("evals/cases.json", ROOT), "utf8"));
  return z.array(EvalCase).parse(raw);
}

/** Runs each case against a fresh in-memory database so cases cannot affect each other. */
export async function runEvals(
  config: Config,
  cases: EvalCase[],
  options: {
    overrides?: { model?: ModelClient; now?: () => Date };
    onResult?: (result: CaseResult) => void;
  } = {},
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const evalCase of cases) {
    const clerk = createClerk(
      { ...config, dbPath: ":memory:" },
      { log: pino({ level: "silent" }), ...options.overrides },
    );
    try {
      const document = readFileSync(new URL(evalCase.file, ROOT), "utf8");
      const { run } = clerk.submit({ document, sourceName: evalCase.file, idempotencyKey: null });
      const finished = await clerk.agent.run(run.id);
      const result = scoreRun(evalCase, finished, clerk.runs.steps(run.id), clerk.business);
      results.push(result);
      options.onResult?.(result);
    } finally {
      clerk.close();
    }
  }
  return results;
}
