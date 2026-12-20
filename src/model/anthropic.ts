import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.js";
import type { Message, ModelClient, ModelRequest } from "./client.js";

/** Claude via the Messages API. The SDK handles retries with backoff on 429/5xx. */
export class AnthropicModel implements ModelClient {
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Config["effort"];

  constructor(config: Pick<Config, "model" | "effort" | "requestTimeoutMs" | "maxRetries">) {
    this.model = config.model;
    this.effort = config.effort;
    // Credentials resolve from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
    this.client = new Anthropic({
      timeout: config.requestTimeoutMs,
      maxRetries: config.maxRetries,
    });
  }

  async createMessage(request: ModelRequest, signal: AbortSignal): Promise<Message> {
    return this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: 16_000,
        system: request.system,
        tools: request.tools,
        messages: request.messages,
        // Adaptive thinking is the default; effort is the only depth control we set.
        output_config: { effort: this.effort },
        // Tools and system prompt are identical on every turn, so each loop
        // iteration reads the previous prefix from cache.
        cache_control: { type: "ephemeral" },
        // When a safety classifier declines, the API retries on a fallback model chosen
        // by refusal category instead of ending the run with stop_reason "refusal".
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal },
    );
  }
}
