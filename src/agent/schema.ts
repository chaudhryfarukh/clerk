import { z } from "zod";
import type { Tool } from "../model/client.js";

// Strict tool use rejects numeric and length constraints. Zod still enforces them
// locally; the JSON schema sent to the model just loses them.
const UNSUPPORTED = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
]);

function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSUPPORTED.has(key) || key === "$schema") continue;
    out[key] = strip(value);
  }
  return out;
}

export function toolDefinition(name: string, description: string, input: z.ZodObject): Tool {
  const schema = strip(z.toJSONSchema(input, { io: "input" })) as Tool["input_schema"];
  return { name, description, input_schema: schema, strict: true };
}
