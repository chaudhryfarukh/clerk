import { describe, expect, it } from "vitest";
import { findTool, TOOL_DEFINITIONS, ToolError, type ToolContext } from "../src/agent/tools.js";
import { BusinessStore } from "../src/store/business.js";
import { openDb } from "../src/store/db.js";
import { RunStore } from "../src/store/runs.js";
import { seedIfEmpty } from "../src/store/seed.js";
import { MURABBA_INVOICE } from "./helpers.js";

function context(now = new Date("2026-12-20T09:00:00Z")): ToolContext {
  const db = openDb(":memory:");
  seedIfEmpty(db, now);
  return {
    runId: "run_t",
    business: new BusinessStore(db),
    runs: new RunStore(db),
    now,
    timeZone: "Asia/Riyadh",
    approval: null,
  };
}

function call(name: string, input: unknown, ctx: ToolContext) {
  const tool = findTool(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.parse(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return tool.run(parsed.value, ctx) as Record<string, unknown>;
}

describe("tool schemas", () => {
  it("are strict and free of keywords strict mode rejects", () => {
    for (const def of TOOL_DEFINITIONS) {
      expect(def.strict).toBe(true);
      expect(def.input_schema).toMatchObject({ type: "object", additionalProperties: false });
      expect(JSON.stringify(def.input_schema)).not.toMatch(
        /"(minimum|maximum|exclusiveMinimum|minLength|maxLength|pattern|\$schema)"/,
      );
    }
  });

  it("still enforces the stripped constraints locally", () => {
    const tool = findTool("classify_document");
    const parsed = tool?.parse({
      document_type: "invoice",
      language: "en",
      confidence: 1.5,
      rationale: "x",
    });
    expect(parsed?.ok).toBe(false);
  });
});

describe("extract_invoice_fields", () => {
  it("stores the invoice and reports a clean VAT check", () => {
    const ctx = context();
    const out = call("extract_invoice_fields", MURABBA_INVOICE, ctx);
    expect(out).toMatchObject({ total: "SAR 4,830.00", needs_review: false });
    expect(ctx.business.getInvoice(out.invoice_id as string)).toMatchObject({
      totalMinor: 483000,
      vatOk: true,
    });
  });

  it("flags a VAT mismatch for review instead of failing", () => {
    const out = call(
      "extract_invoice_fields",
      { ...MURABBA_INVOICE, vat_amount: 603, total: 4803 },
      context(),
    );
    expect(out).toMatchObject({ needs_review: true });
    expect((out.vat_check as { issues: string[] }).issues[0]).toMatch(
      /SAR 630.00, but the invoice states SAR 603.00/,
    );
  });

  it("records what was already paid and reports the balance due", () => {
    const ctx = context();
    const out = call("extract_invoice_fields", { ...MURABBA_INVOICE, amount_paid: 1830 }, ctx);
    expect(out).toMatchObject({ total: "SAR 4,830.00", balance_due: "SAR 3,000.00" });
    expect(ctx.business.getInvoice(out.invoice_id as string)).toMatchObject({
      kind: "invoice",
      amountPaidMinor: 183000,
    });
    expect(() =>
      call("extract_invoice_fields", { ...MURABBA_INVOICE, amount_paid: 4830.01 }, context()),
    ).toThrow(/amount_paid is more than the total/);
  });

  it("stores a credit note and says it is not to be paid", () => {
    const ctx = context();
    const out = call(
      "extract_invoice_fields",
      { ...MURABBA_INVOICE, document_kind: "credit_note", invoice_number: "AMS-CN-0031" },
      ctx,
    );
    expect(out).toMatchObject({ payable: false });
    expect(out).not.toHaveProperty("balance_due");
    expect(ctx.business.getInvoice(out.invoice_id as string)?.kind).toBe("credit_note");
  });

  it("rejects amounts with three decimals and due dates before issue dates", () => {
    expect(() =>
      call("extract_invoice_fields", { ...MURABBA_INVOICE, total: 4830.005 }, context()),
    ).toThrow(ToolError);
    expect(() =>
      call("extract_invoice_fields", { ...MURABBA_INVOICE, due_date: "2026-12-01" }, context()),
    ).toThrow(/due_date is before issue_date/);
  });
});

describe("schedule_payment", () => {
  it("pays an overdue invoice today in Riyadh, rolled past the Saudi weekend", () => {
    // 22:00 UTC on Thursday the 24th is already Friday the 25th in Riyadh.
    const ctx = context(new Date("2026-12-24T22:00:00Z"));
    const inv = call("extract_invoice_fields", { ...MURABBA_INVOICE, due_date: "2026-12-10" }, ctx);
    const out = call(
      "schedule_payment",
      {
        invoice_id: inv.invoice_id,
        vendor_id: "V-1001",
        amount: 4830,
        currency: "SAR",
        pay_on: null,
      },
      ctx,
    );
    expect(out.pay_on).toBe("2026-12-27");
  });

  it("falls back to payment terms when the invoice has no due date", () => {
    const ctx = context();
    const inv = call("extract_invoice_fields", { ...MURABBA_INVOICE, due_date: null }, ctx);
    const out = call(
      "schedule_payment",
      {
        invoice_id: inv.invoice_id,
        vendor_id: "V-1001",
        amount: 4830,
        currency: "SAR",
        pay_on: null,
      },
      ctx,
    );
    // 2026-12-08 + 30 days = 2027-01-07, a Thursday.
    expect(out.pay_on).toBe("2027-01-07");
  });

  it("refuses a second payment for the same invoice even without the policy", () => {
    const ctx = context();
    const inv = call("extract_invoice_fields", MURABBA_INVOICE, ctx);
    const input = {
      invoice_id: inv.invoice_id,
      vendor_id: "V-1001",
      amount: 4830,
      currency: "SAR",
      pay_on: null,
    };
    call("schedule_payment", input, ctx);
    expect(() => call("schedule_payment", input, ctx)).toThrow(/already exists/);
  });
});

describe("lookups", () => {
  it("masks vendor bank details", () => {
    const out = call("lookup_vendor", { name: "Al Murabba", tax_id: null }, context());
    const [vendor] = out.matches as Record<string, unknown>[];
    expect(vendor?.bank_hint).toBe("IBAN ending 8439");
    expect(JSON.stringify(out)).not.toContain("SA44");
  });

  it("requires at least one lookup key", () => {
    expect(() => call("lookup_vendor", { name: null, tax_id: null }, context())).toThrow(ToolError);
  });

  it("finds a customer by Arabic name", () => {
    const out = call("lookup_customer", { email: null, name: "نورة العتيبي" }, context());
    expect(out.customer).toMatchObject({ customer_id: "C-2003", language: "ar" });
  });
});

describe("tickets and routing", () => {
  it("rejects an unknown customer id and a route to a missing ticket", () => {
    const ctx = context();
    const ticket = {
      subject: "s",
      summary: "x",
      category: "billing",
      priority: "normal",
      language: "en",
    };
    expect(() => call("create_ticket", { ...ticket, customer_id: "C-0000" }, ctx)).toThrow(
      /unknown customer_id/,
    );
    expect(() =>
      call(
        "route_to_team",
        { team: "billing", subject_type: "ticket", subject_id: "tkt_x", reason: "r" },
        ctx,
      ),
    ).toThrow(/no ticket tkt_x/);
  });

  it("assigns the team when a ticket is routed", () => {
    const ctx = context();
    const { ticket_id } = call(
      "create_ticket",
      {
        customer_id: "C-2002",
        subject: "Refund",
        summary: "x",
        category: "billing",
        priority: "normal",
        language: "en",
      },
      ctx,
    );
    call(
      "route_to_team",
      { team: "billing", subject_type: "ticket", subject_id: ticket_id, reason: "refund" },
      ctx,
    );
    expect(ctx.business.getTicket(ticket_id as string)?.team).toBe("billing");
  });
});
