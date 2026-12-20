import type { Db } from "./db.js";
import type { Run, RunStatus } from "./runs.js";

export interface Batch {
  id: string;
  idempotencyKey: string | null;
  /** Hash of the documents' hashes in order, to tell a repeated request from a new one. */
  documentsSha256: string;
  size: number;
  requester: { id: string; name: string } | null;
  createdAt: string;
}

export interface BatchSummary {
  documents: number;
  statuses: Record<RunStatus, number>;
  /** Keyed by document type; runs that have not classified their document yet count as "unknown". */
  documentTypes: Record<string, number>;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** True once no run is executing. Runs waiting for a reviewer count as settled. */
  settled: boolean;
}

type Row = Record<string, unknown>;

function toBatch(r: Row): Batch {
  return {
    id: r.id as string,
    idempotencyKey: r.idempotency_key as string | null,
    documentsSha256: r.documents_sha256 as string,
    size: r.size as number,
    requester:
      r.requested_by === null
        ? null
        : { id: r.requested_by as string, name: r.requester_name as string },
    createdAt: r.created_at as string,
  };
}

const SELECT_BATCHES = `SELECT b.*, rv.name AS requester_name
  FROM batches b LEFT JOIN reviewers rv ON rv.id = b.requested_by`;

/** Groups of runs submitted together. The runs themselves carry `batch_id`. */
export class BatchStore {
  constructor(private readonly db: Db) {}

  create(params: {
    id: string;
    idempotencyKey: string | null;
    documentsSha256: string;
    size: number;
    requestedBy: string | null;
  }): Batch {
    this.db
      .prepare(
        `INSERT INTO batches (id, idempotency_key, documents_sha256, size, requested_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.idempotencyKey,
        params.documentsSha256,
        params.size,
        params.requestedBy,
        new Date().toISOString(),
      );
    return this.mustGet(params.id);
  }

  get(id: string): Batch | undefined {
    const row = this.db.prepare(`${SELECT_BATCHES} WHERE b.id = ?`).get(id) as Row | undefined;
    return row && toBatch(row);
  }

  mustGet(id: string): Batch {
    const batch = this.get(id);
    if (!batch) throw new Error(`batch ${id} not found`);
    return batch;
  }

  findByIdempotencyKey(key: string): Batch | undefined {
    const row = this.db.prepare(`${SELECT_BATCHES} WHERE b.idempotency_key = ?`).get(key) as
      Row | undefined;
    return row && toBatch(row);
  }
}

export function summarize(runs: Run[]): BatchSummary {
  const statuses: Record<RunStatus, number> = {
    running: 0,
    awaiting_approval: 0,
    completed: 0,
    failed: 0,
  };
  const documentTypes: Record<string, number> = {};
  let modelCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const run of runs) {
    statuses[run.status]++;
    const type = run.documentType ?? "unknown";
    documentTypes[type] = (documentTypes[type] ?? 0) + 1;
    modelCalls += run.modelCalls;
    inputTokens += run.inputTokens + run.cacheReadTokens + run.cacheWriteTokens;
    outputTokens += run.outputTokens;
    costUsd += run.costUsd;
  }
  return {
    documents: runs.length,
    statuses,
    documentTypes,
    modelCalls,
    inputTokens,
    outputTokens,
    // Summing floats drifts in the last digits; costs are shown to a hundredth of a cent.
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    settled: statuses.running === 0,
  };
}
