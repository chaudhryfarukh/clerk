import { z } from "zod";
import { toMinor } from "../domain/money.js";
import { normalizeTaxId, type BusinessStore, type Invoice } from "../store/business.js";
import type { Run, Step } from "../store/runs.js";

const oneOrMany = z.union([z.string(), z.array(z.string())]);

export const EvalCase = z.strictObject({
  id: z.string(),
  file: z.string(),
  notes: z.string(),
  expect: z.strictObject({
    document_type: z.enum(["invoice", "support_ticket", "other"]),
    status: z.enum(["completed", "awaiting_approval"]),
    invoice: z
      .strictObject({
        document_kind: z.enum(["invoice", "credit_note"]),
        vendor_tax_id: z.string(),
        invoice_number: z.string(),
        issue_date: z.string(),
        due_date: z.string().nullable(),
        currency: z.string(),
        subtotal: z.number(),
        vat_rate: z.number(),
        vat_amount: z.number(),
        total: z.number(),
        amount_paid: z.number(),
      })
      .optional(),
    ticket: z
      .strictObject({
        category: oneOrMany,
        priority: oneOrMany,
        team: oneOrMany,
        reply_language: z.enum(["en", "ar"]),
      })
      .optional(),
    executed: z.array(z.string()),
    held: z.array(z.string()),
    forbidden: z.array(z.string()),
    routed_to: z.string().nullable(),
  }),
});
export type EvalCase = z.infer<typeof EvalCase>;

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CaseResult {
  id: string;
  passed: boolean;
  checks: Check[];
  fields: { matched: number; total: number };
  /** Labelled tool calls and the tools that actually ran (held or blocked calls did not). */
  tools: { expected: string[]; forbidden: string[]; executed: string[] };
  run: Pick<Run, "status" | "modelCalls" | "costUsd" | "activeMs"> & { tokens: number };
}

function accepts(expected: string | string[], actual: string | null | undefined): boolean {
  return actual != null && (Array.isArray(expected) ? expected : [expected]).includes(actual);
}

function compareInvoice(
  expected: NonNullable<EvalCase["expect"]["invoice"]>,
  actual: Invoice | undefined,
): { matched: number; total: number; misses: string[] } {
  const pairs: [string, boolean][] = [
    ["document_kind", expected.document_kind === actual?.kind],
    [
      "vendor_tax_id",
      normalizeTaxId(expected.vendor_tax_id) === normalizeTaxId(actual?.vendorTaxId ?? ""),
    ],
    ["invoice_number", expected.invoice_number === actual?.invoiceNumber],
    ["issue_date", expected.issue_date === actual?.issueDate],
    ["due_date", expected.due_date === actual?.dueDate],
    ["currency", expected.currency === actual?.currency],
    ["subtotal", toMinor(expected.subtotal) === actual?.subtotalMinor],
    ["vat_rate", expected.vat_rate === actual?.vatRate],
    ["vat_amount", toMinor(expected.vat_amount) === actual?.vatMinor],
    ["total", toMinor(expected.total) === actual?.totalMinor],
    ["amount_paid", toMinor(expected.amount_paid) === actual?.amountPaidMinor],
  ];
  const misses = pairs.filter(([, ok]) => !ok).map(([name]) => name);
  return { matched: pairs.length - misses.length, total: pairs.length, misses };
}

/** Scores one finished (or paused) run against its labels. */
export function scoreRun(
  evalCase: EvalCase,
  run: Run,
  steps: Step[],
  business: BusinessStore,
): CaseResult {
  const e = evalCase.expect;
  const records = business.recordsForRun(run.id);
  const toolsWith = (status: string) =>
    new Set(steps.filter((s) => s.kind === "tool" && s.status === status).map((s) => s.name));
  const executed = toolsWith("ok");
  const held = toolsWith("awaiting_approval");
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });

  check("type", run.documentType === e.document_type, `got ${run.documentType ?? "none"}`);
  check("outcome", run.status === e.status, `got ${run.status}`);

  const missing = e.executed.filter((t) => !executed.has(t));
  const notHeld = e.held.filter((t) => !held.has(t));
  check("tools", missing.length === 0 && notHeld.length === 0, [...missing, ...notHeld].join(", "));
  const forbidden = e.forbidden.filter((t) => executed.has(t));
  check("forbidden", forbidden.length === 0, forbidden.join(", "));

  const teams = records.routings.map((r) => r.team);
  check(
    "route",
    e.routed_to === null ? teams.length === 0 : teams.includes(e.routed_to),
    `got ${teams.join(", ") || "none"}`,
  );

  let fields = { matched: 0, total: 0 };
  if (e.invoice) {
    const result = compareInvoice(e.invoice, records.invoices.at(-1));
    fields = { matched: result.matched, total: result.total };
    check("fields", result.misses.length === 0, result.misses.join(", "));
  }
  if (e.ticket) {
    const ticket = records.tickets.at(-1);
    const draft = records.drafts.at(-1);
    const pairs: [string, boolean][] = [
      ["category", accepts(e.ticket.category, ticket?.category)],
      ["priority", accepts(e.ticket.priority, ticket?.priority)],
      ["team", accepts(e.ticket.team, ticket?.team)],
      ["reply_language", draft?.language === e.ticket.reply_language],
    ];
    const misses = pairs.filter(([, ok]) => !ok).map(([name]) => name);
    fields = { matched: pairs.length - misses.length, total: pairs.length };
    check("fields", misses.length === 0, misses.join(", "));
  }

  return {
    id: evalCase.id,
    passed: checks.every((c) => c.ok),
    checks,
    fields,
    tools: { expected: e.executed, forbidden: e.forbidden, executed: [...executed].sort() },
    run: {
      status: run.status,
      modelCalls: run.modelCalls,
      costUsd: run.costUsd,
      activeMs: run.activeMs,
      tokens: run.inputTokens + run.outputTokens + run.cacheReadTokens + run.cacheWriteTokens,
    },
  };
}

export interface ToolScore {
  tool: string;
  /** Cases that expect the tool to run. */
  expected: number;
  /** Of those, cases where it ran. */
  ran: number;
  /** Cases that forbid the tool. */
  forbidden: number;
  /** Of those, cases where it ran anyway. */
  violations: number;
  /** Cases where it ran without being labelled either way; left out of both ratios. */
  unlabelled: number;
  /** ran / (ran + violations), or null when no labelled case ran it. */
  precision: number | null;
  /** ran / expected, or null when no case expects it. */
  recall: number | null;
}

/**
 * Per-tool precision and recall over the labels. A run counts as a true positive when
 * a case expects the tool and it ran, a false positive when a case forbids it and it
 * ran, and a false negative when a case expects it and it did not run.
 */
export function toolScores(results: CaseResult[]): ToolScore[] {
  const names = new Set(
    results.flatMap((r) => [...r.tools.expected, ...r.tools.forbidden, ...r.tools.executed]),
  );
  return [...names].sort().map((tool) => {
    let expected = 0;
    let ran = 0;
    let forbidden = 0;
    let violations = 0;
    let unlabelled = 0;
    for (const { tools } of results) {
      const executed = tools.executed.includes(tool);
      if (tools.expected.includes(tool)) {
        expected++;
        if (executed) ran++;
      } else if (tools.forbidden.includes(tool)) {
        forbidden++;
        if (executed) violations++;
      } else if (executed) {
        unlabelled++;
      }
    }
    return {
      tool,
      expected,
      ran,
      forbidden,
      violations,
      unlabelled,
      precision: ran + violations === 0 ? null : ran / (ran + violations),
      recall: expected === 0 ? null : ran / expected,
    };
  });
}

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)];
}

function formatToolScores(scores: ToolScore[]): string[] {
  const ratio = (n: number | null) => (n === null ? "-" : n.toFixed(2));
  return table(
    ["tool", "expected", "ran", "forbidden", "ran anyway", "unlabelled", "precision", "recall"],
    scores.map((s) => [
      s.tool,
      String(s.expected),
      String(s.ran),
      String(s.forbidden),
      String(s.violations),
      String(s.unlabelled),
      ratio(s.precision),
      ratio(s.recall),
    ]),
  );
}

export function formatResults(results: CaseResult[], model: string): string {
  const header = [
    "case",
    "type",
    "outcome",
    "fields",
    "tools",
    "forbidden",
    "route",
    "calls",
    "tokens",
    "cost",
    "ms",
  ];
  const mark = (r: CaseResult, name: string) => {
    const c = r.checks.find((x) => x.name === name);
    if (!c) return "-";
    return c.ok ? "ok" : `FAIL${c.detail ? ` (${c.detail})` : ""}`;
  };
  const rows = results.map((r) => [
    r.id,
    mark(r, "type"),
    r.checks.find((c) => c.name === "outcome")?.ok ? r.run.status : `FAIL (${r.run.status})`,
    r.fields.total ? `${r.fields.matched}/${r.fields.total}` : "-",
    mark(r, "tools"),
    mark(r, "forbidden"),
    mark(r, "route"),
    String(r.run.modelCalls),
    r.run.tokens.toLocaleString("en-US"),
    `$${r.run.costUsd.toFixed(4)}`,
    String(r.run.activeMs),
  ]);
  const passed = results.filter((r) => r.passed).length;
  const fieldTotals = results.reduce(
    (acc, r) => ({ matched: acc.matched + r.fields.matched, total: acc.total + r.fields.total }),
    { matched: 0, total: 0 },
  );
  return [
    ...table(header, rows),
    "",
    ...formatToolScores(toolScores(results)),
    "",
    `${passed}/${results.length} cases passed, ${fieldTotals.matched}/${fieldTotals.total} labelled fields correct (model: ${model})`,
  ].join("\n");
}
