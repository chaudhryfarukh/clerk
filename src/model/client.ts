import type Anthropic from "@anthropic-ai/sdk";

// The beta surface is used because it carries server-side refusal fallbacks; the
// scripted model produces the same shapes so the loop cannot tell them apart.
export type Message = Anthropic.Beta.Messages.BetaMessage;
export type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
export type Tool = Anthropic.Beta.Messages.BetaTool;
export type ToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;
export type ToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
export type TextBlockParam = Anthropic.Beta.Messages.BetaTextBlockParam;

export interface ModelRequest {
  system: string;
  messages: MessageParam[];
  tools: Tool[];
}

/** One turn of a Messages-API-shaped model. Implemented by Claude and by the offline script. */
export interface ModelClient {
  readonly model: string;
  createMessage(request: ModelRequest, signal: AbortSignal): Promise<Message>;
}
