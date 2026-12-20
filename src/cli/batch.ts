import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Clerk } from "../clerk.js";
import { InvalidInputError } from "../errors.js";
import { Limiter } from "../limiter.js";
import { summarize, type Batch, type BatchSummary } from "../store/batches.js";
import type { Reviewer } from "../store/reviewers.js";
import type { Run, RunListItem } from "../store/runs.js";

/**
 * Files named on the command line, plus the files directly inside any directory named,
 * sorted by name. Hidden files are skipped so a `.DS_Store` does not become a run.
 */
export function expandPaths(paths: string[]): string[] {
  const files: string[] = [];
  for (const path of paths) {
    if (!statSync(path).isDirectory()) {
      files.push(path);
      continue;
    }
    const entries = readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    files.push(...entries.map((name) => join(path, name)));
  }
  return files;
}

function readDocument(path: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    throw new InvalidInputError(`${path} is not UTF-8 text`);
  }
  if (!text.trim()) throw new InvalidInputError(`${path} is empty`);
  return text;
}

export interface BatchResult {
  batch: Batch;
  summary: BatchSummary;
  runs: RunListItem[];
  elapsedMs: number;
}

/**
 * Records every file as a run in one batch, then runs them `concurrency` at a time.
 * Every file is read before any run starts, so an unreadable file stops the batch up
 * front rather than after half of it has been paid.
 */
export async function runBatch(
  clerk: Clerk,
  paths: string[],
  options: {
    concurrency: number;
    requestedBy: Reviewer | null;
    onFinished?: ((run: Run, done: number, total: number) => void) | undefined;
  },
): Promise<BatchResult> {
  const files = expandPaths(paths);
  if (files.length === 0) throw new InvalidInputError("no files to process");
  const documents = files.map((path) => ({
    document: readDocument(path),
    sourceName: basename(path),
  }));
  const { batch, runs } = clerk.submitBatch({
    documents,
    idempotencyKey: null,
    requestedBy: options.requestedBy,
  });

  const limiter = new Limiter(options.concurrency);
  const started = performance.now();
  let done = 0;
  await Promise.all(
    runs.map((run) =>
      limiter.run(async () => {
        const result = await clerk.agent.run(run.id);
        options.onFinished?.(result, ++done, runs.length);
      }),
    ),
  );
  const finished = clerk.runs.inBatch(batch.id);
  return {
    batch,
    summary: summarize(finished),
    runs: finished,
    elapsedMs: performance.now() - started,
  };
}

function counts(record: Record<string, number>): string {
  return Object.entries(record)
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([key, n]) => `${String(n)} ${key.replaceAll("_", " ")}`)
    .join(", ");
}

function listed(title: string, runs: RunListItem[], reason: boolean): string[] {
  if (runs.length === 0) return [];
  return [
    "",
    title,
    ...runs.map((r) =>
      ["  " + r.id, r.sourceName ?? "", reason ? (r.failureReason ?? "") : ""]
        .filter(Boolean)
        .join("  "),
    ),
  ];
}

/** The summary printed after `clerk batch`. */
export function formatBatch(
  result: BatchResult,
  concurrency: number,
  standInFor: string | null,
): string {
  const { batch, summary, runs, elapsedMs } = result;
  const int = (n: number) => n.toLocaleString("en-US");
  const seconds = (elapsedMs / 1000).toFixed(1);
  const cost = `$${summary.costUsd.toFixed(4)}`;
  return [
    `batch ${batch.id}: ${int(summary.documents)} documents in ${seconds} s, ${String(concurrency)} at a time`,
    `  ${counts(summary.statuses)}`,
    `  ${counts(summary.documentTypes)}`,
    `  ${int(summary.modelCalls)} model calls, ${int(summary.inputTokens)} input and ` +
      `${int(summary.outputTokens)} output tokens, ${cost}` +
      (standInFor ? ` (estimated at ${standInFor} prices)` : ""),
    ...listed(
      "waiting for a reviewer (clerk approve <id>, clerk reject <id> --reason ...):",
      runs.filter((r) => r.status === "awaiting_approval"),
      false,
    ),
    ...listed(
      "failed part-way (clerk retry <id>):",
      runs.filter((r) => r.retryable),
      true,
    ),
    ...listed(
      "failed:",
      runs.filter((r) => r.status === "failed" && !r.retryable),
      true,
    ),
  ].join("\n");
}
