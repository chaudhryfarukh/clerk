import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Clerk } from "../clerk.js";
import { addDays, startOfDay } from "../domain/calendar.js";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "../errors.js";
import { toOtlp } from "../otel.js";
import { summarize } from "../store/batches.js";
import { ROLES, type Reviewer, type Role } from "../store/reviewers.js";
import { Runner } from "./runner.js";

const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_BATCH_DOCUMENTS = 100;
const PUBLIC_DIR = fileURLToPath(new URL("../../public", import.meta.url));

const CreateRunBody = z.strictObject({
  text: z.string().trim().min(1, "text is empty"),
  source_name: z.string().max(200).optional(),
});
const CreateBatchBody = z.strictObject({
  documents: z.array(CreateRunBody).min(1).max(MAX_BATCH_DOCUMENTS),
});
const isoDate = z.iso.date();
const ListRunsQuery = z.object({
  status: z.enum(["running", "awaiting_approval", "completed", "failed"]).optional(),
  batch: z.string().min(1).optional(),
  type: z.enum(["invoice", "support_ticket", "other", "unclassified"]).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ApproveBody = z
  .strictObject({ note: z.string().trim().max(2000).optional() })
  .optional()
  .transform((body) => body ?? {});
const RejectBody = z.strictObject({
  reason: z.string().trim().min(1).max(2000),
});
const CreateReviewerBody = z.strictObject({
  name: z.string().trim().min(1).max(64),
  role: z.enum(ROLES).default("reviewer"),
});
const IdempotencyKey = z.string().min(1).max(200);

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, z.prettifyError(result.error));
  return result.data;
}

function decodeText(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer);
  } catch {
    throw new HttpError(415, "document must be UTF-8 text");
  }
}

function checkSize(document: string): string {
  if (Buffer.byteLength(document) > MAX_DOCUMENT_BYTES) {
    throw new HttpError(413, `document is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  }
  return document;
}

function idempotencyKeyOf(request: FastifyRequest): string | null {
  const raw = request.headers["idempotency-key"];
  return raw === undefined ? null : parse(IdempotencyKey, raw);
}

function bearer(request: FastifyRequest): string | undefined {
  return /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
}

export type Server = ReturnType<typeof buildServer>;

export function buildServer(clerk: Clerk) {
  const app = Fastify({ loggerInstance: clerk.log, bodyLimit: MAX_DOCUMENT_BYTES * 2 });
  const runner = new Runner(clerk);
  const token = clerk.config.apiToken;

  void app.register(fastifyMultipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } });
  void app.register(fastifyStatic, { root: PUBLIC_DIR });

  const isServiceToken = (given: string | undefined) => {
    if (!token || given === undefined) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  // Submitting and retrying runs takes the service token (CLERK_API_TOKEN) or any
  // reviewer's token when a service token is configured. Reads only expose redacted
  // traces; see the README for why that is still a limitation.
  const requireToken = (
    request: FastifyRequest,
    _reply: FastifyReply,
    done: (err?: Error) => void,
  ) => {
    const given = bearer(request);
    const valid =
      !token ||
      isServiceToken(given) ||
      (given !== undefined && clerk.reviewers.authenticate(given));
    done(valid ? undefined : new HttpError(401, "missing or invalid bearer token"));
  };

  // A reviewer's token on a submission records who put the document in.
  const requesterOf = (request: FastifyRequest): Reviewer | null => {
    const given = bearer(request);
    return given === undefined ? null : (clerk.reviewers.authenticate(given) ?? null);
  };

  // Decisions always need a person: the service token is not enough, and there is no
  // open mode, because the reviewer's identity is what the approval records.
  const reviewerOf = (request: FastifyRequest, role?: Role): Reviewer => {
    const given = bearer(request);
    const reviewer = given === undefined ? undefined : clerk.reviewers.authenticate(given);
    if (!reviewer) throw new HttpError(401, "a reviewer token is required");
    if (role === "admin" && reviewer.role !== "admin") {
      throw new HttpError(403, "only admins can do this");
    }
    return reviewer;
  };

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply: FastifyReply) => {
    if (error instanceof HttpError)
      return reply.status(error.statusCode).send({ error: error.message });
    if (error instanceof NotFoundError) return reply.status(404).send({ error: error.message });
    if (error instanceof ConflictError) return reply.status(409).send({ error: error.message });
    if (error instanceof InvalidInputError) {
      return reply.status(400).send({ error: error.message });
    }
    if (error instanceof ForbiddenError) return reply.status(403).send({ error: error.message });
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    request.log.error({ err: error }, "request failed");
    return reply.status(500).send({ error: "internal error" });
  });

  app.get("/healthz", () => ({
    status: "ok",
    model: clerk.model.model,
    stand_in_for: clerk.model.standInFor ?? null,
    active_runs: runner.active,
    queued_runs: runner.queued,
  }));

  app.post("/runs", { preHandler: requireToken }, async (request, reply) => {
    let document: string;
    let sourceName: string | null;
    if (request.isMultipart()) {
      const file = await request.file();
      if (!file) throw new HttpError(400, "multipart request has no file");
      document = decodeText(await file.toBuffer()).trim();
      sourceName = file.filename || null;
      if (!document) throw new HttpError(400, "file is empty");
    } else {
      const body = parse(CreateRunBody, request.body);
      document = body.text;
      sourceName = body.source_name ?? null;
    }
    checkSize(document);
    const { run, created } = clerk.submit({
      document,
      sourceName,
      idempotencyKey: idempotencyKeyOf(request),
      requestedBy: requesterOf(request),
    });
    if (created) runner.start(run.id);
    return reply
      .status(created ? 202 : 200)
      .header("location", `/runs/${run.id}`)
      .send({ run });
  });

  app.get("/runs", (request) => {
    const { batch, type, from, to, ...query } = parse(ListRunsQuery, request.query);
    // Dates are calendar days where the business is (CLERK_TIMEZONE), both ends included.
    const tz = clerk.config.timeZone;
    return {
      runs: clerk.runs.list({
        ...query,
        batchId: batch,
        documentType: type,
        createdFrom: from ? startOfDay(from, tz) : undefined,
        createdBefore: to ? startOfDay(addDays(to, 1), tz) : undefined,
      }),
    };
  });

  app.post(
    "/batches",
    // JSON escaping can double a document's size on the wire.
    { preHandler: requireToken, bodyLimit: MAX_BATCH_DOCUMENTS * MAX_DOCUMENT_BYTES * 2 },
    async (request, reply) => {
      const documents: { document: string; sourceName: string | null }[] = [];
      if (request.isMultipart()) {
        const files = request.files({
          limits: { files: MAX_BATCH_DOCUMENTS, fileSize: MAX_DOCUMENT_BYTES },
        });
        for await (const file of files) {
          const document = decodeText(await file.toBuffer()).trim();
          if (!document) throw new HttpError(400, `${file.filename || "a file"} is empty`);
          documents.push({ document, sourceName: file.filename || null });
        }
        if (documents.length === 0) throw new HttpError(400, "multipart request has no files");
      } else {
        const body = parse(CreateBatchBody, request.body);
        for (const d of body.documents) {
          documents.push({ document: checkSize(d.text), sourceName: d.source_name ?? null });
        }
      }
      const { batch, runs, created } = clerk.submitBatch({
        documents,
        idempotencyKey: idempotencyKeyOf(request),
        requestedBy: requesterOf(request),
      });
      if (created) for (const run of runs) runner.start(run.id);
      return reply
        .status(created ? 202 : 200)
        .header("location", `/batches/${batch.id}`)
        .send(batchView(batch.id));
    },
  );

  app.get<{ Params: { id: string } }>("/batches/:id", (request) => batchView(request.params.id));

  app.get<{ Params: { id: string } }>("/runs/:id", (request) => {
    const run = clerk.runs.get(request.params.id);
    if (!run) throw new NotFoundError(`run ${request.params.id} not found`);
    return { run, steps: clerk.runs.steps(run.id) };
  });

  app.get<{ Params: { id: string } }>("/runs/:id/otel", (request) => {
    const run = clerk.runs.get(request.params.id);
    if (!run) throw new NotFoundError(`run ${request.params.id} not found`);
    return toOtlp(run, clerk.runs.steps(run.id));
  });

  app.post<{ Params: { id: string } }>("/runs/:id/approve", async (request, reply) => {
    const reviewer = reviewerOf(request);
    const body = parse(ApproveBody, request.body);
    clerk.claim(request.params.id, { reviewer, approved: true });
    runner.resume(request.params.id, {
      approved: true,
      reviewer: reviewer.name,
      reviewerId: reviewer.id,
      note: body.note ?? null,
    });
    return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
  });

  app.post<{ Params: { id: string } }>("/runs/:id/reject", async (request, reply) => {
    const reviewer = reviewerOf(request);
    const body = parse(RejectBody, request.body);
    clerk.claim(request.params.id, { reviewer, approved: false });
    runner.resume(request.params.id, {
      approved: false,
      reviewer: reviewer.name,
      reviewerId: reviewer.id,
      note: body.reason,
    });
    return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
  });

  app.get("/reviewers/me", (request) => ({ reviewer: reviewerOf(request) }));

  app.get("/reviewers", (request) => {
    reviewerOf(request, "admin");
    return { reviewers: clerk.reviewers.list() };
  });

  app.post("/reviewers", async (request, reply) => {
    reviewerOf(request, "admin");
    const body = parse(CreateReviewerBody, request.body);
    const created = clerk.reviewers.create(body.name, body.role);
    return reply.status(201).send(created);
  });

  app.post<{ Params: { name: string } }>("/reviewers/:name/disable", (request) => {
    const admin = reviewerOf(request, "admin");
    if (admin.name.toLowerCase() === request.params.name.toLowerCase()) {
      throw new HttpError(409, "admins cannot disable themselves");
    }
    return { reviewer: clerk.reviewers.disable(request.params.name) };
  });

  app.post<{ Params: { id: string } }>(
    "/runs/:id/retry",
    { preHandler: requireToken },
    async (request, reply) => {
      clerk.claimRetry(request.params.id);
      runner.start(request.params.id);
      return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
    },
  );

  function batchView(id: string) {
    const batch = clerk.batches.get(id);
    if (!batch) throw new NotFoundError(`batch ${id} not found`);
    const runs = clerk.runs.inBatch(id);
    return { batch, summary: summarize(runs), runs };
  }

  return { app, runner };
}
