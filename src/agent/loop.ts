import { localDate } from "../domain/calendar.js";
import { redact, redactText } from "../domain/redact.js";
import type { Logger } from "../log.js";
import {
  ModelUnavailableError,
  type ContentBlock,
  type Message,
  type MessageParam,
  type ModelClient,
  type TextBlockParam,
  type ToolResultBlockParam,
  type ToolUseBlock,
} from "../model/client.js";
import { totalTokens, usageOf } from "../model/pricing.js";
import type { BusinessStore } from "../store/business.js";
import type { Run, RunStore } from "../store/runs.js";
import type { WebhookEvent } from "../webhooks.js";
import { approverFor, evaluate, type Decision } from "./policy.js";
import { firstMessage, SYSTEM_PROMPT } from "./prompt.js";
import {
  findTool,
  TOOL_DEFINITIONS,
  TOOLS,
  ToolError,
  type AgentTool,
  type Approval,
  type ToolContext,
} from "./tools.js";

export interface Budget {
  maxSteps: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface AgentDeps {
  model: ModelClient;
  business: BusinessStore;
  runs: RunStore;
  budget: Budget;
  timeZone: string;
  log: Logger;
  now?: () => Date;
  /** Called inside the transaction that pauses or resumes a run, so it can enqueue a webhook. */
  notify?: (event: WebhookEvent) => void;
  approvalTtlMs?: number | null;
  /** Called once a run completes or fails, after its last step is written. */
  onFinished?: (run: Run) => void;
}

interface WaitingCall {
  id: string;
  name: string;
  input: unknown;
  decision: Decision;
}

/** A turn whose tool calls are partly resolved, held while a human decides the rest. */
interface PendingTurn {
  order: string[];
  results: Record<string, ToolResultBlockParam>;
  waiting: WaitingCall[];
}

/**
 * Everything needed to continue a run. The message history is kept exactly as the
 * model returned it (thinking blocks included); editing it would invalidate the
 * model's earlier reasoning.
 */
export interface RunState {
  messages: MessageParam[];
  pending: PendingTurn | null;
}

export function initialState(document: string, sourceName: string | null, today: string): RunState {
  return {
    messages: [{ role: "user", content: firstMessage(document, sourceName, today) }],
    pending: null,
  };
}

function errorResult(id: string, text: string): ToolResultBlockParam {
  return { type: "tool_result", tool_use_id: id, content: text, is_error: true };
}

function traceContent(content: ContentBlock[]): unknown[] {
  return content.map((block) => {
    switch (block.type) {
      case "text":
        return { type: "text", text: block.text };
      case "tool_use":
        return { type: "tool_use", id: block.id, name: block.name, input: block.input };
      case "thinking":
        // Signatures are opaque and the text is empty unless display is enabled.
        return { type: "thinking", chars: block.thinking.length };
      default:
        return { type: block.type };
    }
  });
}

function toolUsesIn(message: MessageParam | undefined): ToolUseBlock[] {
  if (message?.role !== "assistant" || typeof message.content === "string") return [];
  return message.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
}

function finalText(message: Message): string {
  return message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export class Agent {
  private readonly now: () => Date;

  constructor(private readonly deps: AgentDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  today(): string {
    return localDate(this.now(), this.deps.timeZone);
  }

  /** The role needed to approve what a paused run is waiting on. */
  approverFor(runId: string): "reviewer" | "admin" {
    const state = this.deps.runs.loadState(runId) as RunState;
    return approverFor(state.pending?.waiting.map((w) => w.decision) ?? []);
  }

  /**
   * Runs from the persisted state until the run completes, fails or pauses for approval.
   * The state may be a checkpoint left by a process that stopped mid-turn; see loop().
   */
  async run(runId: string, signal?: AbortSignal): Promise<Run> {
    return this.guard(runId, () =>
      this.loop(runId, this.deps.runs.loadState(runId) as RunState, signal),
    );
  }

  /**
   * Applies a reviewer's decision to a paused run and continues it. The caller must
   * have claimed the run with RunStore.claimForResume first.
   */
  async resume(runId: string, approval: Approval, signal?: AbortSignal): Promise<Run> {
    return this.guard(runId, () => {
      const state = this.deps.runs.loadState(runId) as RunState;
      const pending = state.pending;
      if (!pending) throw new Error(`run ${runId} has no pending tool calls`);

      const calls = pending.waiting.map((c) => c.name);
      this.deps.business.transaction(() => {
        this.deps.runs.appendStep(runId, {
          kind: "approval",
          name: approval.expired ? "expired" : approval.approved ? "approved" : "rejected",
          status: approval.approved ? "approved" : "rejected",
          input: {
            reviewer: approval.reviewer,
            reviewer_id: approval.reviewerId ?? null,
            note: approval.note,
          },
          output: { calls },
          latencyMs: 0,
          startedAt: this.now(),
        });
        this.deps.notify?.({
          type: "run.decided",
          data: {
            run_id: runId,
            decision: approval.expired ? "expired" : approval.approved ? "approved" : "rejected",
            reviewer: approval.reviewer,
            note: approval.note === null ? null : redactText(approval.note),
            calls,
          },
        });
      });

      for (const call of pending.waiting) {
        pending.results[call.id] = this.resolve(runId, call, approval);
      }

      // Reviewer words travel as user text after the results, never inside a tool_result.
      const content: (ToolResultBlockParam | TextBlockParam)[] = pending.order.map(
        (id) => pending.results[id] ?? errorResult(id, "no result recorded"),
      );
      if (approval.note) {
        content.push({
          type: "text",
          text: `Note from reviewer ${approval.reviewer}: ${approval.note}`,
        });
      }
      state.messages.push({ role: "user", content });
      state.pending = null;
      this.deps.log.info({ runId, approved: approval.approved }, "run resumed");
      return this.loop(runId, state, signal);
    });
  }

  private async guard(runId: string, body: () => Promise<Run>): Promise<Run> {
    let run: Run;
    try {
      run = await body();
    } catch (err) {
      // Expected failures are handled inside the loop; this is for bugs and broken storage.
      this.deps.log.error({ runId, err }, "run crashed");
      const current = this.deps.runs.get(runId);
      if (current && (current.status === "running" || current.status === "awaiting_approval")) {
        this.deps.runs.finish(
          runId,
          { status: "failed", reason: "internal_error", detail: (err as Error).message },
          current.activeMs,
        );
      }
      run = this.deps.runs.mustGet(runId);
    }
    if (run.status === "completed" || run.status === "failed") {
      try {
        this.deps.onFinished?.(run);
      } catch (err) {
        this.deps.log.warn({ runId, err }, "onFinished hook failed");
      }
    }
    return run;
  }

  private async loop(runId: string, state: RunState, signal?: AbortSignal): Promise<Run> {
    const { runs, budget, model, log } = this.deps;
    const run = runs.mustGet(runId);
    const segmentStart = performance.now();
    const activeMs = () => Math.round(run.activeMs + performance.now() - segmentStart);
    let modelCalls = run.modelCalls;
    let tokens = totalTokens(run);

    const fail = (reason: string, detail: string, retryable = false): Run => {
      runs.finish(runId, { status: "failed", reason, detail, retryable }, activeMs());
      log.warn({ runId, reason, retryable }, "run failed");
      return runs.mustGet(runId);
    };

    for (;;) {
      // Normally the model's last turn was just appended. After a crash it can also be a
      // checkpointed turn whose results never got saved; dispatching it again is safe
      // because calls that already ran are answered from the execution ledger.
      const uses = toolUsesIn(state.messages.at(-1));
      if (uses.length > 0) {
        const turn: PendingTurn = { order: uses.map((u) => u.id), results: {}, waiting: [] };
        // Sequential on purpose: tools write to the same database and later calls in a
        // turn may depend on earlier ones.
        for (const use of uses) {
          const outcome = this.dispatch(runId, use);
          if ("tool_use_id" in outcome) turn.results[use.id] = outcome;
          else turn.waiting.push(outcome);
        }
        if (turn.waiting.length > 0) {
          state.pending = turn;
          this.deps.business.transaction(() => {
            runs.pause(runId, state, activeMs(), this.now());
            this.deps.notify?.(this.awaitingEvent(runId, turn.waiting));
          });
          log.info({ runId, tools: turn.waiting.map((w) => w.name) }, "run awaiting approval");
          return runs.mustGet(runId);
        }
        state.pending = null;
        state.messages.push({
          role: "user",
          content: turn.order.map(
            (id) => turn.results[id] ?? errorResult(id, "no result recorded"),
          ),
        });
      }

      if (modelCalls >= budget.maxSteps) {
        return fail("step_budget", `stopped after ${modelCalls} model calls`);
      }
      if (tokens >= budget.maxTokens) {
        return fail("token_budget", `used ${tokens} of ${budget.maxTokens} tokens`);
      }
      const remaining = budget.timeoutMs - activeMs();
      if (remaining <= 0) return fail("timeout", `exceeded ${budget.timeoutMs} ms of run time`);
      if (signal?.aborted) return fail("interrupted", "shutting down", true);

      const deadline = AbortSignal.timeout(remaining);
      const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const startedAt = this.now();
      const t0 = performance.now();
      let message: Message;
      try {
        message = await model.createMessage(
          { system: SYSTEM_PROMPT, messages: state.messages, tools: TOOL_DEFINITIONS },
          callSignal,
        );
      } catch (err) {
        runs.appendStep(runId, {
          kind: "model",
          name: model.model,
          status: "error",
          input: { messages: state.messages.length },
          output: { error: (err as Error).message },
          latencyMs: performance.now() - t0,
          startedAt,
        });
        if (signal?.aborted) return fail("interrupted", "shutting down", true);
        if (deadline.aborted) return fail("timeout", `exceeded ${budget.timeoutMs} ms of run time`);
        if (err instanceof ModelUnavailableError) {
          return fail("model_unavailable", err.message, true);
        }
        return fail("model_error", (err as Error).message);
      }

      const usage = usageOf(message, model.standInFor);
      modelCalls++;
      tokens += totalTokens(usage);
      runs.appendStep(runId, {
        kind: "model",
        name: message.model,
        status: message.stop_reason ?? "unknown",
        input: { messages: state.messages.length },
        output: { content: traceContent(message.content) },
        latencyMs: performance.now() - t0,
        usage,
        startedAt,
      });
      state.messages.push({ role: "assistant", content: message.content });
      runs.saveState(runId, state);

      switch (message.stop_reason) {
        case "tool_use":
        case "pause_turn":
          continue;
        case "end_turn":
        case "stop_sequence": {
          const summary = finalText(message) || "(no summary)";
          runs.finish(runId, { status: "completed", summary }, activeMs());
          log.info({ runId, modelCalls }, "run completed");
          return runs.mustGet(runId);
        }
        case "refusal":
          return fail("refusal", message.stop_details?.category ?? "declined by the model");
        case "max_tokens":
          return fail("max_tokens", "response was cut off at max_tokens");
        default:
          return fail("unexpected_stop", String(message.stop_reason));
      }
    }
  }

  private awaitingEvent(runId: string, waiting: WaitingCall[]): WebhookEvent {
    const run = this.deps.runs.mustGet(runId);
    const ttl = this.deps.approvalTtlMs;
    return {
      type: "run.awaiting_approval",
      data: {
        run_id: runId,
        expires_at: ttl ? new Date(this.now().getTime() + ttl).toISOString() : null,
        source_name: run.sourceName,
        document_type: run.documentType,
        requester: run.requester?.name ?? null,
        approver_role: approverFor(waiting.map((w) => w.decision)),
        held: waiting.map((w) => ({
          tool: w.name,
          input: redact(w.input),
          rules: w.decision.hits.map((h) => ({ rule: h.rule, reason: h.reason })),
        })),
      },
    };
  }

  private context(runId: string, approval: Approval | null): ToolContext {
    return {
      runId,
      business: this.deps.business,
      runs: this.deps.runs,
      now: this.now(),
      timeZone: this.deps.timeZone,
      approval,
    };
  }

  private dispatch(runId: string, use: ToolUseBlock): ToolResultBlockParam | WaitingCall {
    const trace = (status: string, output: unknown, policy?: Decision) => {
      this.deps.runs.appendStep(runId, {
        kind: "tool",
        name: use.name,
        status,
        input: use.input,
        output,
        policy,
        latencyMs: 0,
        startedAt: this.now(),
      });
    };

    const recorded = this.deps.runs.recordedExecution(runId, use.id);
    if (recorded) {
      // Real tool_use ids are unique per response; a clash means the model client is broken.
      if (recorded.tool !== findTool(use.name)?.name) {
        throw new Error(`tool_use id ${use.id} was already used for ${recorded.tool}`);
      }
      trace("replayed", { is_error: recorded.isError });
      return {
        type: "tool_result",
        tool_use_id: use.id,
        content: recorded.content,
        ...(recorded.isError ? { is_error: true } : {}),
      };
    }

    const tool = findTool(use.name);
    if (!tool) {
      const message = `unknown tool "${use.name}"; available: ${TOOLS.map((t) => t.name).join(", ")}`;
      trace("invalid", { error: message });
      return errorResult(use.id, message);
    }
    const parsed = tool.parse(use.input);
    if (!parsed.ok) {
      trace("invalid", { error: parsed.error });
      return errorResult(use.id, `invalid input for ${tool.name}:\n${parsed.error}`);
    }

    const decision = evaluate(tool.name, parsed.value, {
      business: this.deps.business,
      today: this.today(),
    });
    if (decision.effect === "deny") {
      trace("blocked", null, decision);
      return errorResult(use.id, blockedMessage(decision));
    }
    if (decision.effect === "require_approval") {
      trace("awaiting_approval", null, decision);
      return { id: use.id, name: tool.name, input: parsed.value, decision };
    }
    return this.execute(runId, use.id, tool, parsed.value, null, decision);
  }

  private resolve(runId: string, call: WaitingCall, approval: Approval): ToolResultBlockParam {
    const tool = findTool(call.name);
    if (!tool) throw new Error(`tool ${call.name} disappeared while the run was paused`);

    // An approval request is answered either way; the decision is its result.
    if (tool.name === "request_human_approval") {
      return this.execute(runId, call.id, tool, call.input, approval, call.decision);
    }
    if (!approval.approved) {
      this.deps.runs.appendStep(runId, {
        kind: "tool",
        name: tool.name,
        status: "rejected",
        input: call.input,
        output: null,
        policy: call.decision,
        latencyMs: 0,
        startedAt: this.now(),
      });
      return errorResult(
        call.id,
        approval.expired
          ? `Not executed: no reviewer decided in time. ${approval.note ?? ""}`.trim()
          : `Not executed: reviewer ${approval.reviewer} rejected this call.`,
      );
    }
    // Approval satisfies the holds, not the blocks. Something may have changed while the
    // run waited (another run paid the same invoice), so the deny rules run again.
    const decision = evaluate(tool.name, call.input, {
      business: this.deps.business,
      today: this.today(),
    });
    if (decision.effect === "deny") {
      this.deps.runs.appendStep(runId, {
        kind: "tool",
        name: tool.name,
        status: "blocked",
        input: call.input,
        output: null,
        policy: decision,
        latencyMs: 0,
        startedAt: this.now(),
      });
      return errorResult(call.id, blockedMessage(decision));
    }
    return this.execute(runId, call.id, tool, call.input, approval, decision);
  }

  private execute(
    runId: string,
    useId: string,
    tool: AgentTool,
    input: unknown,
    approval: Approval | null,
    decision: Decision,
  ): ToolResultBlockParam {
    const { business, runs } = this.deps;
    const startedAt = this.now();
    const t0 = performance.now();
    // The tool's writes, the ledger entry and the trace step commit together, so a crash
    // cannot leave a payment behind without the record that stops it being made again.
    return business.transaction(() => {
      let output: unknown;
      let content: string;
      let isError = false;
      try {
        // A nested transaction is a savepoint: a tool that fails leaves no partial writes.
        output = business.transaction(() => tool.run(input, this.context(runId, approval)));
        content = JSON.stringify(output);
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        output = { error: err.message };
        content = err.message;
        isError = true;
      }
      runs.recordExecution(runId, useId, { tool: tool.name, content, isError });
      runs.appendStep(runId, {
        kind: "tool",
        name: tool.name,
        status: isError ? "error" : "ok",
        input,
        output,
        policy: decision.hits.length > 0 || approval ? { ...decision, approval } : undefined,
        latencyMs: performance.now() - t0,
        startedAt,
      });
      return isError
        ? errorResult(useId, content)
        : { type: "tool_result", tool_use_id: useId, content };
    });
  }
}

function blockedMessage(decision: Decision): string {
  const reasons = decision.hits.map((h) => `${h.rule}: ${h.reason}`).join("\n");
  return `Blocked by policy; nothing was executed.\n${reasons}`;
}
