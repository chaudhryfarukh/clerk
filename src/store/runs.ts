import { createHash } from "node:crypto";
import { redact, redactText } from "../domain/redact.js";
import type { Db } from "./db.js";

export type RunStatus = "running" | "awaiting_approval" | "completed" | "failed";

export interface Run {
  id: string;
  status: RunStatus;
  sourceName: string | null;
  documentSha256: string;
  documentPreview: string;
  idempotencyKey: string | null;
  model: string;
  /** The Claude model a stand-in imitated; costs are estimated at its prices. */
  standInFor: string | null;
  documentType: string | null;
  summary: string | null;
  failureReason: string | null;
  failureDetail: string | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  activeMs: number;
  /** Failed, but with a saved conversation that `retry` can continue from. */
  retryable: boolean;
  /** The reviewer who submitted the document, when it came in with a reviewer token. */
  requester: { id: string; name: string } | null;
  /** When the run last paused for approval. */
  pausedAt: string | null;
  batchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunFilter {
  status?: RunStatus | undefined;
  batchId?: string | undefined;
  /** A document type, or "unclassified" for runs that have not classified theirs. */
  documentType?: string | undefined;
  createdFrom?: Date | undefined;
  createdBefore?: Date | undefined;
}

export interface RunListItem extends Run {
  blockedCalls: number;
  approvedCalls: number;
  rejectedCalls: number;
}

export type StepKind = "model" | "tool" | "approval";

export interface StepInput {
  kind: StepKind;
  name: string;
  status: string;
  input: unknown;
  output: unknown;
  policy?: unknown;
  latencyMs: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number | null;
  };
  startedAt: Date;
}

/** A tool call's result as it was sent to the model. */
export interface RecordedExecution {
  tool: string;
  content: string;
  isError: boolean;
}

export interface Step {
  seq: number;
  kind: StepKind;
  name: string;
  status: string;
  input: unknown;
  output: unknown;
  policy: unknown;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  startedAt: string;
}

type Row = Record<string, unknown>;

function toRun(r: Row): Run {
  return {
    id: r.id as string,
    status: r.status as RunStatus,
    sourceName: r.source_name as string | null,
    documentSha256: r.document_sha256 as string,
    documentPreview: r.document_preview as string,
    idempotencyKey: r.idempotency_key as string | null,
    model: r.model as string,
    standInFor: r.stand_in_for as string | null,
    documentType: r.document_type as string | null,
    summary: r.summary as string | null,
    failureReason: r.failure_reason as string | null,
    failureDetail: r.failure_detail as string | null,
    modelCalls: r.model_calls as number,
    inputTokens: r.input_tokens as number,
    outputTokens: r.output_tokens as number,
    cacheReadTokens: r.cache_read_tokens as number,
    cacheWriteTokens: r.cache_write_tokens as number,
    costUsd: r.cost_usd as number,
    activeMs: r.active_ms as number,
    retryable: r.status === "failed" && r.state !== null,
    requester:
      r.requested_by === null
        ? null
        : { id: r.requested_by as string, name: r.requester_name as string },
    pausedAt: r.paused_at as string | null,
    batchId: r.batch_id as string | null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toStep(r: Row): Step {
  return {
    seq: r.seq as number,
    kind: r.kind as StepKind,
    name: r.name as string,
    status: r.status as string,
    input: JSON.parse(r.input as string),
    output: JSON.parse(r.output as string),
    policy: r.policy === null ? null : JSON.parse(r.policy as string),
    latencyMs: r.latency_ms as number,
    inputTokens: r.input_tokens as number | null,
    outputTokens: r.output_tokens as number | null,
    cacheReadTokens: r.cache_read_tokens as number | null,
    cacheWriteTokens: r.cache_write_tokens as number | null,
    costUsd: r.cost_usd as number | null,
    startedAt: r.started_at as string,
  };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const PREVIEW_CHARS = 4000;

const SELECT_RUNS = `SELECT r.*, rv.name AS requester_name
  FROM runs r LEFT JOIN reviewers rv ON rv.id = r.requested_by`;

/**
 * Runs and their traces. Everything written to trace columns is redacted. The `state`
 * column is the exception: it holds the raw conversation, checkpointed after every model
 * turn, so a paused or interrupted run can continue exactly where it stopped. It is
 * cleared as soon as the run ends.
 */
export class RunStore {
  constructor(private readonly db: Db) {}

  create(params: {
    id: string;
    document: string;
    sourceName: string | null;
    idempotencyKey: string | null;
    model: string;
    standInFor: string | null;
    requestedBy?: string | null;
    batchId?: string | null;
    state: unknown;
  }): Run {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, status, source_name, document_sha256, document_preview, idempotency_key,
           model, stand_in_for, requested_by, batch_id, state, created_at, updated_at)
         VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.sourceName,
        sha256(params.document),
        redactText(params.document.slice(0, PREVIEW_CHARS)),
        params.idempotencyKey,
        params.model,
        params.standInFor,
        params.requestedBy ?? null,
        params.batchId ?? null,
        JSON.stringify(params.state),
        now,
        now,
      );
    return this.mustGet(params.id);
  }

  get(id: string): Run | undefined {
    const row = this.db.prepare(`${SELECT_RUNS} WHERE r.id = ?`).get(id) as Row | undefined;
    return row && toRun(row);
  }

  mustGet(id: string): Run {
    const run = this.get(id);
    if (!run) throw new Error(`run ${id} not found`);
    return run;
  }

  findByIdempotencyKey(key: string): Run | undefined {
    const row = this.db.prepare(`${SELECT_RUNS} WHERE r.idempotency_key = ?`).get(key) as
      Row | undefined;
    return row && toRun(row);
  }

  /** Newest first, with counts of calls the policy blocked or a reviewer decided on. */
  list(params: RunFilter & { limit: number }): RunListItem[] {
    return this.select(
      `(@status IS NULL OR r.status = @status)
       AND (@batch IS NULL OR r.batch_id = @batch)
       AND (@type IS NULL OR coalesce(r.document_type, 'unclassified') = @type)
       AND (@from IS NULL OR r.created_at >= @from)
       AND (@before IS NULL OR r.created_at < @before)`,
      "r.created_at DESC, r.id DESC",
      {
        status: params.status ?? null,
        batch: params.batchId ?? null,
        type: params.documentType ?? null,
        from: params.createdFrom?.toISOString() ?? null,
        before: params.createdBefore?.toISOString() ?? null,
        limit: params.limit,
      },
    );
  }

  /** A batch's runs in the order their documents were submitted. */
  inBatch(batchId: string): RunListItem[] {
    // rowid follows insertion order; ids and timestamps can tie within one transaction.
    return this.select("r.batch_id = @batch", "r.rowid", { batch: batchId, limit: -1 });
  }

  private select(where: string, order: string, params: Record<string, unknown>): RunListItem[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, rv.name AS requester_name,
           (SELECT count(*) FROM trace_steps s
             WHERE s.run_id = r.id AND s.kind = 'tool' AND s.status = 'blocked') AS blocked_calls,
           (SELECT count(*) FROM trace_steps s
             WHERE s.run_id = r.id AND s.kind = 'tool' AND s.status = 'ok'
               AND json_extract(s.policy, '$.approval.approved') = 1) AS approved_calls,
           (SELECT count(*) FROM trace_steps s
             WHERE s.run_id = r.id AND s.kind = 'tool' AND s.status = 'rejected') AS rejected_calls
         FROM runs r LEFT JOIN reviewers rv ON rv.id = r.requested_by
         WHERE ${where}
         ORDER BY ${order}
         LIMIT @limit`,
      )
      .all(params) as Row[];
    return rows.map((r) => ({
      ...toRun(r),
      blockedCalls: r.blocked_calls as number,
      approvedCalls: r.approved_calls as number,
      rejectedCalls: r.rejected_calls as number,
    }));
  }

  loadState(id: string): unknown {
    const row = this.db.prepare("SELECT state FROM runs WHERE id = ?").get(id) as
      { state: string | null } | undefined;
    if (!row?.state) throw new Error(`run ${id} has no resumable state`);
    return JSON.parse(row.state);
  }

  appendStep(runId: string, step: StepInput): number {
    return this.db.transaction(() => {
      const { next } = this.db
        .prepare("SELECT coalesce(max(seq), 0) + 1 AS next FROM trace_steps WHERE run_id = ?")
        .get(runId) as { next: number };
      this.db
        .prepare(
          `INSERT INTO trace_steps (run_id, seq, kind, name, status, input, output, policy, latency_ms,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          next,
          step.kind,
          step.name,
          step.status,
          JSON.stringify(redact(step.input) ?? null),
          JSON.stringify(redact(step.output) ?? null),
          step.policy === undefined ? null : JSON.stringify(redact(step.policy)),
          Math.round(step.latencyMs * 100) / 100,
          step.usage?.inputTokens ?? null,
          step.usage?.outputTokens ?? null,
          step.usage?.cacheReadTokens ?? null,
          step.usage?.cacheWriteTokens ?? null,
          step.usage?.costUsd ?? null,
          step.startedAt.toISOString(),
        );
      if (step.usage) {
        this.db
          .prepare(
            `UPDATE runs SET model_calls = model_calls + 1, input_tokens = input_tokens + ?,
               output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
               cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            step.usage.inputTokens,
            step.usage.outputTokens,
            step.usage.cacheReadTokens,
            step.usage.cacheWriteTokens,
            step.usage.costUsd ?? 0,
            new Date().toISOString(),
            runId,
          );
      }
      return next;
    })();
  }

  steps(runId: string): Step[] {
    return (
      this.db.prepare("SELECT * FROM trace_steps WHERE run_id = ? ORDER BY seq").all(runId) as Row[]
    ).map(toStep);
  }

  /** Saves the conversation of a running run so another process can pick it up. */
  saveState(id: string, state: unknown): void {
    this.db
      .prepare("UPDATE runs SET state = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(JSON.stringify(state), new Date().toISOString(), id);
  }

  recordedExecution(runId: string, toolUseId: string): RecordedExecution | undefined {
    const row = this.db
      .prepare(
        "SELECT tool, content, is_error FROM tool_executions WHERE run_id = ? AND tool_use_id = ?",
      )
      .get(runId, toolUseId) as { tool: string; content: string; is_error: number } | undefined;
    return row && { tool: row.tool, content: row.content, isError: row.is_error === 1 };
  }

  recordExecution(runId: string, toolUseId: string, execution: RecordedExecution): void {
    this.db
      .prepare(
        `INSERT INTO tool_executions (run_id, tool_use_id, tool, content, is_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        toolUseId,
        execution.tool,
        execution.content,
        execution.isError ? 1 : 0,
        new Date().toISOString(),
      );
  }

  setDocumentType(id: string, documentType: string): void {
    this.db.prepare("UPDATE runs SET document_type = ? WHERE id = ?").run(documentType, id);
  }

  pause(id: string, state: unknown, activeMs: number, at: Date): void {
    this.db
      .prepare(
        `UPDATE runs SET status = 'awaiting_approval', state = ?, active_ms = ?, paused_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(JSON.stringify(state), activeMs, at.toISOString(), new Date().toISOString(), id);
  }

  /** Paused runs that have waited since before `cutoff`, oldest first. */
  pausedBefore(cutoff: Date): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM runs WHERE status = 'awaiting_approval' AND paused_at <= ?
         ORDER BY paused_at`,
      )
      .all(cutoff.toISOString()) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Moves a paused run back to running. The conditional update is the lock: when two
   * reviewers decide at once, exactly one of them gets `true`.
   */
  claimForResume(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'awaiting_approval'",
      )
      .run(new Date().toISOString(), id);
    return result.changes === 1;
  }

  /**
   * Ends a run. A retryable failure keeps the checkpoint and the execution ledger so
   * `claimForRetry` can continue it; any other outcome clears both.
   */
  finish(
    id: string,
    outcome:
      | { status: "completed"; summary: string }
      | { status: "failed"; reason: string; detail: string; retryable?: boolean },
    activeMs: number,
  ): void {
    const summary = outcome.status === "completed" ? redactText(outcome.summary) : null;
    const reason = outcome.status === "failed" ? outcome.reason : null;
    const detail = outcome.status === "failed" ? redactText(outcome.detail) : null;
    const keep = outcome.status === "failed" && outcome.retryable === true;
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET status = ?, summary = ?, failure_reason = ?, failure_detail = ?, active_ms = ?,
             state = CASE WHEN ? THEN state END, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          outcome.status,
          summary,
          reason,
          detail,
          activeMs,
          keep ? 1 : 0,
          new Date().toISOString(),
          id,
        );
      // Recorded results hold unredacted tool output, like the state; neither outlives the run.
      if (!keep) this.db.prepare("DELETE FROM tool_executions WHERE run_id = ?").run(id);
    })();
  }

  /**
   * Runs left `running` by a previous process are marked failed rather than restarted
   * blindly: whatever stopped the process may stop it again. Their checkpoints are kept,
   * so each can be retried.
   */
  failInterrupted(): number {
    const result = this.db
      .prepare(
        `UPDATE runs SET status = 'failed', failure_reason = 'interrupted',
           failure_detail = 'process stopped while the run was in progress', updated_at = ?
         WHERE status = 'running'`,
      )
      .run(new Date().toISOString());
    return result.changes;
  }

  /** Moves a retryable failed run back to running; `true` for exactly one caller. */
  claimForRetry(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE runs SET status = 'running', failure_reason = NULL, failure_detail = NULL, updated_at = ?
         WHERE id = ? AND status = 'failed' AND state IS NOT NULL`,
      )
      .run(new Date().toISOString(), id);
    return result.changes === 1;
  }
}
