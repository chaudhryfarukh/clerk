import { daysBetween } from "../domain/calendar.js";
import { formatMoney, toMinor, type Currency } from "../domain/money.js";
import { balanceDueMinor, type BusinessStore } from "../store/business.js";
import type { SchedulePayment } from "./tools.js";

// The policy layer runs in code, before a tool executes, and does not trust the
// model's reasoning: a call that breaks a rule is blocked or held no matter how the
// model justified it.

export type Effect = "allow" | "deny" | "require_approval";

export interface RuleHit {
  rule: string;
  effect: "deny" | "require_approval";
  reason: string;
  /** Set on holds that only an admin may approve. */
  approver?: "admin";
}

export interface Decision {
  effect: Effect;
  hits: RuleHit[];
}

export interface PolicyContext {
  business: BusinessStore;
  /** Today's date in the payer's time zone. */
  today: string;
}

interface Rule {
  id: string;
  tool: string;
  check(input: unknown, ctx: PolicyContext): Omit<RuleHit, "rule"> | null;
}

// Set per currency, roughly USD 13k each, rather than converted at run time so the
// line does not move with exchange rates.
export const APPROVAL_THRESHOLDS: Record<Currency, number> = {
  SAR: 5_000_000,
  AED: 5_000_000,
  USD: 1_300_000,
  GBP: 1_000_000,
  CAD: 1_800_000,
};

// Ten times the line above. A reviewer can still reject these; only an admin can approve.
export const ADMIN_APPROVAL_THRESHOLDS: Record<Currency, number> = {
  SAR: 50_000_000,
  AED: 50_000_000,
  USD: 13_000_000,
  GBP: 10_000_000,
  CAD: 18_000_000,
};

// Business email compromise usually starts with "please note our new bank details".
export const BANK_CHANGE_HOLD_DAYS = 30;

const deny = (reason: string) => ({ effect: "deny" as const, reason });
const hold = (reason: string) => ({ effect: "require_approval" as const, reason });
const adminHold = (reason: string) => ({ ...hold(reason), approver: "admin" as const });

function paymentRule(
  id: string,
  check: (input: SchedulePayment, ctx: PolicyContext) => Omit<RuleHit, "rule"> | null,
): Rule {
  return {
    id,
    tool: "schedule_payment",
    check: (input, ctx) => check(input as SchedulePayment, ctx),
  };
}

export const RULES: Rule[] = [
  paymentRule("payment.invoice_exists", (input, { business }) =>
    business.getInvoice(input.invoice_id)
      ? null
      : deny(`no extracted invoice ${input.invoice_id}; call extract_invoice_fields first`),
  ),
  paymentRule("payment.vendor_known", (input, { business }) =>
    business.getVendor(input.vendor_id)
      ? null
      : deny(`vendor ${input.vendor_id} is not in the vendor master; it must be onboarded first`),
  ),
  paymentRule("payment.vendor_active", (input, { business }) =>
    business.getVendor(input.vendor_id)?.status === "suspended"
      ? deny(`vendor ${input.vendor_id} is suspended`)
      : null,
  ),
  paymentRule("payment.vendor_matches_invoice", (input, { business }) => {
    const invoice = business.getInvoice(input.invoice_id);
    const vendor = business.getVendor(input.vendor_id);
    if (!invoice?.vendorTaxId || !vendor?.taxId) return null;
    const norm = (s: string) => s.replace(/[\s.-]/g, "").toUpperCase();
    return norm(invoice.vendorTaxId) === norm(vendor.taxId)
      ? null
      : deny(
          `tax id on the invoice (${invoice.vendorTaxId}) does not match vendor ${vendor.id} (${vendor.taxId})`,
        );
  }),
  paymentRule("payment.not_credit_note", (input, { business }) =>
    business.getInvoice(input.invoice_id)?.kind === "credit_note"
      ? deny(
          `${input.invoice_id} is a credit note; accounts payable applies credits, nobody pays them`,
        )
      : null,
  ),
  paymentRule("payment.amount_matches_invoice", (input, { business }) => {
    const invoice = business.getInvoice(input.invoice_id);
    if (!invoice || invoice.kind === "credit_note") return null;
    const due = balanceDueMinor(invoice);
    if (due === 0) {
      return deny(`nothing is due: ${invoice.invoiceNumber} was paid in full in advance`);
    }
    let amount: number;
    try {
      amount = toMinor(input.amount);
    } catch {
      return deny("amount has more than two decimal places");
    }
    if (input.currency === invoice.currency && amount === due) return null;
    const paid = invoice.amountPaidMinor;
    return deny(
      `payment of ${formatMoney(amount, input.currency)} does not equal the balance due ${formatMoney(due, invoice.currency)}` +
        (paid > 0
          ? ` (total ${formatMoney(invoice.totalMinor, invoice.currency)} less ${formatMoney(paid, invoice.currency)} already paid)`
          : ""),
    );
  }),
  paymentRule("payment.vat_check_passed", (input, { business }) => {
    const invoice = business.getInvoice(input.invoice_id);
    return invoice && !invoice.vatOk
      ? deny(`VAT check failed: ${invoice.vatIssues.join("; ")}`)
      : null;
  }),
  paymentRule("payment.not_duplicate", (input, { business }) => {
    const invoice = business.getInvoice(input.invoice_id);
    if (!invoice) return null;
    const existing = business.findPayment(input.vendor_id, invoice.invoiceNumber);
    return existing
      ? deny(
          `invoice ${invoice.invoiceNumber} from ${input.vendor_id} was already paid (payment ${existing.id}, ${existing.payOn})`,
        )
      : null;
  }),
  paymentRule("payment.amount_threshold", (input) => {
    let amount: number;
    try {
      amount = toMinor(input.amount);
    } catch {
      return null;
    }
    const limit = APPROVAL_THRESHOLDS[input.currency];
    return amount > limit
      ? hold(
          `${formatMoney(amount, input.currency)} is above the ${formatMoney(limit, input.currency)} approval threshold`,
        )
      : null;
  }),
  paymentRule("payment.admin_threshold", (input) => {
    let amount: number;
    try {
      amount = toMinor(input.amount);
    } catch {
      return null;
    }
    const limit = ADMIN_APPROVAL_THRESHOLDS[input.currency];
    return amount > limit
      ? adminHold(
          `${formatMoney(amount, input.currency)} is above ${formatMoney(limit, input.currency)}, which needs an admin's approval`,
        )
      : null;
  }),
  paymentRule("payment.currency_matches_vendor", (input, { business }) => {
    const vendor = business.getVendor(input.vendor_id);
    // A change of currency often comes with a change of account, which is how
    // payment-redirection fraud usually looks from the payer's side.
    return vendor && vendor.currency !== input.currency
      ? hold(
          `vendor ${vendor.id} is paid in ${vendor.currency}, but this payment is in ${input.currency}; confirm the currency and the account`,
        )
      : null;
  }),
  paymentRule("payment.bank_details_recently_changed", (input, { business, today }) => {
    const changed = business.getVendor(input.vendor_id)?.bankDetailsChangedAt;
    if (!changed) return null;
    const age = daysBetween(changed, today);
    return age < BANK_CHANGE_HOLD_DAYS
      ? hold(`vendor bank details changed ${age} days ago (${changed})`)
      : null;
  }),
  {
    id: "escalation.requested",
    tool: "request_human_approval",
    check: () => hold("the agent asked for a human decision"),
  },
];

/** The role an approver needs for every hold in these decisions. */
export function approverFor(decisions: Decision[]): "reviewer" | "admin" {
  return decisions.some((d) => d.hits.some((h) => h.approver === "admin")) ? "admin" : "reviewer";
}

export function evaluate(tool: string, input: unknown, ctx: PolicyContext): Decision {
  const hits: RuleHit[] = [];
  for (const rule of RULES) {
    if (rule.tool !== tool) continue;
    const hit = rule.check(input, ctx);
    if (hit) hits.push({ rule: rule.id, ...hit });
  }
  if (hits.some((h) => h.effect === "deny")) {
    return { effect: "deny", hits: hits.filter((h) => h.effect === "deny") };
  }
  if (hits.length > 0) return { effect: "require_approval", hits };
  return { effect: "allow", hits };
}
