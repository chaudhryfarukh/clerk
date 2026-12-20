import { readFileSync } from "node:fs";
import { pino } from "pino";
import { createClerk, type Clerk } from "../src/clerk.js";
import { loadConfig } from "../src/config.js";
import type {
  ContentBlock,
  Message,
  MessageParam,
  ModelClient,
  ModelRequest,
} from "../src/model/client.js";

export const NOW = new Date("2026-12-20T09:00:00Z");

export function sample(name: string): string {
  return readFileSync(new URL(`../samples/${name}`, import.meta.url), "utf8");
}

export function testClerk(
  options: { model?: ModelClient; now?: () => Date; env?: Record<string, string> } = {},
): Clerk {
  const config = loadConfig({ CLERK_DB_PATH: ":memory:", ...options.env });
  return createClerk(config, {
    model: options.model,
    now: options.now ?? (() => NOW),
    log: pino({ level: "silent" }),
  });
}

export function message(
  content: ContentBlock[],
  stopReason: Message["stop_reason"],
  usage: { input?: number; output?: number } = {},
): Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: null,
    container: null,
    context_management: null,
    diagnostics: null,
    usage: {
      input_tokens: usage.input ?? 100,
      output_tokens: usage.output ?? 20,
      cache_creation: null,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      fallback_credit: null,
      inference_geo: null,
      iterations: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  };
}

let nextId = 0;

export function toolUse(name: string, input: unknown, id?: string): ContentBlock {
  return {
    type: "tool_use",
    id: id ?? `toolu_${String(++nextId)}`,
    name,
    input,
    caller: { type: "direct" },
  };
}

export function text(value: string): ContentBlock {
  return { type: "text", text: value, citations: null };
}

export const done = (summary = "Done.") => message([text(summary)], "end_turn");

/**
 * Replays a fixed list of responses and records every request, for tests that need
 * exact control over what the "model" does at each step.
 */
export class ReplayModel implements ModelClient {
  readonly model = "claude-sonnet-5-5";
  readonly requests: MessageParam[][] = [];
  private index = 0;

  constructor(private readonly responses: (Message | ((req: ModelRequest) => Message))[]) {}

  createMessage(request: ModelRequest, signal: AbortSignal): Promise<Message> {
    signal.throwIfAborted();
    this.requests.push(structuredClone(request.messages));
    const next = this.responses[this.index++];
    if (!next) throw new Error("ReplayModel ran out of responses");
    return Promise.resolve(typeof next === "function" ? next(request) : next);
  }
}

/** The tool_result blocks of the last user message the model was sent. */
export function lastResults(requests: MessageParam[][]): unknown[] {
  const last = requests.at(-1)?.at(-1);
  return Array.isArray(last?.content) ? last.content : [];
}

/** Parses the JSON content of the n-th tool_result in the last message of a request. */
export function resultOf(request: ModelRequest, n = 0): Record<string, unknown> {
  const blocks = lastResults([request.messages]) as { type: string; content?: unknown }[];
  const result = blocks.filter((b) => b.type === "tool_result")[n];
  return JSON.parse(String(result?.content)) as Record<string, unknown>;
}

export const MURABBA_INVOICE = {
  document_kind: "invoice",
  vendor_name: "Al Murabba Office Supplies Est.",
  vendor_tax_id: "302147896500003",
  invoice_number: "AMS-2026-0587",
  issue_date: "2026-12-08",
  due_date: "2027-01-07",
  currency: "SAR",
  jurisdiction: "SA",
  subtotal: 4200,
  vat_rate: 15,
  vat_amount: 630,
  total: 4830,
  amount_paid: 0,
};
