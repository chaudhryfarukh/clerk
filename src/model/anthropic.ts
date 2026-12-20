import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import {
  ModelUnavailableError,
  type Message,
  type ModelClient,
  type ModelRequest,
} from "./client.js";

type SdkLogLevel = "off" | "error" | "warn" | "info" | "debug";

// The SDK's debug level logs request bodies, which hold the document; info is the most
// it gets. At info it logs each request and every retry it makes.
function sdkLogLevel(level: Config["logLevel"]): SdkLogLevel {
  switch (level) {
    case "silent":
      return "off";
    case "fatal":
    case "error":
      return "error";
    case "warn":
      return "warn";
    default:
      return "info";
  }
}

/**
 * Claude via the Messages API. Retries with exponential backoff on 429, 5xx (529
 * overloaded included) and connection errors are the SDK's, honouring retry-after; what
 * still fails afterwards is reported as ModelUnavailableError.
 */
export class AnthropicModel implements ModelClient {
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Config["effort"];

  constructor(
    config: Pick<Config, "model" | "effort" | "requestTimeoutMs" | "maxRetries" | "logLevel">,
    log?: Logger,
  ) {
    this.model = config.model;
    this.effort = config.effort;
    // Credentials resolve from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
    this.client = new Anthropic({
      timeout: config.requestTimeoutMs,
      maxRetries: config.maxRetries,
      ...(log ? { logger: log.child({ component: "anthropic" }) } : {}),
      logLevel: sdkLogLevel(config.logLevel),
    });
  }

  async createMessage(request: ModelRequest, signal: AbortSignal): Promise<Message> {
    try {
      return await this.client.beta.messages.create(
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
    } catch (err) {
      // OverloadedError (529) and GatewayTimeoutError are InternalServerError subclasses;
      // APIConnectionTimeoutError is an APIConnectionError. Everything else (bad request,
      // auth, a model id that does not exist) would fail the same way on a retry.
      if (
        err instanceof Anthropic.RateLimitError ||
        err instanceof Anthropic.InternalServerError ||
        err instanceof Anthropic.APIConnectionError
      ) {
        throw new ModelUnavailableError(err.message, { cause: err });
      }
      throw err;
    }
  }
}
