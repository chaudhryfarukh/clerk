import type { Message } from "./client.js";

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// USD per million tokens, from Anthropic's published list prices (November 2026).
// Cache writes use the 5-minute TTL rate. Update this table when prices change.
const PRICES: Record<string, Price> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  scripted: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

/**
 * Token usage and estimated cost of one response. Priced by `message.model`, which is
 * the model that actually served the turn when a refusal fallback kicked in.
 */
export function usageOf(message: Message): Usage {
  const u = message.usage;
  const usage = {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
  const price = PRICES[message.model];
  if (!price) return { ...usage, costUsd: null };
  const cost =
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheReadTokens * price.cacheRead +
      usage.cacheWriteTokens * price.cacheWrite) /
    1_000_000;
  return { ...usage, costUsd: Math.round(cost * 1e6) / 1e6 };
}

export function totalTokens(u: Omit<Usage, "costUsd">): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}
