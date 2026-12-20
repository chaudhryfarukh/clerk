// Rule-based document reading for the scripted model. It handles the layouts in
// samples/ and similar ones; it is a stand-in for Claude, not a parser to rely on.

import { isIsoDate } from "../domain/calendar.js";
import { CURRENCIES, normalizeDigits, parseAmount, type Currency } from "../domain/money.js";
import { arabicRatio, normalizeForSearch } from "../domain/text.js";

export type DocumentType = "invoice" | "support_ticket" | "other";
export type Category = "account_access" | "billing" | "outage" | "data" | "security" | "other";

export interface Classification {
  documentType: DocumentType;
  language: "en" | "ar";
  confidence: number;
  rationale: string;
}

export interface InvoiceFields {
  kind: "invoice" | "credit_note";
  vendorName: string | null;
  vendorTaxId: string | null;
  invoiceNumber: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: Currency | null;
  jurisdiction: string | null;
  subtotal: number | null;
  vatRate: number | null;
  vatAmount: number | null;
  total: number | null;
  amountPaid: number;
}

export interface TicketFields {
  email: string | null;
  senderName: string | null;
  subject: string;
  category: Category;
  urgent: boolean;
  language: "en" | "ar";
  query: string;
}

function prepare(text: string): string[] {
  return normalizeDigits(text)
    .replace(/[\u200E\u200F\u061C]/g, "")
    .replace(/\u066A/g, "%")
    .split(/\r?\n/)
    .map((l) => l.trim());
}

const CREDIT_HEADING = /^(?:tax\s+)?credit\s+(?:note|memo)\b|^إشعار دائن/i;
const HEADING = /^(tax\s+)?invoice\b|^فاتورة ضريبية/i;
const INVOICE_NO =
  /^(?:(?:invoice|credit\s+note)\s*(?:no\.?|number|#)|رقم (?:الفاتورة|الإشعار))\s*[:#.]?\s*(.+)$/i;
// Checked before TOTAL: "Balance due" and "less deposit paid" lines also contain amounts.
const AMOUNT_PAID =
  /\b(?:less|deduct)\b.*\b(?:paid|deposit|advance|retainer)\b|^(?:amount|deposit|advance|retainer)\s+(?:already\s+)?(?:paid|received)\b|مدفوع(?:ة)? مقدماً|الدفعة المقدمة/i;
const BALANCE = /\bbalance\s+(?:due|payable)\b|الرصيد المستحق/i;
const TAX_ID =
  /(?:vat\s*reg(?:istration)?\.?\s*(?:no\.?|number)?|\btrn\b|gst\/hst(?:\s+registration)?(?:\s*no\.?)?|الرقم الضريبي|رقم التسجيل الضريبي)\s*[:.]?\s*([A-Z]{0,2}[\d ]{8,}(?:\s?RT\d{4})?)/i;
// No \b here: it is ASCII-only and never matches after an Arabic word.
const ISSUE_DATE =
  /^(?:invoice date|date of issue|issue date|date|تاريخ الفاتورة|تاريخ الإصدار)(?=[\s:.]|$)\s*[:.]?/i;
const DUE_DATE = /\b(?:due|payment due|due date)\b|تاريخ الاستحقاق/i;
const SUBTOTAL = /sub-?total|net (?:amount|total)|الإجمالي قبل الضريبة|المجموع الفرعي/i;
const VAT_LINE = /\b(?:vat|hst|gst)\b|ضريبة القيمة المضافة/i;
const TOTAL = /\btotal\b|amount due|الإجمالي|المبلغ المستحق/i;
const AMOUNT = /\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2}|\d+/g;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function checked(y: number, m: number, d: number): string | null {
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  return isIsoDate(iso) ? iso : null;
}

/** Finds the first date in a string. Numeric dates without a year first are read day-first. */
export function findDate(text: string): string | null {
  let m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
  if (m) return checked(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(text);
  if (m) return checked(Number(m[3]), Number(m[2]), Number(m[1]));
  m = /(\d{1,2})\s+([a-z]+)\s+(\d{4})/i.exec(text);
  if (m?.[2]) {
    const prefix = m[2].toLowerCase().slice(0, 3);
    const month = MONTHS.findIndex((name) => name.startsWith(prefix));
    if (month >= 0) return checked(Number(m[3]), month + 1, Number(m[1]));
  }
  return null;
}

function lastAmount(line: string): number | null {
  const amounts = line.replace(/\d+(?:\.\d+)?\s*%/g, "").match(AMOUNT);
  const last = amounts?.at(-1);
  return last ? parseAmount(last) : null;
}

const CURRENCY_MARKERS: Record<Currency, RegExp> = {
  SAR: /\bSAR\b|ر\.س|ريال/g,
  AED: /\bAED\b|د\.إ|درهم/g,
  USD: /\bUSD\b|US\$/g,
  GBP: /\bGBP\b|£/g,
  CAD: /\bCAD\b|C\$/g,
};

function detectCurrency(text: string): Currency | null {
  let best: Currency | null = null;
  let bestCount = 0;
  for (const code of CURRENCIES) {
    const count = text.match(CURRENCY_MARKERS[code])?.length ?? 0;
    if (count > bestCount) {
      best = code;
      bestCount = count;
    }
  }
  return best;
}

const PROVINCES = /\b(ON|QC|BC|AB|MB|SK|NS|NB|NL|PE|NT|NU|YT)\b/;

// Where a supplier is registered shows in the format of its tax number more reliably
// than in the currency it bills in: a UK firm can invoice in dollars.
function jurisdictionOfTaxId(taxId: string | null): string | null {
  const compact = taxId?.replace(/\s/g, "") ?? "";
  if (/^GB\d{9}$/i.test(compact)) return "GB";
  if (/^3\d{13}3$/.test(compact)) return "SA";
  if (/^100\d{12}$/.test(compact)) return "AE";
  if (/^\d{9}RT\d{4}$/i.test(compact)) return "CA";
  return null;
}

function detectJurisdiction(
  taxId: string | null,
  currency: Currency | null,
  lines: string[],
): string | null {
  const fromTaxId = jurisdictionOfTaxId(taxId);
  if (fromTaxId === "CA") return canadianProvince(lines);
  if (fromTaxId) return fromTaxId;
  switch (currency) {
    case "SAR":
      return "SA";
    case "AED":
      return "AE";
    case "GBP":
      return "GB";
    case "USD":
      return "US";
    case "CAD":
      return canadianProvince(lines);
    default:
      return null;
  }
}

function canadianProvince(lines: string[]): string {
  for (const line of lines) {
    const m = PROVINCES.exec(line);
    if (m?.[1]) return `CA-${m[1]}`;
  }
  return "CA";
}

export function readInvoice(text: string): InvoiceFields {
  const lines = prepare(text);
  const fields: InvoiceFields = {
    kind: lines.slice(0, 15).some((l) => CREDIT_HEADING.test(l)) ? "credit_note" : "invoice",
    vendorName: null,
    vendorTaxId: null,
    invoiceNumber: null,
    issueDate: null,
    dueDate: null,
    currency: detectCurrency(lines.join("\n")),
    jurisdiction: null,
    subtotal: null,
    vatRate: null,
    vatAmount: null,
    total: null,
    amountPaid: 0,
  };
  fields.vendorName = lines.find((l) => l.length > 0) ?? null;

  for (const line of lines) {
    if (!line) continue;
    const number = INVOICE_NO.exec(line);
    if (number?.[1] && !fields.invoiceNumber)
      fields.invoiceNumber = number[1].trim().split(/\s/)[0] ?? null;

    const tax = TAX_ID.exec(line);
    if (tax?.[1] && !fields.vendorTaxId) fields.vendorTaxId = tax[1].trim();

    if (ISSUE_DATE.test(line) && !fields.issueDate) fields.issueDate = findDate(line);
    if (DUE_DATE.test(line) && !fields.dueDate)
      fields.dueDate = findDate(line.replace(ISSUE_DATE, ""));

    if (AMOUNT_PAID.test(line)) {
      fields.amountPaid += lastAmount(line) ?? 0;
    } else if (BALANCE.test(line)) {
      // Derived from the total and amount paid; the extraction tool recomputes it.
      continue;
    } else if (SUBTOTAL.test(line)) {
      fields.subtotal = lastAmount(line);
    } else if (VAT_LINE.test(line) && /%/.test(line) && !TAX_ID.test(line)) {
      const rate = /(\d+(?:\.\d+)?)\s*%/.exec(line);
      fields.vatRate = rate?.[1] ? Number(rate[1]) : null;
      fields.vatAmount = lastAmount(line);
    } else if (TOTAL.test(line)) {
      const amount = lastAmount(line);
      if (amount !== null) fields.total = amount;
    }
  }
  fields.jurisdiction = detectJurisdiction(fields.vendorTaxId, fields.currency, lines);
  return fields;
}

const TICKET_HINTS = [
  "help",
  "cannot",
  "can't",
  "unable",
  "please",
  "could we",
  "could you",
  "can you",
  "is there anything",
  "urgent",
  "مساعده",
  "استطيع",
  "نرجو",
  "هل يمكن",
  "مشكله",
];
const OTHER_HINTS = [
  "unsubscribe",
  "newsletter",
  "webinar",
  "register now",
  "early bird",
  "الغاء اشتراك",
];

function countHits(normalized: string, hints: string[]): number {
  const padded = ` ${normalized} `;
  return hints.filter((h) => padded.includes(` ${normalizeForSearch(h)}`)).length;
}

export function classify(text: string): Classification {
  const lines = prepare(text);
  const normalized = normalizeForSearch(text);
  const language = arabicRatio(text) > 0.3 ? "ar" : "en";

  let invoice = 0;
  if (lines.slice(0, 15).some((l) => HEADING.test(l) || CREDIT_HEADING.test(l))) invoice += 2;
  if (lines.some((l) => INVOICE_NO.test(l))) invoice += 1;
  if (lines.some((l) => SUBTOTAL.test(l))) invoice += 1;
  if (lines.some((l) => VAT_LINE.test(l) && /%/.test(l))) invoice += 1;
  if (lines.some((l) => /\biban\b|remit|الآيبان|الايبان/i.test(l))) invoice += 1;

  const hasSender = lines.some((l) => /^(from|من)\s*:.*@/i.test(l));
  const ticket = (hasSender ? 2 : 0) + countHits(normalized, TICKET_HINTS);
  const other = countHits(normalized, OTHER_HINTS);

  if (invoice >= 4) {
    return {
      documentType: "invoice",
      language,
      confidence: invoice >= 5 ? 0.95 : 0.8,
      rationale: "Has an invoice heading or number with subtotal, VAT and payment details.",
    };
  }
  if (other >= 2) {
    return {
      documentType: "other",
      language,
      confidence: 0.85,
      rationale: "Reads as marketing or bulk mail (registration and unsubscribe links).",
    };
  }
  if (ticket >= 3) {
    return {
      documentType: "support_ticket",
      language,
      confidence: ticket >= 4 ? 0.9 : 0.7,
      rationale: "An email from a person asking for help with their account.",
    };
  }
  return {
    documentType: "other",
    language,
    confidence: 0.5,
    rationale: "No invoice structure and no request for help.",
  };
}

const CATEGORY_HINTS: [Category, string[]][] = [
  ["security", ["phishing", "fraud", "suspicious", "احتيال", "مشبوه"]],
  [
    "outage",
    [
      "503",
      "502",
      "outage",
      "service unavailable",
      "failing",
      "is down",
      "all requests",
      "متوقفه",
      "توقف",
    ],
  ],
  [
    "account_access",
    [
      "sign in",
      "log in",
      "login",
      "locked out",
      "password",
      "two factor",
      "2fa",
      "authenticator",
      "recovery code",
      "تسجيل دخول",
      "كلمه مرور",
      "مصادقه ثنائيه",
    ],
  ],
  [
    "billing",
    [
      "refund",
      "invoice",
      "billing",
      "charge",
      "renew",
      "receipt",
      "vat number",
      "استرداد",
      "فاتوره",
      "رقم ضريبي",
      "فوتره",
    ],
  ],
  ["data", ["export", "csv", "تصدير"]],
];

const URGENT_HINTS = ["urgent", "immediately", "asap", "production", "عاجل", "باسرع وقت"];

export function readTicket(text: string): TicketFields {
  const lines = prepare(text);
  const fromLine = lines.find((l) => /^(from|من)\s*:/i.test(l)) ?? "";
  const email =
    /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/u.exec(fromLine || text)?.[0] ?? null;
  const senderName =
    /^(?:from|من)\s*:\s*([^<]+?)\s*</i.exec(fromLine)?.[1]?.replace(/^"|"$/g, "") ?? null;
  const subjectLine = lines.find((l) => /^(subject|الموضوع)\s*:/i.test(l));
  const subject =
    subjectLine?.replace(/^(subject|الموضوع)\s*:\s*/i, "") ?? lines.find(Boolean) ?? "";

  // Addresses in To:/From: lines ("billing@...") would otherwise count as topic words.
  const normalized = normalizeForSearch(
    lines.filter((l) => !/^(from|to|cc|date|من|إلى|التاريخ)\s*:/i.test(l)).join("\n"),
  );
  let category: Category = "other";
  let best = 0;
  const matched: string[] = [];
  for (const [name, hints] of CATEGORY_HINTS) {
    const hits = hints.filter((h) => ` ${normalized} `.includes(` ${normalizeForSearch(h)}`));
    if (hits.length > best) {
      best = hits.length;
      category = name;
      matched.splice(0, matched.length, ...hits);
    }
  }

  return {
    email,
    senderName,
    subject,
    category,
    urgent: countHits(normalized, URGENT_HINTS) > 0,
    language: arabicRatio(text) > 0.3 ? "ar" : "en",
    query: [subject, ...matched].join(" "),
  };
}
