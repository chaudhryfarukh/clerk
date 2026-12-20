import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { formatResults, toolScores } from "./score.js";
import { loadCases, runEvals } from "./suite.js";

const { values } = parseArgs({
  options: { json: { type: "boolean", default: false }, case: { type: "string" } },
});
try {
  process.loadEnvFile();
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
}

const config = loadConfig();
const cases = loadCases().filter((c) => !values.case || c.id === values.case);
if (cases.length === 0) {
  console.error(`no case named ${values.case ?? ""}`);
  process.exit(2);
}
const model =
  config.provider === "anthropic" ? config.model : `scripted, priced as ${config.model}`;
console.error(`running ${String(cases.length)} cases against ${model}`);

const results = await runEvals(config, cases, {
  onResult: (r) => {
    console.error(`  ${r.passed ? "pass" : "FAIL"}  ${r.id}`);
  },
});
console.log(
  values.json
    ? JSON.stringify({ cases: results, tools: toolScores(results) }, null, 2)
    : formatResults(results, model),
);
process.exitCode = results.every((r) => r.passed) ? 0 : 1;
