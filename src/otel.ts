import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Logger } from "./log.js";
import type { Run, RunStore, Step } from "./store/runs.js";

// A run's trace as OTLP/JSON (the body of an OTLP/HTTP export request), so it can be
// loaded into any OpenTelemetry backend. Attribute names follow the GenAI semantic
// conventions (gen_ai.*) where one exists and use clerk.* otherwise. Inputs and outputs
// stay out: they can hold document text, and the conventions make content opt-in.

const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const STATUS_UNSET = 0;
const STATUS_OK = 1;
const STATUS_ERROR = 2;

type AnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: AnyValue[] } };

export interface KeyValue {
  key: string;
  value: AnyValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: KeyValue[];
  status: { code: number; message?: string };
}

export interface OtlpTraces {
  resourceSpans: {
    resource: { attributes: KeyValue[] };
    scopeSpans: { scope: { name: string; version: string }; spans: OtlpSpan[] }[];
  }[];
}

function value(v: string | number | boolean | string[]): AnyValue {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  // OTLP/JSON carries 64-bit integers as strings.
  return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
}

function attributes(
  entries: Record<string, string | number | boolean | string[] | null | undefined>,
): KeyValue[] {
  return Object.entries(entries)
    .filter((e): e is [string, string | number | boolean | string[]] => e[1] != null)
    .map(([key, v]) => ({ key, value: value(v) }));
}

// Derived from the run id, so exporting the same run twice gives the same ids and a
// backend can de-duplicate instead of showing two traces.
function hexId(seed: string, chars: 32 | 16): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, chars);
}

export function traceIdOf(runId: string): string {
  return hexId(runId, 32);
}

function nanos(ms: number): bigint {
  // Whole milliseconds since the epoch, plus the sub-millisecond part of a latency.
  const whole = Math.floor(ms);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((ms - whole) * 1e6));
}

interface PolicyView {
  effect?: string;
  hits?: { rule: string }[];
  approval?: { approved: boolean; reviewer: string } | null;
}

function stepSpan(run: Run, step: Step, traceId: string, rootId: string): OtlpSpan {
  const start = Date.parse(step.startedAt);
  const base = {
    traceId,
    spanId: hexId(`${run.id}:${String(step.seq)}`, 16),
    parentSpanId: rootId,
    startTimeUnixNano: String(nanos(start)),
    endTimeUnixNano: String(nanos(start + step.latencyMs)),
  };
  const common = { "clerk.step.seq": step.seq, "clerk.step.status": step.status };

  if (step.kind === "model") {
    return {
      ...base,
      name: `chat ${step.name}`,
      kind: SPAN_KIND_CLIENT,
      attributes: attributes({
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": run.standInFor ? undefined : "anthropic",
        "gen_ai.request.model": step.name,
        "gen_ai.usage.input_tokens": step.inputTokens,
        "gen_ai.usage.output_tokens": step.outputTokens,
        "gen_ai.response.finish_reasons": step.status === "error" ? undefined : [step.status],
        "clerk.usage.cache_read_tokens": step.cacheReadTokens,
        "clerk.usage.cache_write_tokens": step.cacheWriteTokens,
        "clerk.cost_usd": step.costUsd,
        // A stand-in answers instantly; its span duration says nothing about Claude.
        "clerk.model.stand_in_for": run.standInFor,
        ...common,
      }),
      status:
        step.status === "error"
          ? { code: STATUS_ERROR, message: String((step.output as { error?: string }).error) }
          : { code: STATUS_UNSET },
    };
  }

  const policy = step.policy as PolicyView | null;
  if (step.kind === "tool") {
    const failed = step.status === "error" || step.status === "invalid";
    return {
      ...base,
      name: `execute_tool ${step.name}`,
      kind: SPAN_KIND_INTERNAL,
      attributes: attributes({
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": step.name,
        "clerk.policy.effect": policy?.effect,
        "clerk.policy.rules": policy?.hits?.length ? policy.hits.map((h) => h.rule) : undefined,
        "clerk.approval.reviewer": policy?.approval?.reviewer,
        ...common,
      }),
      // A blocked or held call is the policy working, not an error in the span.
      status: failed ? { code: STATUS_ERROR, message: step.status } : { code: STATUS_UNSET },
    };
  }

  const input = step.input as { reviewer?: string; reviewer_id?: string | null };
  return {
    ...base,
    name: `approval ${step.name}`,
    kind: SPAN_KIND_INTERNAL,
    attributes: attributes({
      "clerk.approval.decision": step.name,
      "clerk.approval.reviewer": input.reviewer,
      ...common,
    }),
    status: { code: STATUS_UNSET },
  };
}

/** One root span for the run and a child span per step. */
export function toOtlp(run: Run, steps: Step[]): OtlpTraces {
  const traceId = traceIdOf(run.id);
  const rootId = hexId(`${run.id}:root`, 16);
  const children = steps.map((s) => stepSpan(run, s, traceId, rootId));

  // The run's own timestamps and its steps' can come from different clocks in tests;
  // the root span covers both so no child falls outside it.
  const starts = [
    nanos(Date.parse(run.createdAt)),
    ...children.map((c) => BigInt(c.startTimeUnixNano)),
  ];
  const ends = [
    nanos(Date.parse(run.updatedAt)),
    ...children.map((c) => BigInt(c.endTimeUnixNano)),
  ];
  const min = starts.reduce((a, b) => (b < a ? b : a));
  const max = ends.reduce((a, b) => (b > a ? b : a));

  const root: OtlpSpan = {
    traceId,
    spanId: rootId,
    name: "invoke_agent clerk",
    kind: SPAN_KIND_INTERNAL,
    startTimeUnixNano: String(min),
    endTimeUnixNano: String(max),
    attributes: attributes({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "clerk",
      "gen_ai.conversation.id": run.id,
      "gen_ai.usage.input_tokens": run.inputTokens + run.cacheReadTokens + run.cacheWriteTokens,
      "gen_ai.usage.output_tokens": run.outputTokens,
      "clerk.run.id": run.id,
      "clerk.run.status": run.status,
      "clerk.run.model_calls": run.modelCalls,
      "clerk.run.active_ms": run.activeMs,
      "clerk.cost_usd": run.costUsd,
      "clerk.document.type": run.documentType,
      "clerk.document.source_name": run.sourceName,
      "clerk.failure.reason": run.failureReason,
      "clerk.requester": run.requester?.name,
      "clerk.batch.id": run.batchId,
    }),
    status:
      run.status === "completed"
        ? { code: STATUS_OK }
        : run.status === "failed"
          ? { code: STATUS_ERROR, message: run.failureReason ?? "failed" }
          : { code: STATUS_UNSET },
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: attributes({ "service.name": "clerk", "service.version": VERSION }),
        },
        scopeSpans: [{ scope: { name: "clerk", version: VERSION }, spans: [root, ...children] }],
      },
    ],
  };
}

/**
 * Sends each finished run's trace to an OTLP/HTTP endpoint (CLERK_OTLP_ENDPOINT). Best
 * effort: a failed export is logged and dropped, because the trace stays in SQLite and
 * `clerk trace <id> --otel` can produce it again.
 */
export class OtlpExporter {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly target: { url: string; headers: Record<string, string> },
    private readonly runs: RunStore,
    private readonly log: Logger,
  ) {}

  export(run: Run): void {
    const body = JSON.stringify(toOtlp(run, this.runs.steps(run.id)));
    const sent = this.send(run.id, body).finally(() => this.pending.delete(sent));
    this.pending.add(sent);
  }

  /** Waits for exports already started, for processes about to exit. */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  private async send(runId: string, body: string): Promise<void> {
    try {
      const res = await fetch(this.target.url, {
        method: "POST",
        headers: { ...this.target.headers, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      this.log.debug({ runId }, "trace exported");
    } catch (err) {
      this.log.warn({ runId, err: (err as Error).message }, "trace export failed");
    }
  }
}
