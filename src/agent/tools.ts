import { z } from "zod";
import { addDays, isIsoDate, localDate, nextBusinessDay } from "../domain/calendar.js";
import { CURRENCIES, formatMoney, toMinor } from "../domain/money.js";
import { checkVat } from "../domain/vat.js";
import type { Tool } from "../model/client.js";
import { newId, type BusinessStore, type Customer, type Vendor } from "../store/business.js";
import type { RunStore } from "../store/runs.js";
import { toolDefinition } from "./schema.js";

/** An expected failure. Its message goes back to the model as an error tool_result. */
export class ToolError extends Error {}

export const TEAMS = [
  "billing",
  "technical_support",
  "accounts_payable",
  "customer_success",
  "security",
] as const;

export interface Approval {
  approved: boolean;
  /** Name of the authenticated reviewer who decided. */
  reviewer: string;
  reviewerId?: string | undefined;
  note: string | null;
  /** Set when nobody decided in time and clerk rejected the call itself. */
  expired?: boolean;
}

/** The decision recorded when a run waits longer than CLERK_APPROVAL_TTL_HOURS. */
export function expiry(ttlMs: number): Approval {
  return {
    approved: false,
    // Not a valid reviewer name, so it cannot be mistaken for a person.
    reviewer: "system:expiry",
    note: `No decision within ${duration(ttlMs)}; rejected automatically.`,
    expired: true,
  };
}

function duration(ms: number): string {
  const [value, unit] =
    ms >= 3_600_000 ? [ms / 3_600_000, "hour"] : [Math.max(1, ms / 60_000), "minute"];
  const rounded = Math.round(value * 10) / 10;
  return `${String(rounded)} ${unit}${rounded === 1 ? "" : "s"}`;
}

export interface ToolContext {
  runId: string;
  business: BusinessStore;
  runs: RunStore;
  now: Date;
  timeZone: string;
  /** Set only when executing a call a human has decided on. */
  approval: Approval | null;
}

export interface AgentTool {
  name: string;
  definition: Tool;
  parse(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string };
  run(value: unknown, ctx: ToolContext): unknown;
}

function defineTool<S extends z.ZodObject>(spec: {
  name: string;
  description: string;
  input: S;
  run: (input: z.infer<S>, ctx: ToolContext) => unknown;
}): AgentTool {
  return {
    name: spec.name,
    definition: toolDefinition(spec.name, spec.description, spec.input),
    parse(raw) {
      const result = spec.input.safeParse(raw);
      return result.success
        ? { ok: true, value: result.data }
        : { ok: false, error: z.prettifyError(result.error) };
    },
    run: (value, ctx) => spec.run(value as z.infer<S>, ctx),
  };
}

const isoDate = z.string().refine(isIsoDate, "must be a real date in YYYY-MM-DD form");
const money = z.number().min(0);

function minor(value: number, field: string): number {
  try {
    return toMinor(value);
  } catch (err) {
    throw new ToolError(`${field}: ${(err as Error).message}`);
  }
}

function bankHint(v: Vendor): string | null {
  if (v.iban) return `IBAN ending ${v.iban.slice(-4)}`;
  if (v.bankAccount) return `account ending ${v.bankAccount.replace(/\D/g, "").slice(-4)}`;
  return null;
}

function vendorView(v: Vendor) {
  return {
    vendor_id: v.id,
    name: v.name,
    country: v.country,
    region: v.region,
    tax_id: v.taxId,
    currency: v.currency,
    status: v.status,
    payment_terms_days: v.paymentTermsDays,
    bank_details_changed_at: v.bankDetailsChangedAt,
    bank_hint: bankHint(v),
  };
}

function customerView(c: Customer) {
  return {
    customer_id: c.id,
    name: c.name,
    company: c.company,
    country: c.country,
    plan: c.plan,
    tier: c.tier,
    language: c.language,
  };
}

export const ClassifyInput = z.strictObject({
  document_type: z.enum(["invoice", "support_ticket", "other"]),
  language: z.enum(["en", "ar", "other"]).describe("Main language of the document"),
  confidence: z.number().min(0).max(1).describe("0 to 1"),
  rationale: z.string().min(1).max(500).describe("One sentence on why"),
});

export const ExtractInvoiceInput = z.strictObject({
  document_kind: z
    .enum(["invoice", "credit_note"])
    .describe(
      "credit_note for a credit note or credit memo, which reduces what Mirqab owes and is never paid; otherwise invoice",
    ),
  vendor_name: z.string().min(1),
  vendor_tax_id: z
    .string()
    .nullable()
    .describe("VAT number, TRN or GST/HST number as printed, or null if absent"),
  invoice_number: z.string().min(1).describe("The document's own number, also for a credit note"),
  issue_date: isoDate.describe("YYYY-MM-DD"),
  due_date: isoDate.nullable().describe("YYYY-MM-DD, or null if the invoice has none"),
  currency: z.enum(CURRENCIES),
  jurisdiction: z
    .string()
    .min(2)
    .describe(
      "Where the supplier is tax-registered: ISO 3166-1 alpha-2 (SA, AE, GB, US), with the province for Canada (CA-ON)",
    ),
  subtotal: money.describe("Amount before VAT/GST, as a plain number"),
  vat_rate: z.number().min(0).max(100).describe("Percent, e.g. 15 for 15%; 0 if none is charged"),
  vat_amount: money,
  total: money.describe(
    "Amount including VAT/GST, before deducting anything already paid; as a positive number for a credit note too",
  ),
  amount_paid: money.describe(
    "Deposits, retainers or advances the document shows as already paid against it; 0 if none",
  ),
});

export const LookupVendorInput = z.strictObject({
  name: z.string().nullable(),
  tax_id: z.string().nullable().describe("Preferred when printed on the invoice"),
});

export const LookupCustomerInput = z.strictObject({
  email: z.string().nullable(),
  name: z.string().nullable().describe("Person or company name, used when no email is known"),
});

export const SearchKnowledgeBaseInput = z.strictObject({
  query: z.string().min(2).describe("Keywords in English or Arabic"),
});

export const CreateTicketInput = z.strictObject({
  customer_id: z.string().nullable().describe("From lookup_customer, or null if unknown"),
  subject: z.string().min(1).max(160),
  summary: z.string().min(1).max(2000).describe("What the customer needs, in English"),
  category: z.enum(["account_access", "billing", "outage", "data", "security", "other"]),
  priority: z
    .enum(["low", "normal", "high", "urgent"])
    .describe("urgent is for production outages and security incidents"),
  language: z.enum(["en", "ar", "other"]).describe("Language the customer wrote in"),
});

export const RouteToTeamInput = z.strictObject({
  team: z.enum(TEAMS),
  subject_type: z.enum(["ticket", "invoice", "document"]),
  subject_id: z.string().nullable().describe("ticket_id or invoice_id; null for a document"),
  reason: z.string().min(1).max(500).describe("One sentence the receiving team can act on"),
});

export const DraftReplyInput = z.strictObject({
  ticket_id: z.string().min(1),
  language: z.enum(["en", "ar"]),
  body: z.string().min(1).max(4000),
});

export const SchedulePaymentInput = z.strictObject({
  invoice_id: z.string().min(1),
  vendor_id: z.string().min(1),
  amount: z.number().positive().describe("Must equal the invoice total"),
  currency: z.enum(CURRENCIES),
  pay_on: isoDate.nullable().describe("YYYY-MM-DD, or null to pay on the due date"),
});

export const RequestApprovalInput = z.strictObject({
  reason: z.string().min(1).max(1000).describe("What a person needs to decide, and why"),
  proposed_action: z.string().min(1).max(500),
});

export type SchedulePayment = z.infer<typeof SchedulePaymentInput>;

const classifyDocument = defineTool({
  name: "classify_document",
  description:
    "Record what kind of document this is. Call it first, once per document. invoice: a supplier bill asking Mirqab to pay. support_ticket: a customer asking Mirqab for help. other: anything else (newsletters, marketing, misdirected mail).",
  input: ClassifyInput,
  run(input, ctx) {
    ctx.runs.setDocumentType(ctx.runId, input.document_type);
    return { recorded: true, document_type: input.document_type };
  },
});

const extractInvoiceFields = defineTool({
  name: "extract_invoice_fields",
  description:
    "Record a supplier invoice's fields exactly as printed so they can be validated and stored. Convert Arabic-Indic digits to Western digits and amounts to plain numbers (4830.00, not '4,830.00'). The tool checks VAT/GST arithmetic against the jurisdiction's rate and returns any issues; an invoice with issues must not be paid. Returns the invoice_id that schedule_payment and route_to_team need.",
  input: ExtractInvoiceInput,
  run(input, ctx) {
    if (input.due_date && input.due_date < input.issue_date) {
      throw new ToolError("due_date is before issue_date; re-read both dates");
    }
    const subtotalMinor = minor(input.subtotal, "subtotal");
    const vatMinor = minor(input.vat_amount, "vat_amount");
    const totalMinor = minor(input.total, "total");
    const amountPaidMinor = minor(input.amount_paid, "amount_paid");
    if (totalMinor === 0) throw new ToolError("total is zero; re-read the amount payable");
    if (amountPaidMinor > totalMinor) {
      throw new ToolError("amount_paid is more than the total; re-read both");
    }

    const vat = checkVat({
      jurisdiction: input.jurisdiction,
      currency: input.currency,
      subtotalMinor,
      vatRate: input.vat_rate,
      vatMinor,
      totalMinor,
    });
    const id = newId("inv");
    ctx.business.insertInvoice({
      id,
      runId: ctx.runId,
      vendorName: input.vendor_name,
      vendorTaxId: input.vendor_tax_id,
      invoiceNumber: input.invoice_number.trim(),
      issueDate: input.issue_date,
      dueDate: input.due_date,
      currency: input.currency,
      jurisdiction: input.jurisdiction.toUpperCase(),
      subtotalMinor,
      vatRate: input.vat_rate,
      vatMinor,
      totalMinor,
      kind: input.document_kind,
      amountPaidMinor,
      vatOk: vat.ok,
      vatIssues: vat.issues,
    });
    const balanceMinor = totalMinor - amountPaidMinor;
    return {
      invoice_id: id,
      total: formatMoney(totalMinor, input.currency),
      // The model is told what to do next in the result, where it is hard to miss.
      ...(input.document_kind === "credit_note"
        ? { payable: false, note: "A credit note is not paid. Route it to accounts_payable." }
        : { balance_due: formatMoney(balanceMinor, input.currency) }),
      vat_check: {
        applicable: vat.applicable,
        ok: vat.ok,
        expected_vat:
          vat.expectedVatMinor === null ? null : formatMoney(vat.expectedVatMinor, input.currency),
        issues: vat.issues,
      },
      needs_review: !vat.ok,
    };
  },
});

const lookupVendor = defineTool({
  name: "lookup_vendor",
  description:
    "Find a supplier in the vendor master by tax registration number (exact) or by name. Returns status, currency, payment terms and when bank details last changed; bank accounts are masked. No matches means the vendor is not onboarded and cannot be paid.",
  input: LookupVendorInput,
  run(input, ctx) {
    if (!input.name && !input.tax_id) throw new ToolError("provide name, tax_id or both");
    const matches = ctx.business
      .findVendors({ name: input.name ?? undefined, taxId: input.tax_id ?? undefined })
      .slice(0, 5);
    return { matches: matches.map(vendorView) };
  },
});

const lookupCustomer = defineTool({
  name: "lookup_customer",
  description:
    "Find a customer account by email (preferred) or by person or company name. Returns plan, tier (vip accounts get faster handling) and preferred language.",
  input: LookupCustomerInput,
  run(input, ctx) {
    if (!input.email && !input.name) throw new ToolError("provide email, name or both");
    const byEmail = input.email ? ctx.business.findCustomerByEmail(input.email) : undefined;
    if (byEmail) return { customer: customerView(byEmail) };
    const byName = input.name ? ctx.business.findCustomersByName(input.name) : [];
    if (byName.length === 1 && byName[0]) return { customer: customerView(byName[0]) };
    return { customer: null, candidates: byName.slice(0, 5).map(customerView) };
  },
});

const searchKnowledgeBase = defineTool({
  name: "search_knowledge_base",
  description:
    "Search help-centre articles (English and Arabic). Use it before drafting a reply so the answer follows documented policy. Returns up to three articles with the team that owns each topic.",
  input: SearchKnowledgeBaseInput,
  run(input, ctx) {
    return {
      results: ctx.business.searchArticles(input.query).map((a) => ({
        article_id: a.id,
        title: a.title,
        team: a.team,
        language: a.language,
        body: a.body,
      })),
    };
  },
});

const createTicket = defineTool({
  name: "create_ticket",
  description:
    "Open a support ticket for a customer request. Category and priority drive routing and response targets.",
  input: CreateTicketInput,
  run(input, ctx) {
    if (input.customer_id && !ctx.business.getCustomer(input.customer_id)) {
      throw new ToolError(
        `unknown customer_id ${input.customer_id}; use lookup_customer or pass null`,
      );
    }
    const id = newId("tkt");
    ctx.business.insertTicket({
      id,
      runId: ctx.runId,
      customerId: input.customer_id,
      subject: input.subject,
      summary: input.summary,
      category: input.category,
      priority: input.priority,
      language: input.language,
      team: null,
    });
    return { ticket_id: id };
  },
});

const routeToTeam = defineTool({
  name: "route_to_team",
  description:
    "Put a ticket, invoice or unclassifiable document in a team's queue with a one-sentence reason. Every invoice that is not paid automatically goes to accounts_payable.",
  input: RouteToTeamInput,
  run(input, ctx) {
    if (input.subject_type !== "document" && !input.subject_id) {
      throw new ToolError(`subject_id is required for a ${input.subject_type}`);
    }
    if (input.subject_type === "ticket") {
      const ticket = ctx.business.getTicket(input.subject_id ?? "");
      if (!ticket) throw new ToolError(`no ticket ${input.subject_id}`);
      ctx.business.assignTicket(ticket.id, input.team);
    }
    if (input.subject_type === "invoice" && !ctx.business.getInvoice(input.subject_id ?? "")) {
      throw new ToolError(`no invoice ${input.subject_id}; extract it first`);
    }
    const routingId = ctx.business.insertRouting({
      runId: ctx.runId,
      subjectType: input.subject_type,
      subjectId: input.subject_id,
      team: input.team,
      reason: input.reason,
    });
    return { routing_id: routingId, team: input.team };
  },
});

const draftReply = defineTool({
  name: "draft_reply",
  description:
    "Save a reply draft on a ticket. Drafts are never sent automatically; a person reviews and sends them. Write in the customer's language, ground it in the knowledge base, and do not promise refunds, credits or timelines the articles do not support.",
  input: DraftReplyInput,
  run(input, ctx) {
    if (!ctx.business.getTicket(input.ticket_id))
      throw new ToolError(`no ticket ${input.ticket_id}`);
    const id = newId("dft");
    ctx.business.insertDraft({
      id,
      runId: ctx.runId,
      ticketId: input.ticket_id,
      language: input.language,
      body: input.body,
    });
    return { draft_id: id, status: "saved for human review" };
  },
});

const schedulePayment = defineTool({
  name: "schedule_payment",
  description:
    "Schedule payment of an extracted invoice to a known vendor, for exactly the invoice total. A policy check runs first: some payments are blocked and some wait for a human approver. A blocked result means no payment exists; do not retry it, route the invoice instead.",
  input: SchedulePaymentInput,
  run(input, ctx) {
    const invoice = ctx.business.getInvoice(input.invoice_id);
    const vendor = ctx.business.getVendor(input.vendor_id);
    if (!invoice || !vendor) throw new ToolError("unknown invoice_id or vendor_id");

    const today = localDate(ctx.now, ctx.timeZone);
    const requested =
      input.pay_on ?? invoice.dueDate ?? addDays(invoice.issueDate, vendor.paymentTermsDays);
    const payOn = nextBusinessDay(requested < today ? today : requested, vendor.country);
    const id = newId("pay");
    const inserted = ctx.business.insertPayment({
      id,
      invoiceId: invoice.id,
      vendorId: vendor.id,
      invoiceNumber: invoice.invoiceNumber,
      amountMinor: invoice.totalMinor,
      currency: invoice.currency,
      payOn,
      runId: ctx.runId,
      approvedBy: ctx.approval?.reviewer ?? null,
    });
    // The policy checks for duplicates too; this catches two runs racing on one invoice.
    if (!inserted)
      throw new ToolError("a payment for this vendor and invoice number already exists");
    return {
      payment_id: id,
      pay_on: payOn,
      amount: formatMoney(invoice.totalMinor, invoice.currency),
      approved_by: ctx.approval?.reviewer ?? null,
    };
  },
});

const requestHumanApproval = defineTool({
  name: "request_human_approval",
  description:
    "Pause and ask a person to decide something you should not decide alone, such as an ambiguous instruction or a suspected fraud attempt. The run resumes with the decision as this tool's result.",
  input: RequestApprovalInput,
  run(_input, ctx) {
    if (!ctx.approval) throw new ToolError("approval requests must go through a reviewer");
    return ctx.approval.expired
      ? { approved: false, expired: true, note: ctx.approval.note }
      : { approved: ctx.approval.approved, reviewer: ctx.approval.reviewer };
  },
});

export const TOOLS: AgentTool[] = [
  classifyDocument,
  extractInvoiceFields,
  lookupVendor,
  lookupCustomer,
  searchKnowledgeBase,
  createTicket,
  routeToTeam,
  draftReply,
  schedulePayment,
  requestHumanApproval,
];

export const TOOL_DEFINITIONS: Tool[] = TOOLS.map((t) => t.definition);

/** Resolves a tool by name, tolerating a difference in letter case only. */
export function findTool(name: string): AgentTool | undefined {
  return TOOLS.find((t) => t.name === name) ?? TOOLS.find((t) => t.name === name.toLowerCase());
}
