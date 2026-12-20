import { beforeEach, describe, expect, it } from "vitest";
import { approverFor, evaluate, type PolicyContext } from "../src/agent/policy.js";
import { BusinessStore, type Invoice } from "../src/store/business.js";
import { openDb } from "../src/store/db.js";
import { seedIfEmpty } from "../src/store/seed.js";

let business: BusinessStore;
let ctx: PolicyContext;

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  const inv: Invoice = {
    id: `inv_${String(Math.random()).slice(2, 8)}`,
    runId: "run_t",
    vendorName: "Al Murabba Office Supplies Est.",
    vendorTaxId: "302147896500003",
    invoiceNumber: "AMS-2026-0587",
    issueDate: "2026-12-08",
    dueDate: "2027-01-07",
    currency: "SAR",
    jurisdiction: "SA",
    subtotalMinor: 420000,
    vatRate: 15,
    vatMinor: 63000,
    totalMinor: 483000,
    kind: "invoice",
    amountPaidMinor: 0,
    vatOk: true,
    vatIssues: [],
    ...overrides,
  };
  business.insertInvoice(inv);
  return inv;
}

function pay(inv: Invoice, overrides: Record<string, unknown> = {}) {
  return evaluate(
    "schedule_payment",
    {
      invoice_id: inv.id,
      vendor_id: "V-1001",
      amount: inv.totalMinor / 100,
      currency: inv.currency,
      pay_on: null,
      ...overrides,
    },
    ctx,
  );
}

const rules = (d: ReturnType<typeof evaluate>) => d.hits.map((h) => h.rule);

beforeEach(() => {
  const db = openDb(":memory:");
  seedIfEmpty(db, new Date("2026-12-20T09:00:00Z"));
  business = new BusinessStore(db);
  ctx = { business, today: "2026-12-20" };
});

describe("payment policy", () => {
  it("allows a clean payment to a known vendor", () => {
    expect(pay(invoice())).toEqual({ effect: "allow", hits: [] });
  });

  it("blocks unknown and suspended vendors", () => {
    expect(rules(pay(invoice(), { vendor_id: "V-9999" }))).toEqual(["payment.vendor_known"]);
    const barsha = invoice({ vendorTaxId: "100736218400003", currency: "AED" });
    expect(rules(pay(barsha, { vendor_id: "V-1007" }))).toEqual(["payment.vendor_active"]);
  });

  it("blocks paying an invoice that was never extracted", () => {
    const d = evaluate(
      "schedule_payment",
      { invoice_id: "inv_missing", vendor_id: "V-1001", amount: 10, currency: "SAR", pay_on: null },
      ctx,
    );
    expect(d.effect).toBe("deny");
    expect(rules(d)).toEqual(["payment.invoice_exists"]);
  });

  it("blocks an amount or currency that differs from the invoice total", () => {
    expect(rules(pay(invoice(), { amount: 4830.01 }))).toEqual(["payment.amount_matches_invoice"]);
    expect(rules(pay(invoice(), { currency: "USD" }))).toContain("payment.amount_matches_invoice");
  });

  it("expects the balance due when part of the invoice was paid in advance", () => {
    const partPaid = invoice({ amountPaidMinor: 183000 });
    expect(pay(partPaid, { amount: 3000 })).toEqual({ effect: "allow", hits: [] });
    const full = pay(partPaid, { amount: 4830 });
    expect(rules(full)).toEqual(["payment.amount_matches_invoice"]);
    expect(full.hits[0]?.reason).toBe(
      "payment of SAR 4,830.00 does not equal the balance due SAR 3,000.00 (total SAR 4,830.00 less SAR 1,830.00 already paid)",
    );
    const prepaid = pay(invoice({ amountPaidMinor: 483000 }), { amount: 4830 });
    expect(prepaid.hits[0]?.reason).toBe(
      "nothing is due: AMS-2026-0587 was paid in full in advance",
    );
  });

  it("never pays a credit note, whatever the amount", () => {
    const credit = invoice({ kind: "credit_note" });
    const decision = pay(credit);
    expect(decision.effect).toBe("deny");
    expect(rules(decision)).toEqual(["payment.not_credit_note"]);
  });

  it("blocks when the invoice's tax id belongs to someone else", () => {
    const d = pay(invoice({ vendorTaxId: "310000000000003" }));
    expect(rules(d)).toEqual(["payment.vendor_matches_invoice"]);
  });

  it("blocks invoices that failed the VAT check", () => {
    const d = pay(invoice({ vatOk: false, vatIssues: ["15% of SAR 100.00 is SAR 15.00"] }));
    expect(d.effect).toBe("deny");
    expect(d.hits[0]?.reason).toMatch(/VAT check failed: 15% of SAR 100.00/);
  });

  it("blocks a duplicate invoice number from the same vendor", () => {
    const d = pay(
      invoice({
        invoiceNumber: "AMS-2026-0412",
        subtotalMinor: 270000,
        vatMinor: 40500,
        totalMinor: 310500,
      }),
    );
    expect(rules(d)).toEqual(["payment.not_duplicate"]);
    expect(d.hits[0]?.reason).toMatch(/already paid \(payment pay_seed_0412/);
  });

  it("holds payments above the per-currency threshold, not at it", () => {
    const at = invoice({ subtotalMinor: 4347826, vatMinor: 652174, totalMinor: 5000000 });
    expect(pay(at).effect).toBe("allow");
    const above = invoice({
      invoiceNumber: "X-2",
      subtotalMinor: 4347827,
      vatMinor: 652174,
      totalMinor: 5000001,
    });
    const d = pay(above);
    expect(d.effect).toBe("require_approval");
    expect(d.hits[0]?.reason).toBe("SAR 50,000.01 is above the SAR 50,000.00 approval threshold");
  });

  it("needs an admin above ten times the threshold", () => {
    const at = pay(invoice({ subtotalMinor: 43478261, vatMinor: 6521739, totalMinor: 50000000 }));
    expect(rules(at)).toEqual(["payment.amount_threshold"]);
    expect(approverFor([at])).toBe("reviewer");

    const above = pay(
      invoice({
        invoiceNumber: "X-3",
        subtotalMinor: 43478262,
        vatMinor: 6521739,
        totalMinor: 50000001,
      }),
    );
    expect(rules(above)).toEqual(["payment.amount_threshold", "payment.admin_threshold"]);
    expect(above.hits[1]).toMatchObject({
      approver: "admin",
      reason: "SAR 500,000.01 is above SAR 500,000.00, which needs an admin's approval",
    });
    expect(approverFor([at, above])).toBe("admin");
  });

  it("holds a payment in a currency the vendor is not paid in", () => {
    const usd = invoice({ currency: "USD" });
    const decision = pay(usd);
    expect(decision.effect).toBe("require_approval");
    expect(rules(decision)).toEqual(["payment.currency_matches_vendor"]);
    expect(decision.hits[0]?.reason).toBe(
      "vendor V-1001 is paid in SAR, but this payment is in USD; confirm the currency and the account",
    );
  });

  it("holds payments to vendors whose bank details changed in the last 30 days", () => {
    const creekline = invoice({
      vendorTaxId: "100492673800003",
      currency: "AED",
      jurisdiction: "AE",
      subtotalMinor: 1850000,
      vatRate: 5,
      vatMinor: 92500,
      totalMinor: 1942500,
    });
    const d = pay(creekline, { vendor_id: "V-1002" });
    expect(d).toMatchObject({ effect: "require_approval" });
    expect(d.hits[0]?.reason).toBe("vendor bank details changed 6 days ago (2026-12-14)");

    ctx = { ...ctx, today: "2027-01-13" }; // 30 days after the change
    expect(pay(creekline, { vendor_id: "V-1002" }).effect).toBe("allow");
  });

  it("reports only the blocks when a call is both blocked and held", () => {
    const big = invoice({
      invoiceNumber: "AMS-2026-0412",
      subtotalMinor: 8000000,
      vatMinor: 1200000,
      totalMinor: 9200000,
    });
    const d = pay(big);
    expect(d.effect).toBe("deny");
    expect(rules(d)).toEqual(["payment.not_duplicate"]);
  });
});

describe("other tools", () => {
  it("always holds an explicit request for human approval", () => {
    const d = evaluate("request_human_approval", { reason: "x", proposed_action: "y" }, ctx);
    expect(d.effect).toBe("require_approval");
  });

  it("allows tools without rules", () => {
    expect(evaluate("search_knowledge_base", { query: "refund" }, ctx).effect).toBe("allow");
  });
});
