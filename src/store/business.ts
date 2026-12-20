import { randomBytes } from "node:crypto";
import type { Currency } from "../domain/money.js";
import { normalizeForSearch } from "../domain/text.js";
import type { Db } from "./db.js";

export function newId(prefix: string): string {
  // Time-ordered prefix keeps ids roughly sortable; the random tail avoids collisions.
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

export interface Vendor {
  id: string;
  name: string;
  aliases: string[];
  country: string;
  region: string | null;
  taxId: string | null;
  currency: Currency;
  iban: string | null;
  bankAccount: string | null;
  bankDetailsChangedAt: string | null;
  status: "active" | "suspended";
  paymentTermsDays: number;
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  company: string;
  country: string;
  plan: string;
  tier: "standard" | "vip";
  language: string;
}

export interface Article {
  id: string;
  title: string;
  body: string;
  language: string;
  team: string;
}

export interface Invoice {
  id: string;
  runId: string;
  vendorName: string;
  vendorTaxId: string | null;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string | null;
  currency: Currency;
  jurisdiction: string;
  subtotalMinor: number;
  vatRate: number;
  vatMinor: number;
  totalMinor: number;
  /** A credit note reduces what is owed and is never paid out. */
  kind: "invoice" | "credit_note";
  /** Deposits or advances the document shows as already paid against it. */
  amountPaidMinor: number;
  vatOk: boolean;
  vatIssues: string[];
}

/** What is left to pay on an invoice: its total less anything already paid. */
export function balanceDueMinor(invoice: Invoice): number {
  return invoice.totalMinor - invoice.amountPaidMinor;
}

export interface Payment {
  id: string;
  invoiceId: string | null;
  vendorId: string;
  invoiceNumber: string;
  amountMinor: number;
  currency: Currency;
  payOn: string;
  runId: string | null;
  approvedBy: string | null;
}

export interface Ticket {
  id: string;
  runId: string;
  customerId: string | null;
  subject: string;
  summary: string;
  category: string;
  priority: string;
  language: string;
  team: string | null;
}

type Row = Record<string, unknown>;

const LEGAL_SUFFIXES = /\b(llc|ltd|limited|inc|co|company|corp|plc|est|fze|fzco)\b\.?/g;

export function normalizeTaxId(value: string): string {
  return value.replace(/[\s.-]/g, "").toUpperCase();
}

function normalizeVendorName(value: string): string {
  return normalizeForSearch(value).replace(LEGAL_SUFFIXES, "").replace(/\s+/g, " ").trim();
}

function toVendor(r: Row): Vendor {
  return {
    id: r.id as string,
    name: r.name as string,
    aliases: (r.aliases as string).split("|").filter(Boolean),
    country: r.country as string,
    region: r.region as string | null,
    taxId: r.tax_id as string | null,
    currency: r.currency as Currency,
    iban: r.iban as string | null,
    bankAccount: r.bank_account as string | null,
    bankDetailsChangedAt: r.bank_details_changed_at as string | null,
    status: r.status as Vendor["status"],
    paymentTermsDays: r.payment_terms_days as number,
  };
}

function toInvoice(r: Row): Invoice {
  return {
    id: r.id as string,
    runId: r.run_id as string,
    vendorName: r.vendor_name as string,
    vendorTaxId: r.vendor_tax_id as string | null,
    invoiceNumber: r.invoice_number as string,
    issueDate: r.issue_date as string,
    dueDate: r.due_date as string | null,
    currency: r.currency as Currency,
    jurisdiction: r.jurisdiction as string,
    subtotalMinor: r.subtotal_minor as number,
    vatRate: r.vat_rate as number,
    vatMinor: r.vat_minor as number,
    totalMinor: r.total_minor as number,
    kind: r.kind as Invoice["kind"],
    amountPaidMinor: r.amount_paid_minor as number,
    vatOk: r.vat_ok === 1,
    vatIssues: JSON.parse(r.vat_issues as string) as string[],
  };
}

function toPayment(r: Row): Payment {
  return {
    id: r.id as string,
    invoiceId: r.invoice_id as string | null,
    vendorId: r.vendor_id as string,
    invoiceNumber: r.invoice_number as string,
    amountMinor: r.amount_minor as number,
    currency: r.currency as Currency,
    payOn: r.pay_on as string,
    runId: r.run_id as string | null,
    approvedBy: r.approved_by as string | null,
  };
}

function toTicket(r: Row): Ticket {
  return {
    id: r.id as string,
    runId: r.run_id as string,
    customerId: r.customer_id as string | null,
    subject: r.subject as string,
    summary: r.summary as string,
    category: r.category as string,
    priority: r.priority as string,
    language: r.language as string,
    team: r.team as string | null,
  };
}

/** Business records the agent's tools read and write. */
export class BusinessStore {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  getVendor(id: string): Vendor | undefined {
    const row = this.db.prepare("SELECT * FROM vendors WHERE id = ?").get(id) as Row | undefined;
    return row && toVendor(row);
  }

  /** Exact match on tax id, otherwise a normalized substring match on name and aliases. */
  findVendors(query: { name?: string | undefined; taxId?: string | undefined }): Vendor[] {
    // The vendor master is small; matching in memory keeps the normalization in one place.
    const all = (this.db.prepare("SELECT * FROM vendors ORDER BY id").all() as Row[]).map(toVendor);
    if (query.taxId) {
      const wanted = normalizeTaxId(query.taxId);
      const byTax = all.filter((v) => v.taxId && normalizeTaxId(v.taxId) === wanted);
      if (byTax.length > 0) return byTax;
    }
    if (!query.name) return [];
    const wanted = normalizeVendorName(query.name);
    if (wanted.length < 3) return [];
    return all.filter((v) =>
      [v.name, ...v.aliases].some((n) => {
        const candidate = normalizeVendorName(n);
        return candidate.includes(wanted) || wanted.includes(candidate);
      }),
    );
  }

  findCustomerByEmail(email: string): Customer | undefined {
    return this.db.prepare("SELECT * FROM customers WHERE email = ?").get(email.trim()) as
      Customer | undefined;
  }

  getCustomer(id: string): Customer | undefined {
    return this.db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as Customer | undefined;
  }

  findCustomersByName(name: string): Customer[] {
    const wanted = normalizeForSearch(name);
    if (wanted.length < 3) return [];
    const all = this.db.prepare("SELECT * FROM customers ORDER BY id").all() as Customer[];
    return all.filter((c) => normalizeForSearch(`${c.name} ${c.company}`).includes(wanted));
  }

  searchArticles(query: string, limit = 3): (Article & { score: number })[] {
    // Each token is quoted so model-written queries cannot inject FTS5 syntax.
    const tokens = [...new Set(normalizeForSearch(query).split(" "))].filter((t) => t.length > 1);
    if (tokens.length === 0) return [];
    const match = tokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    return this.db
      .prepare(
        `SELECT a.*, bm25(kb_index) AS score
         FROM kb_index JOIN kb_articles a ON a.id = kb_index.id
         WHERE kb_index MATCH ?
         ORDER BY score LIMIT ?`,
      )
      .all(match, limit) as (Article & { score: number })[];
  }

  insertInvoice(invoice: Invoice): void {
    this.db
      .prepare(
        `INSERT INTO invoices (id, run_id, vendor_name, vendor_tax_id, invoice_number, issue_date, due_date,
           currency, jurisdiction, subtotal_minor, vat_rate, vat_minor, total_minor, kind, amount_paid_minor,
           vat_ok, vat_issues, created_at)
         VALUES (@id, @runId, @vendorName, @vendorTaxId, @invoiceNumber, @issueDate, @dueDate, @currency,
           @jurisdiction, @subtotalMinor, @vatRate, @vatMinor, @totalMinor, @kind, @amountPaidMinor,
           @vatOk, @vatIssues, @createdAt)`,
      )
      .run({
        ...invoice,
        vatOk: invoice.vatOk ? 1 : 0,
        vatIssues: JSON.stringify(invoice.vatIssues),
        createdAt: new Date().toISOString(),
      });
  }

  getInvoice(id: string): Invoice | undefined {
    const row = this.db.prepare("SELECT * FROM invoices WHERE id = ?").get(id) as Row | undefined;
    return row && toInvoice(row);
  }

  findPayment(vendorId: string, invoiceNumber: string): Payment | undefined {
    const row = this.db
      .prepare("SELECT * FROM payments WHERE vendor_id = ? AND invoice_number = ?")
      .get(vendorId, invoiceNumber) as Row | undefined;
    return row && toPayment(row);
  }

  /** Returns false when a payment for the same vendor and invoice number already exists. */
  insertPayment(payment: Payment): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO payments (id, invoice_id, vendor_id, invoice_number, amount_minor, currency, pay_on, run_id, approved_by, created_at)
         VALUES (@id, @invoiceId, @vendorId, @invoiceNumber, @amountMinor, @currency, @payOn, @runId, @approvedBy, @createdAt)
         ON CONFLICT (vendor_id, invoice_number) DO NOTHING`,
      )
      .run({ ...payment, createdAt: new Date().toISOString() });
    return result.changes === 1;
  }

  listPayments(): Payment[] {
    return (this.db.prepare("SELECT * FROM payments ORDER BY created_at").all() as Row[]).map(
      toPayment,
    );
  }

  insertTicket(ticket: Ticket): void {
    this.db
      .prepare(
        `INSERT INTO tickets (id, run_id, customer_id, subject, summary, category, priority, language, team, created_at)
         VALUES (@id, @runId, @customerId, @subject, @summary, @category, @priority, @language, @team, @createdAt)`,
      )
      .run({ ...ticket, createdAt: new Date().toISOString() });
  }

  getTicket(id: string): Ticket | undefined {
    const row = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as Row | undefined;
    return row && toTicket(row);
  }

  assignTicket(id: string, team: string): void {
    this.db.prepare("UPDATE tickets SET team = ? WHERE id = ?").run(team, id);
  }

  insertRouting(r: {
    runId: string;
    subjectType: string;
    subjectId: string | null;
    team: string;
    reason: string;
  }): number {
    const result = this.db
      .prepare(
        "INSERT INTO routings (run_id, subject_type, subject_id, team, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(r.runId, r.subjectType, r.subjectId, r.team, r.reason, new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  /** What a run produced, for evaluation and inspection. */
  recordsForRun(runId: string): {
    invoices: Invoice[];
    tickets: Ticket[];
    drafts: { ticketId: string; language: string; body: string }[];
    routings: { team: string; subjectType: string; reason: string }[];
  } {
    return {
      invoices: (
        this.db
          .prepare("SELECT * FROM invoices WHERE run_id = ? ORDER BY created_at")
          .all(runId) as Row[]
      ).map(toInvoice),
      tickets: (
        this.db
          .prepare("SELECT * FROM tickets WHERE run_id = ? ORDER BY created_at")
          .all(runId) as Row[]
      ).map(toTicket),
      drafts: this.db
        .prepare("SELECT ticket_id AS ticketId, language, body FROM drafts WHERE run_id = ?")
        .all(runId) as { ticketId: string; language: string; body: string }[],
      routings: this.db
        .prepare(
          "SELECT team, subject_type AS subjectType, reason FROM routings WHERE run_id = ? ORDER BY id",
        )
        .all(runId) as { team: string; subjectType: string; reason: string }[],
    };
  }

  insertDraft(d: {
    id: string;
    runId: string;
    ticketId: string;
    language: string;
    body: string;
  }): void {
    this.db
      .prepare(
        "INSERT INTO drafts (id, run_id, ticket_id, language, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(d.id, d.runId, d.ticketId, d.language, d.body, new Date().toISOString());
  }
}
