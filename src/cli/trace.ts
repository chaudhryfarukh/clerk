import { styleText } from "node:util";
import type { Run, Step } from "../store/runs.js";

type Style = Parameters<typeof styleText>[0];

const STATUS_STYLE: Record<string, Style> = {
  completed: "green",
  ok: "green",
  approved: "green",
  end_turn: "green",
  awaiting_approval: "yellow",
  running: "blue",
  tool_use: "blue",
  failed: "red",
  blocked: "red",
  rejected: "red",
  error: "red",
  invalid: "red",
  replayed: "dim",
};

interface PolicyView {
  effect?: string;
  hits?: { rule: string; reason: string }[];
  approval?: { reviewer: string } | null;
}

// Sub-millisecond tool calls are common against SQLite; rounding them all to "0 ms" hides
// the difference between a lookup and a write.
function ms(n: number): string {
  if (n >= 10) return `${Math.round(n)} ms`;
  return n < 0.1 ? "<0.1 ms" : `${n.toFixed(1)} ms`;
}

function compact(value: unknown, max: number): string {
  const text = JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function modelOutput(step: Step): string {
  const content = (step.output as { content?: Record<string, unknown>[] } | null)?.content ?? [];
  return content
    .map((block) => {
      if (block.type === "tool_use") return `-> ${String(block.name)}`;
      if (block.type === "text") return `"${String(block.text).replace(/\s+/g, " ")}"`;
      return `[${String(block.type)}]`;
    })
    .join("  ");
}

/** Renders a run and its steps for a terminal. */
export function formatTrace(
  run: Run,
  steps: Step[],
  options: { color: boolean; width?: number | undefined },
): string {
  const paint = (style: Style, text: string) =>
    options.color ? styleText(style, text, { validateStream: false }) : text;
  const width = options.width ?? 160;
  const int = (n: number | null) => (n ?? 0).toLocaleString("en-US");
  const usd = (n: number | null) => (n === null ? "n/a" : `$${n.toFixed(4)}`);
  const status = (s: string) => paint(STATUS_STYLE[s] ?? "white", s.padEnd(18));
  const tokensIn = run.inputTokens + run.cacheReadTokens + run.cacheWriteTokens;
  const cost = run.standInFor
    ? `est. cost ${usd(run.costUsd)} at ${run.standInFor} prices`
    : `cost ${usd(run.costUsd)}`;

  const lines: string[] = [
    `${paint("bold", run.id)}  ${run.sourceName ?? ""}${run.requester ? `  submitted by ${run.requester.name}` : ""}`,
    `status ${status(run.status).trimEnd()}  type ${run.documentType ?? "-"}  model ${run.model}`,
    paint(
      "dim",
      `model calls ${run.modelCalls}  tokens ${int(tokensIn)} in / ${int(run.outputTokens)} out  ${cost}  active ${run.activeMs} ms`,
    ),
    "",
  ];

  const indent = "       ";
  const room = Math.max(40, width - 16);
  for (const step of steps) {
    const seq = paint("dim", String(step.seq).padStart(3));
    // A stand-in model answers instantly; its timing says nothing about Claude's.
    const standIn = step.kind === "model" && run.standInFor !== null;
    const latency = (standIn ? "—" : ms(step.latencyMs)).padStart(8);
    const usage =
      step.kind === "model"
        ? `  ${int(step.inputTokens)}/${int(step.outputTokens)} tok  ${usd(step.costUsd)}`
        : "";
    lines.push(
      `${seq}  ${step.kind.padEnd(10)}${paint("bold", step.name.padEnd(24))} ${status(step.status)}${latency}${usage}`,
    );

    if (step.kind === "model") {
      const out = modelOutput(step);
      if (out) lines.push(`${indent}${paint("dim", "out")}     ${out.slice(0, room)}`);
    } else {
      if (step.input !== null) {
        lines.push(`${indent}${paint("dim", "input")}   ${compact(step.input, room)}`);
      }
      if (step.output !== null) {
        lines.push(`${indent}${paint("dim", "output")}  ${compact(step.output, room)}`);
      }
    }
    const policy = step.policy as PolicyView | null;
    for (const hit of policy?.hits ?? []) {
      lines.push(
        `${indent}${paint("yellow", "policy")}  ${policy?.effect ?? ""} ${hit.rule}: ${hit.reason}`,
      );
    }
    if (policy?.approval) {
      lines.push(`${indent}${paint("dim", "by")}      ${policy.approval.reviewer}`);
    }
  }

  lines.push("");
  if (run.summary) lines.push(`${paint("bold", "summary")} ${run.summary}`);
  if (run.failureReason) {
    lines.push(`${paint("red", "failed")} ${run.failureReason}: ${run.failureDetail ?? ""}`);
  }
  if (run.retryable) {
    lines.push(`${paint("yellow", "retry")}   clerk retry ${run.id}`);
  }
  if (run.status === "awaiting_approval") {
    lines.push(
      `${paint("yellow", "waiting")} clerk approve ${run.id} [--note "..."]`,
      `        clerk reject ${run.id} --reason "..."`,
      `        (both read your token from CLERK_REVIEWER_TOKEN)`,
    );
  }
  return lines.join("\n");
}
