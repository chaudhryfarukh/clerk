import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Clerk } from "../clerk.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { Runner } from "./runner.js";

const MAX_DOCUMENT_BYTES = 256 * 1024;
const PUBLIC_DIR = fileURLToPath(new URL("../../public", import.meta.url));

const CreateRunBody = z.strictObject({
  text: z.string().trim().min(1, "text is empty"),
  source_name: z.string().max(200).optional(),
});
const ListRunsQuery = z.object({
  status: z.enum(["running", "awaiting_approval", "completed", "failed"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ApproveBody = z.strictObject({
  reviewer: z.string().trim().min(1).max(100),
  note: z.string().trim().max(2000).optional(),
});
const RejectBody = z.strictObject({
  reviewer: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(2000),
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

export type Server = ReturnType<typeof buildServer>;

export function buildServer(clerk: Clerk) {
  const app = Fastify({ loggerInstance: clerk.log, bodyLimit: MAX_DOCUMENT_BYTES * 2 });
  const runner = new Runner(clerk);
  const token = clerk.config.apiToken;

  void app.register(fastifyMultipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } });
  void app.register(fastifyStatic, { root: PUBLIC_DIR });

  // Writes move money and send replies, so they need the token when one is configured.
  // Reads only expose redacted traces; see the README for why that is still a limitation.
  const requireToken = (
    request: FastifyRequest,
    _reply: FastifyReply,
    done: (err?: Error) => void,
  ) => {
    if (!token) {
      done();
      return;
    }
    const given = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const expected = Buffer.from(token);
    const valid = given.length === expected.length && timingSafeEqual(given, expected);
    done(valid ? undefined : new HttpError(401, "missing or invalid bearer token"));
  };

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply: FastifyReply) => {
    if (error instanceof HttpError)
      return reply.status(error.statusCode).send({ error: error.message });
    if (error instanceof NotFoundError) return reply.status(404).send({ error: error.message });
    if (error instanceof ConflictError) return reply.status(409).send({ error: error.message });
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
    if (Buffer.byteLength(document) > MAX_DOCUMENT_BYTES) {
      throw new HttpError(413, `document is larger than ${MAX_DOCUMENT_BYTES} bytes`);
    }
    const rawKey = request.headers["idempotency-key"];
    const idempotencyKey = rawKey === undefined ? null : parse(IdempotencyKey, rawKey);

    const { run, created } = clerk.submit({ document, sourceName, idempotencyKey });
    if (created) runner.start(run.id);
    return reply
      .status(created ? 202 : 200)
      .header("location", `/runs/${run.id}`)
      .send({ run });
  });

  app.get("/runs", (request) => {
    const query = parse(ListRunsQuery, request.query);
    return { runs: clerk.runs.list(query) };
  });

  app.get<{ Params: { id: string } }>("/runs/:id", (request) => {
    const run = clerk.runs.get(request.params.id);
    if (!run) throw new NotFoundError(`run ${request.params.id} not found`);
    return { run, steps: clerk.runs.steps(run.id) };
  });

  app.post<{ Params: { id: string } }>(
    "/runs/:id/approve",
    { preHandler: requireToken },
    async (request, reply) => {
      const body = parse(ApproveBody, request.body);
      clerk.claim(request.params.id);
      runner.resume(request.params.id, {
        approved: true,
        reviewer: body.reviewer,
        note: body.note ?? null,
      });
      return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/runs/:id/reject",
    { preHandler: requireToken },
    async (request, reply) => {
      const body = parse(RejectBody, request.body);
      clerk.claim(request.params.id);
      runner.resume(request.params.id, {
        approved: false,
        reviewer: body.reviewer,
        note: body.reason,
      });
      return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/runs/:id/retry",
    { preHandler: requireToken },
    async (request, reply) => {
      clerk.claimRetry(request.params.id);
      runner.start(request.params.id);
      return reply.status(202).send({ run: clerk.runs.mustGet(request.params.id) });
    },
  );

  return { app, runner };
}
