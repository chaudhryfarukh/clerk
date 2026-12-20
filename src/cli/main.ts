#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { buildServer } from "../api/server.js";
import { createClerk, type Clerk } from "../clerk.js";
import { loadConfig } from "../config.js";
import { ConflictError, NotFoundError } from "../errors.js";
import type { RunStatus } from "../store/runs.js";
import { formatTrace } from "./trace.js";

const USAGE = `usage: clerk <command> [options]

commands:
  process <file> [--json]                    triage one document
  trace <runId> [--json]                     print a run's step-by-step trace
  runs [--status <status>] [--limit <n>]     list recent runs
  approve <runId> --reviewer <name> [--note <text>]
  reject <runId> --reviewer <name> --reason <text>
  retry <runId>                              continue a run that failed part-way
  serve                                      start the API and dashboard

Configuration comes from the environment or a .env file (see .env.example).`;

class UsageError extends Error {}

const color = process.stdout.isTTY && !process.env.NO_COLOR;

function printTrace(clerk: Clerk, runId: string, json: boolean): void {
  const run = clerk.runs.get(runId);
  if (!run) throw new NotFoundError(`run ${runId} not found`);
  const steps = clerk.runs.steps(runId);
  console.log(
    json
      ? JSON.stringify({ run, steps }, null, 2)
      : formatTrace(run, steps, { color, width: process.stdout.columns }),
  );
}

async function serve(clerk: Clerk): Promise<void> {
  const interrupted = clerk.runs.failInterrupted();
  if (interrupted > 0) clerk.log.warn({ runs: interrupted }, "marked interrupted runs as failed");
  const { app, runner } = buildServer(clerk);
  await app.listen({ host: clerk.config.host, port: clerk.config.port });

  const shutdown = async (signal: string) => {
    clerk.log.info({ signal }, "shutting down");
    await app.close();
    await runner.drain(15_000);
    clerk.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
}

async function run(clerk: Clerk, command: string, arg: string | undefined, values: Options) {
  switch (command) {
    case "process": {
      if (!arg) throw new UsageError("process needs a file path");
      const document = readFileSync(arg, "utf8");
      const { run } = clerk.submit({ document, sourceName: basename(arg), idempotencyKey: null });
      const result = await clerk.agent.run(run.id);
      printTrace(clerk, result.id, values.json);
      return result.status === "failed" ? 1 : 0;
    }
    case "trace":
      if (!arg) throw new UsageError("trace needs a run id");
      printTrace(clerk, arg, values.json);
      return 0;
    case "runs": {
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1)
        throw new UsageError("--limit must be a positive integer");
      for (const r of clerk.runs.list({ status: values.status as RunStatus | undefined, limit })) {
        const flags = [
          r.blockedCalls ? `${String(r.blockedCalls)} blocked` : "",
          r.approvedCalls ? `${String(r.approvedCalls)} approved` : "",
          r.rejectedCalls ? `${String(r.rejectedCalls)} rejected` : "",
        ].filter(Boolean);
        const columns = [r.id, r.status.padEnd(17), (r.documentType ?? "-").padEnd(14)];
        console.log([...columns, r.sourceName ?? "", ...flags].join("  "));
      }
      return 0;
    }
    case "approve":
    case "reject": {
      if (!arg) throw new UsageError(`${command} needs a run id`);
      if (!values.reviewer) throw new UsageError("--reviewer is required");
      if (command === "reject" && !values.reason) throw new UsageError("--reason is required");
      clerk.claim(arg);
      const result = await clerk.agent.resume(arg, {
        approved: command === "approve",
        reviewer: values.reviewer,
        note: (command === "approve" ? values.note : values.reason) ?? null,
      });
      printTrace(clerk, result.id, values.json);
      return result.status === "failed" ? 1 : 0;
    }
    case "retry": {
      if (!arg) throw new UsageError("retry needs a run id");
      clerk.claimRetry(arg);
      const result = await clerk.agent.run(arg);
      printTrace(clerk, result.id, values.json);
      return result.status === "failed" ? 1 : 0;
    }
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

const OPTIONS = {
  json: { type: "boolean", default: false },
  status: { type: "string" },
  limit: { type: "string", default: "20" },
  reviewer: { type: "string" },
  note: { type: "string" },
  reason: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const;

type Options = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [command, arg] = positionals;
  if (!command || values.help) {
    console.log(USAGE);
    return command ? 0 : 2;
  }

  try {
    process.loadEnvFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // Request-level logs belong to the server; one-off commands only need warnings.
  const env = { ...process.env };
  if (command !== "serve") env.LOG_LEVEL ??= "warn";
  const clerk = createClerk(loadConfig(env));
  if (command === "serve") {
    await serve(clerk);
    return 0;
  }
  try {
    return await run(clerk, command, arg, values);
  } finally {
    clerk.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`);
      process.exitCode = 2;
    } else if (err instanceof NotFoundError || err instanceof ConflictError) {
      console.error(err.message);
      process.exitCode = 1;
    } else {
      console.error(err);
      process.exitCode = 1;
    }
  },
);
