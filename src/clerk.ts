import { Agent, initialState } from "./agent/loop.js";
import type { Approval } from "./agent/tools.js";
import type { Config } from "./config.js";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors.js";
import { createLogger, type Logger } from "./log.js";
import { AnthropicModel } from "./model/anthropic.js";
import type { ModelClient } from "./model/client.js";
import { ScriptedModel } from "./model/scripted.js";
import { BatchStore, type Batch } from "./store/batches.js";
import { BusinessStore, newId } from "./store/business.js";
import { openDb, type Db } from "./store/db.js";
import { ReviewerStore, type Reviewer } from "./store/reviewers.js";
import { RunStore, sha256, type Run } from "./store/runs.js";
import { seedIfEmpty } from "./store/seed.js";
import { OtlpExporter } from "./otel.js";
import { Webhooks, type WebhookEvent } from "./webhooks.js";

export interface Clerk {
  config: Config;
  log: Logger;
  db: Db;
  business: BusinessStore;
  runs: RunStore;
  batches: BatchStore;
  reviewers: ReviewerStore;
  model: ModelClient;
  agent: Agent;
  /** Null unless CLERK_WEBHOOK_URL is set. */
  webhooks: Webhooks | null;
  /** Null unless CLERK_OTLP_ENDPOINT is set. */
  otlp: OtlpExporter | null;
  /** Records a new run, or returns the existing one for a repeated idempotency key. */
  submit(params: {
    document: string;
    sourceName: string | null;
    idempotencyKey: string | null;
    requestedBy?: Reviewer | null;
  }): {
    run: Run;
    created: boolean;
  };
  /**
   * Records a run per document under one batch, all or none. With an idempotency key, a
   * repeat of the same documents returns the existing batch and a different set is a
   * conflict. Start each run with `agent.run`.
   */
  submitBatch(params: {
    documents: { document: string; sourceName: string | null }[];
    idempotencyKey: string | null;
    requestedBy?: Reviewer | null;
  }): { batch: Batch; runs: Run[]; created: boolean };
  /**
   * Claims a paused run for a reviewer's decision. Throws if it is not awaiting approval,
   * if the reviewer submitted the run and is trying to approve it, or if what it waits
   * on needs an admin and they are not one.
   */
  claim(runId: string, decision?: { reviewer: Reviewer; approved: boolean }): void;
  /** Claims a failed run whose checkpoint was kept. Continue it with `agent.run`. */
  claimRetry(runId: string): void;
  /**
   * Claims every run that has waited longer than the approval window. Resume each with
   * `expiry(config.approvalTtlMs)`. A reviewer deciding at the same moment wins or loses
   * the same atomic claim, so a run is never decided twice.
   */
  claimExpired(): string[];
  close(): void;
}

export function createModel(config: Config, log?: Logger): ModelClient {
  return config.provider === "anthropic"
    ? new AnthropicModel(config, log)
    : new ScriptedModel(config.model);
}

export function createClerk(
  config: Config,
  overrides: { model?: ModelClient; now?: () => Date; log?: Logger } = {},
): Clerk {
  const log = overrides.log ?? createLogger(config.logLevel);
  const now = overrides.now ?? (() => new Date());
  const db = openDb(config.dbPath);
  seedIfEmpty(db, now());
  const business = new BusinessStore(db);
  const runs = new RunStore(db);
  const batches = new BatchStore(db);
  const reviewers = new ReviewerStore(db);
  const model = overrides.model ?? createModel(config, log);
  const webhooks = config.webhook ? new Webhooks(db, config.webhook, log, now) : null;
  const otlp = config.otlp ? new OtlpExporter(config.otlp, runs, log) : null;
  const agent = new Agent({
    model,
    business,
    runs,
    budget: config.budget,
    timeZone: config.timeZone,
    log,
    now,
    approvalTtlMs: config.approvalTtlMs,
    ...(otlp
      ? {
          onFinished: (run: Run) => {
            otlp.export(run);
          },
        }
      : {}),
    ...(webhooks ? { notify: (event: WebhookEvent) => webhooks.enqueue(event) } : {}),
  });

  return {
    config,
    log,
    db,
    business,
    runs,
    batches,
    reviewers,
    model,
    agent,
    webhooks,
    otlp,
    submitBatch({ documents, idempotencyKey, requestedBy }) {
      if (documents.length === 0)
        throw new InvalidInputError("a batch needs at least one document");
      const digest = sha256(documents.map((d) => sha256(d.document)).join("\n"));
      return db.transaction(() => {
        if (idempotencyKey) {
          const existing = batches.findByIdempotencyKey(idempotencyKey);
          if (existing) {
            if (existing.documentsSha256 !== digest) {
              throw new ConflictError("idempotency key was already used for a different batch");
            }
            return { batch: existing, runs: runs.inBatch(existing.id), created: false };
          }
        }
        const batch = batches.create({
          id: newId("bat"),
          idempotencyKey,
          documentsSha256: digest,
          size: documents.length,
          requestedBy: requestedBy?.id ?? null,
        });
        const created = documents.map(({ document, sourceName }) =>
          runs.create({
            id: newId("run"),
            document,
            sourceName,
            idempotencyKey: null,
            model: model.model,
            standInFor: model.standInFor ?? null,
            requestedBy: requestedBy?.id ?? null,
            batchId: batch.id,
            state: initialState(document, sourceName, agent.today()),
          }),
        );
        log.info(
          { batchId: batch.id, runs: created.length, requestedBy: requestedBy?.name },
          "batch created",
        );
        return { batch, runs: created, created: true };
      })();
    },
    submit({ document, sourceName, idempotencyKey, requestedBy }) {
      if (idempotencyKey) {
        const existing = runs.findByIdempotencyKey(idempotencyKey);
        if (existing) {
          if (existing.documentSha256 !== sha256(document)) {
            throw new ConflictError("idempotency key was already used for a different document");
          }
          return { run: existing, created: false };
        }
      }
      const run = runs.create({
        id: newId("run"),
        document,
        sourceName,
        idempotencyKey,
        model: model.model,
        standInFor: model.standInFor ?? null,
        requestedBy: requestedBy?.id ?? null,
        state: initialState(document, sourceName, agent.today()),
      });
      log.info({ runId: run.id, sourceName, requestedBy: requestedBy?.name }, "run created");
      return { run, created: true };
    },
    claim(runId, decision) {
      const run = runs.get(runId);
      if (!run) throw new NotFoundError(`run ${runId} not found`);
      // Separation of duties: whoever put a document in cannot also let its money out.
      // Rejecting your own run stays allowed; it is how a submitter withdraws a mistake.
      if (decision?.approved && run.requester?.id === decision.reviewer.id) {
        throw new ForbiddenError(
          `${decision.reviewer.name} submitted run ${runId} and cannot approve it`,
        );
      }
      if (
        decision?.approved &&
        run.status === "awaiting_approval" &&
        decision.reviewer.role !== "admin" &&
        agent.approverFor(runId) === "admin"
      ) {
        throw new ForbiddenError(`run ${runId} is waiting on a call only an admin can approve`);
      }
      if (!runs.claimForResume(runId)) {
        throw new ConflictError(
          `run ${runId} is ${runs.mustGet(runId).status}, not awaiting_approval`,
        );
      }
    },
    claimRetry(runId) {
      const run = runs.get(runId);
      if (!run) throw new NotFoundError(`run ${runId} not found`);
      if (!runs.claimForRetry(runId)) {
        const current = runs.mustGet(runId);
        throw new ConflictError(
          current.status === "failed"
            ? `run ${runId} failed with ${current.failureReason ?? "an error"}, which cannot be retried`
            : `run ${runId} is ${current.status}; only failed runs can be retried`,
        );
      }
      log.info({ runId }, "run retried");
    },
    claimExpired() {
      if (config.approvalTtlMs === null) return [];
      const cutoff = new Date(now().getTime() - config.approvalTtlMs);
      return runs.pausedBefore(cutoff).filter((id) => runs.claimForResume(id));
    },
    close() {
      db.close();
    },
  };
}

export type { Approval };
