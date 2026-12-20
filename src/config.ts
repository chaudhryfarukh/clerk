import { z } from "zod";

const schema = z.object({
  CLERK_PROVIDER: z.enum(["auto", "scripted", "anthropic"]).default("auto"),
  CLERK_MODEL: z.string().min(1).default("claude-sonnet-5-5"),
  CLERK_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  CLERK_DB_PATH: z.string().min(1).default("data/clerk.db"),
  CLERK_MAX_STEPS: z.coerce.number().int().positive().default(16),
  CLERK_MAX_TOKENS: z.coerce.number().int().positive().default(250_000),
  CLERK_RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
  CLERK_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
  CLERK_MODEL_MAX_RETRIES: z.coerce.number().int().min(0).default(3),
  CLERK_TIMEZONE: z.string().default("Asia/Riyadh"),
  CLERK_APPROVAL_TTL_HOURS: z.coerce.number().min(0).default(72),
  CLERK_MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).max(64).default(4),
  CLERK_API_TOKEN: z.string().min(16, "CLERK_API_TOKEN must be at least 16 characters").optional(),
  CLERK_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  CLERK_WEBHOOK_SECRET: z
    .string()
    .min(16, "CLERK_WEBHOOK_SECRET must be at least 16 characters")
    .optional(),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_AUTH_TOKEN: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export interface Config {
  provider: "scripted" | "anthropic";
  model: string;
  effort: Env["CLERK_EFFORT"];
  dbPath: string;
  budget: { maxSteps: number; maxTokens: number; timeoutMs: number };
  requestTimeoutMs: number;
  maxRetries: number;
  timeZone: string;
  /** How long a run may wait for a decision before it is rejected; null means forever. */
  approvalTtlMs: number | null;
  /** Runs the API process executes at once; the rest wait their turn. */
  maxConcurrentRuns: number;
  apiToken: string | undefined;
  webhook: { url: string; secret: string } | null;
  host: string;
  port: number;
  logLevel: Env["LOG_LEVEL"];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // `KEY=` lines copied from .env.example should mean "unset", not "empty string".
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const result = schema.safeParse(present);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid configuration:\n${lines.join("\n")}`);
  }
  const e = result.data;
  if (e.CLERK_WEBHOOK_URL && !e.CLERK_WEBHOOK_SECRET) {
    throw new Error(
      "invalid configuration:\n  CLERK_WEBHOOK_SECRET: required with CLERK_WEBHOOK_URL",
    );
  }
  const hasCredentials = Boolean(e.ANTHROPIC_API_KEY ?? e.ANTHROPIC_AUTH_TOKEN);
  return {
    provider:
      e.CLERK_PROVIDER === "auto" ? (hasCredentials ? "anthropic" : "scripted") : e.CLERK_PROVIDER,
    model: e.CLERK_MODEL,
    effort: e.CLERK_EFFORT,
    dbPath: e.CLERK_DB_PATH,
    budget: {
      maxSteps: e.CLERK_MAX_STEPS,
      maxTokens: e.CLERK_MAX_TOKENS,
      timeoutMs: e.CLERK_RUN_TIMEOUT_MS,
    },
    requestTimeoutMs: e.CLERK_REQUEST_TIMEOUT_MS,
    maxRetries: e.CLERK_MODEL_MAX_RETRIES,
    timeZone: e.CLERK_TIMEZONE,
    approvalTtlMs:
      e.CLERK_APPROVAL_TTL_HOURS === 0 ? null : Math.round(e.CLERK_APPROVAL_TTL_HOURS * 3_600_000),
    maxConcurrentRuns: e.CLERK_MAX_CONCURRENT_RUNS,
    apiToken: e.CLERK_API_TOKEN,
    webhook:
      e.CLERK_WEBHOOK_URL && e.CLERK_WEBHOOK_SECRET
        ? { url: e.CLERK_WEBHOOK_URL, secret: e.CLERK_WEBHOOK_SECRET }
        : null,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
  };
}
