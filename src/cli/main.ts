#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { buildServer } from "../api/server.js";
import { expiry } from "../agent/tools.js";
import { createClerk, type Clerk } from "../clerk.js";
import { addDays, isIsoDate, startOfDay } from "../domain/calendar.js";
import { loadConfig } from "../config.js";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "../errors.js";
import { ROLES, type Reviewer, type Role } from "../store/reviewers.js";
import type { Run, RunStatus } from "../store/runs.js";
import { toOtlp } from "../otel.js";
import { formatBatch, runBatch } from "./batch.js";
import { formatTrace } from "./trace.js";

const USAGE = `usage: clerk <command> [options]

commands:
  process <file> [--json]                    triage one document
  batch <file|dir>... [--concurrency <n>]    triage many documents as one batch
  trace <runId> [--json | --otel]            print a run's trace; --otel as OTLP/JSON
  runs [--status <s>] [--type <t>] [--batch <id>]
       [--from <date>] [--to <date>] [--limit <n>]
                                             list recent runs; dates are days in CLERK_TIMEZONE
  approve <runId> [--note <text>]            needs CLERK_REVIEWER_TOKEN
  reject <runId> --reason <text>             needs CLERK_REVIEWER_TOKEN
  retry <runId>                              continue a run that failed part-way
  expire                                     reject runs past CLERK_APPROVAL_TTL_HOURS
  reviewers list
  reviewers add <name> [--role admin]        prints the new token once
  reviewers rotate <name>                    replaces the token and prints the new one
  reviewers disable <name>
  serve                                      start the API and dashboard

Configuration comes from the environment or a .env file (see .env.example).`;

class UsageError extends Error {}

const color = process.stdout.isTTY && !process.env.NO_COLOR;

function printTrace(clerk: Clerk, runId: string, json: boolean, otel = false): void {
  const run = clerk.runs.get(runId);
  if (!run) throw new NotFoundError(`run ${runId} not found`);
  const steps = clerk.runs.steps(runId);
  if (otel) {
    console.log(JSON.stringify(toOtlp(run, steps), null, 2));
    return;
  }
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
  clerk.webhooks?.start(5_000);
  // A minute is fine-grained enough for a window measured in hours.
  const expiring = setInterval(() => runner.expireApprovals(), 60_000);
  expiring.unref();

  const shutdown = async (signal: string) => {
    clerk.log.info({ signal }, "shutting down");
    clearInterval(expiring);
    await app.close();
    await runner.drain(15_000);
    await clerk.otlp?.flush();
    await clerk.webhooks?.stop();
    clerk.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
}

function reviewers(
  clerk: Clerk,
  sub: string | undefined,
  name: string | undefined,
  values: Options,
): number {
  if (sub === "list") {
    for (const r of clerk.reviewers.list()) {
      const state = r.disabledAt ? `disabled ${r.disabledAt.slice(0, 10)}` : "active";
      console.log([r.name.padEnd(24), r.role.padEnd(9), state].join("  "));
    }
    return 0;
  }
  if (!name) throw new UsageError(`reviewers ${sub ?? ""} needs a name`);
  switch (sub) {
    case "add": {
      const role = values.role ?? "reviewer";
      if (!isRole(role)) throw new UsageError(`--role must be one of ${ROLES.join(", ")}`);
      const { reviewer, token } = clerk.reviewers.create(name, role);
      console.error(`created ${reviewer.role} ${reviewer.name}; this token is shown only once:`);
      console.log(token);
      return 0;
    }
    case "rotate":
      console.error(`new token for ${name}; the old one no longer works:`);
      console.log(clerk.reviewers.rotate(name));
      return 0;
    case "disable":
      clerk.reviewers.disable(name);
      console.error(`disabled ${name}`);
      return 0;
    default:
      throw new UsageError(`unknown reviewers command "${sub ?? ""}"`);
  }
}

// The CLI opens the database directly, so this establishes who is acting rather than
// guarding anything: whoever can run it can also read the file. The API is the boundary.
// The token comes from the environment, not a flag, to keep it out of shell history.
function reviewerFromEnv(clerk: Clerk): Reviewer {
  const token = process.env.CLERK_REVIEWER_TOKEN;
  if (!token) throw new InvalidInputError("set CLERK_REVIEWER_TOKEN to your reviewer token");
  const reviewer = clerk.reviewers.authenticate(token);
  if (!reviewer)
    throw new InvalidInputError("CLERK_REVIEWER_TOKEN is not an active reviewer token");
  return reviewer;
}

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

async function run(clerk: Clerk, positionals: string[], values: Options): Promise<number> {
  const [command, arg, extra] = positionals;
  if (!command) throw new UsageError("missing command");
  switch (command) {
    case "batch": {
      const paths = positionals.slice(1);
      if (paths.length === 0) throw new UsageError("batch needs files or directories");
      const concurrency = Number(values.concurrency ?? clerk.config.maxConcurrentRuns);
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64)
        throw new UsageError("--concurrency must be an integer from 1 to 64");
      const progress = (r: Run, done: number, total: number) => {
        const count = `[${String(done).padStart(String(total).length)}/${String(total)}]`;
        const type = (r.documentType ?? "-").padEnd(14);
        console.log([count, r.id, r.status.padEnd(17), type, r.sourceName ?? ""].join("  "));
      };
      const result = await runBatch(clerk, paths, {
        concurrency,
        requestedBy: process.env.CLERK_REVIEWER_TOKEN ? reviewerFromEnv(clerk) : null,
        onFinished: values.json ? undefined : progress,
      });
      if (values.json) {
        const { batch, summary, runs } = result;
        console.log(JSON.stringify({ batch, summary, runs }, null, 2));
      } else {
        console.log(`\n${formatBatch(result, concurrency, clerk.model.standInFor ?? null)}`);
      }
      return result.summary.statuses.failed > 0 ? 1 : 0;
    }
    case "process": {
      if (!arg) throw new UsageError("process needs a file path");
      const document = readFileSync(arg, "utf8");
      const { run } = clerk.submit({
        document,
        sourceName: basename(arg),
        idempotencyKey: null,
        // Optional here: a document can come in without a person behind it.
        requestedBy: process.env.CLERK_REVIEWER_TOKEN ? reviewerFromEnv(clerk) : null,
      });
      const result = await clerk.agent.run(run.id);
      printTrace(clerk, result.id, values.json);
      return result.status === "failed" ? 1 : 0;
    }
    case "trace":
      if (!arg) throw new UsageError("trace needs a run id");
      printTrace(clerk, arg, values.json, values.otel);
      return 0;
    case "runs": {
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1)
        throw new UsageError("--limit must be a positive integer");
      for (const date of [values.from, values.to]) {
        if (date !== undefined && !isIsoDate(date))
          throw new UsageError("--from and --to take a date in YYYY-MM-DD form");
      }
      const tz = clerk.config.timeZone;
      const filter = {
        status: values.status as RunStatus | undefined,
        batchId: values.batch,
        documentType: values.type,
        createdFrom: values.from ? startOfDay(values.from, tz) : undefined,
        createdBefore: values.to ? startOfDay(addDays(values.to, 1), tz) : undefined,
      };
      for (const r of clerk.runs.list({ ...filter, limit })) {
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
      if (command === "reject" && !values.reason) throw new UsageError("--reason is required");
      const reviewer = reviewerFromEnv(clerk);
      clerk.claim(arg, { reviewer, approved: command === "approve" });
      const result = await clerk.agent.resume(arg, {
        approved: command === "approve",
        reviewer: reviewer.name,
        reviewerId: reviewer.id,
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
    case "expire": {
      const ttl = clerk.config.approvalTtlMs;
      if (ttl === null) {
        console.log("approvals never expire (CLERK_APPROVAL_TTL_HOURS=0)");
        return 0;
      }
      const expired = clerk.claimExpired();
      for (const runId of expired) {
        const result = await clerk.agent.resume(runId, expiry(ttl));
        console.log([result.id, result.status].join("  "));
      }
      if (expired.length === 0) console.log("no approvals past their deadline");
      return 0;
    }
    case "reviewers":
      return reviewers(clerk, arg, extra, values);
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

const OPTIONS = {
  json: { type: "boolean", default: false },
  otel: { type: "boolean", default: false },
  status: { type: "string" },
  limit: { type: "string", default: "20" },
  note: { type: "string" },
  reason: { type: "string" },
  role: { type: "string" },
  concurrency: { type: "string" },
  batch: { type: "string" },
  type: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const;

type Options = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [command] = positionals;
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
    return await run(clerk, positionals, values);
  } finally {
    // One attempt at whatever this command enqueued; retries are left to `clerk serve`.
    await clerk.webhooks?.deliverDue();
    await clerk.otlp?.flush();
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
    } else if (
      err instanceof NotFoundError ||
      err instanceof ConflictError ||
      err instanceof InvalidInputError ||
      err instanceof ForbiddenError
    ) {
      console.error(err.message);
      process.exitCode = 1;
    } else {
      console.error(err);
      process.exitCode = 1;
    }
  },
);
