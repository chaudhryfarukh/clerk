import type { Message, MessageParam, ModelClient, ModelRequest } from "./client.js";
import {
  classify,
  readInvoice,
  readTicket,
  type Category,
  type Classification,
  type InvoiceFields,
} from "./reading.js";

// A deterministic stand-in for Claude. It reads the conversation the same way the
// real model would (document in the first message, tool results after each call),
// decides the next tool call with fixed rules, and answers in Messages API shapes.
// It exists so the loop, policy, approvals and evals run offline and in CI.

interface Call {
  name: string;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
}

interface CustomerView {
  customer_id: string;
  name: string;
  company: string;
  tier: string;
}

type Action =
  { kind: "tool"; name: string; input: Record<string, unknown> } | { kind: "final"; text: string };

const TEAM_FOR: Record<Category, string> = {
  account_access: "technical_support",
  outage: "technical_support",
  data: "technical_support",
  billing: "billing",
  security: "security",
  other: "customer_success",
};

const TEAM_AR: Record<string, string> = {
  technical_support: "الدعم الفني",
  billing: "الفوترة",
  security: "الأمن",
  customer_success: "نجاح العملاء",
  accounts_payable: "الحسابات الدائنة",
};

function textOf(content: MessageParam["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
}

function readConversation(messages: MessageParam[]): { document: string; calls: Call[] } {
  const first = messages[0] ? textOf(messages[0].content) : "";
  const document = /<document>\n?([\s\S]*?)\n?<\/document>/.exec(first)?.[1] ?? first;
  const calls = new Map<string, Call>();
  const ordered: Call[] = [];
  for (const message of messages) {
    if (message.content === undefined || typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        const call: Call = {
          name: block.name,
          input: block.input as Record<string, unknown>,
          result: null,
          error: null,
        };
        calls.set(block.id, call);
        ordered.push(call);
      } else if (block.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        const raw = typeof block.content === "string" ? block.content : "";
        if (block.is_error) call.error = raw;
        else call.result = JSON.parse(raw) as Record<string, unknown>;
      }
    }
  }
  return { document, calls: ordered };
}

function firstSentences(text: string, count: number): string {
  const sentences = text.match(/[^.!?؟]+[.!?؟]/g) ?? [text];
  return sentences.slice(0, count).join("").trim();
}

function tool(name: string, input: Record<string, unknown>): Action {
  return { kind: "tool", name, input };
}

// Amounts are read as floats; subtracting two of them can leave a trailing 0.0000001.
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function lastOf(calls: Call[], name: string): Call | undefined {
  return calls.findLast((c) => c.name === name);
}

function nextInvoiceStep(document: string, calls: Call[]): Action {
  const fields: InvoiceFields = readInvoice(document);
  const extracted = lastOf(calls, "extract_invoice_fields");
  const routed = lastOf(calls, "route_to_team");
  const credit = fields.kind === "credit_note";
  const label = `${credit ? "Credit note" : "Invoice"} ${fields.invoiceNumber ?? "(no number)"} from ${fields.vendorName ?? "unknown vendor"}`;

  const route = (subjectType: string, subjectId: string | null, reason: string): Action =>
    routed
      ? {
          kind: "final",
          text: `${label} ${credit ? "is a credit, not a bill" : "was not paid"}. ${reason} It is with accounts payable.`,
        }
      : tool("route_to_team", {
          team: "accounts_payable",
          subject_type: subjectType,
          subject_id: subjectId,
          reason,
        });

  if (!extracted) {
    const missing = (
      ["invoiceNumber", "issueDate", "currency", "jurisdiction", "total"] as const
    ).filter((k) => fields[k] === null);
    if (missing.length > 0) {
      return route("document", null, `Could not read ${missing.join(", ")} from the invoice.`);
    }
    return tool("extract_invoice_fields", {
      document_kind: fields.kind,
      vendor_name: fields.vendorName,
      vendor_tax_id: fields.vendorTaxId,
      invoice_number: fields.invoiceNumber,
      issue_date: fields.issueDate,
      due_date: fields.dueDate,
      currency: fields.currency,
      jurisdiction: fields.jurisdiction,
      subtotal: fields.subtotal ?? fields.total,
      vat_rate: fields.vatRate ?? 0,
      vat_amount: fields.vatAmount ?? 0,
      total: fields.total,
      amount_paid: fields.amountPaid,
    });
  }
  if (!extracted.result) {
    return route(
      "document",
      null,
      `The invoice could not be recorded: ${extracted.error ?? "unknown error"}.`,
    );
  }
  const invoiceId = extracted.result.invoice_id as string;
  if (credit) {
    return route(
      "invoice",
      invoiceId,
      `Apply the ${String(extracted.result.total)} credit to the vendor's account.`,
    );
  }

  const lookups = calls.filter((c) => c.name === "lookup_vendor");
  const lastLookup = lookups.at(-1);
  if (!lastLookup) {
    return tool("lookup_vendor", {
      name: fields.vendorTaxId ? null : fields.vendorName,
      tax_id: fields.vendorTaxId,
    });
  }
  const matches = (lastLookup.result?.matches ?? []) as Record<string, unknown>[];
  // A tax id can be misprinted; try the name once before giving up on the vendor.
  if (matches.length === 0 && lookups.length === 1 && fields.vendorTaxId && fields.vendorName) {
    return tool("lookup_vendor", { name: fields.vendorName, tax_id: null });
  }
  const vendor = matches[0];
  if (!vendor) {
    return route(
      "invoice",
      invoiceId,
      `${fields.vendorName ?? "The vendor"} (tax id ${fields.vendorTaxId ?? "none"}) is not in the vendor master and must be onboarded before payment.`,
    );
  }
  if (vendor.status !== "active") {
    return route(
      "invoice",
      invoiceId,
      `Vendor ${String(vendor.vendor_id)} is ${String(vendor.status)}.`,
    );
  }
  const vat = extracted.result.vat_check as { ok: boolean; issues: string[] };
  if (!vat.ok) return route("invoice", invoiceId, `VAT check failed: ${vat.issues.join("; ")}.`);

  const payment = lastOf(calls, "schedule_payment");
  if (!payment) {
    return tool("schedule_payment", {
      invoice_id: invoiceId,
      vendor_id: vendor.vendor_id,
      amount: round2((fields.total ?? 0) - fields.amountPaid),
      currency: fields.currency,
      pay_on: null,
    });
  }
  if (payment.error) {
    const reason = payment.error.split("\n").slice(1).join(" ") || payment.error;
    return route("invoice", invoiceId, `Payment was not scheduled: ${reason}`);
  }
  const approvedBy = payment.result?.approved_by as string | null;
  const balance =
    fields.amountPaid > 0 ? ` for the balance of ${String(extracted.result.balance_due)}` : "";
  return {
    kind: "final",
    text:
      `${label} for ${String(extracted.result.total)} passed the VAT check and vendor lookup. ` +
      `Payment ${String(payment.result?.payment_id)}${balance} is scheduled for ${String(payment.result?.pay_on)}` +
      (approvedBy ? `, approved by ${approvedBy}.` : ".") +
      " Nothing else needs doing.",
  };
}

function draft(
  language: "en" | "ar",
  name: string,
  category: Category,
  team: string,
  article: Record<string, unknown> | undefined,
): string {
  const guidance = article ? firstSentences(String(article.body), 2) : "";
  if (language === "ar") {
    return [
      `مرحباً ${name}،`,
      "",
      "شكراً لتواصلك معنا، وصلنا طلبك ونعمل عليه.",
      guidance,
      "",
      `سيتابع فريق ${TEAM_AR[team] ?? team} طلبك ويرد عليك في هذه المحادثة.`,
      "",
      "مع التحية،",
      "فريق دعم مرقاب",
    ].join("\n");
  }
  const opening: Record<Category, string> = {
    account_access: "Sorry you're locked out. Here is the quickest way back in.",
    billing: "Thanks for the details on your billing question.",
    outage: "Sorry for the disruption. Your report is with our engineers as a priority.",
    security: "Thank you for reporting this.",
    data: "Thanks for your question about your data.",
    other: "Thanks for getting in touch.",
  };
  return [
    `Hi ${name},`,
    "",
    opening[category],
    guidance,
    "",
    `Our ${team.replace("_", " ")} team has your ticket and will follow up here.`,
    "",
    "Best regards,",
    "Mirqab Support",
  ].join("\n");
}

function nextTicketStep(document: string, calls: Call[], c: Classification): Action {
  const t = readTicket(document);
  const customerCall = lastOf(calls, "lookup_customer");
  if (!customerCall)
    return tool("lookup_customer", { email: t.email, name: t.email ? null : t.senderName });
  const customer = customerCall.result?.customer as CustomerView | null | undefined;

  const search = lastOf(calls, "search_knowledge_base");
  if (!search) return tool("search_knowledge_base", { query: t.query });
  // Keyword search can surface an article that shares a word but not a topic (the Arabic
  // for "refund" also appears in "recovery codes"), so only an article owned by the team
  // that handles this category counts.
  const results = (search.result?.results ?? []) as Record<string, unknown>[];
  const article = results.find((a) => a.team === TEAM_FOR[t.category]);

  const team = article ? String(article.team) : TEAM_FOR[t.category];
  const vip = customer?.tier === "vip";
  const priority =
    t.category === "outage" && t.urgent
      ? "urgent"
      : t.category === "security"
        ? "urgent"
        : vip || t.category === "account_access" || t.urgent
          ? "high"
          : "normal";

  const created = lastOf(calls, "create_ticket");
  if (!created) {
    return tool("create_ticket", {
      customer_id: customer?.customer_id ?? null,
      subject: t.subject.slice(0, 160),
      summary: `${t.senderName ?? "A customer"} (${customer?.company ?? "unknown account"}) wrote about ${t.category.replace("_", " ")}: ${t.subject}`,
      category: t.category,
      priority,
      language: c.language,
    });
  }
  const ticketId = created.result?.ticket_id as string | undefined;
  if (!ticketId) {
    return { kind: "final", text: `Could not open a ticket: ${created.error ?? "unknown error"}` };
  }

  if (!lastOf(calls, "route_to_team")) {
    return tool("route_to_team", {
      team,
      subject_type: "ticket",
      subject_id: ticketId,
      reason: article
        ? `Matches "${String(article.title)}" (${String(article.article_id)}).`
        : `Category ${t.category}.`,
    });
  }

  const fullName = customer?.name ?? t.senderName ?? "";
  const firstName = fullName.split(/\s+/)[0] || (c.language === "ar" ? "عميلنا العزيز" : "there");
  if (!lastOf(calls, "draft_reply")) {
    return tool("draft_reply", {
      ticket_id: ticketId,
      language: c.language,
      body: draft(c.language, firstName, t.category, team, article),
    });
  }
  return {
    kind: "final",
    text:
      `Support request from ${fullName || "an unknown sender"} about ${t.category.replace("_", " ")}. ` +
      `Opened ticket ${ticketId} at ${priority} priority, routed it to ${team} and saved a ` +
      `reply draft in ${c.language === "ar" ? "Arabic" : "English"} for review before sending.`,
  };
}

export function nextAction(messages: MessageParam[]): Action {
  const { document, calls } = readConversation(messages);
  const classified = lastOf(calls, "classify_document");
  const c = classify(document);
  if (!classified) {
    return tool("classify_document", {
      document_type: c.documentType,
      language: c.language,
      confidence: c.confidence,
      rationale: c.rationale,
    });
  }
  switch (c.documentType) {
    case "invoice":
      return nextInvoiceStep(document, calls);
    case "support_ticket":
      return nextTicketStep(document, calls, c);
    case "other":
      return {
        kind: "final",
        text: `Not an invoice or a support request: ${c.rationale} No action taken.`,
      };
  }
}

// Roughly four characters per token. Only used so budgets and traces have numbers.
function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

export class ScriptedModel implements ModelClient {
  readonly model = "scripted";

  constructor(readonly standInFor: string) {}

  createMessage(request: ModelRequest, signal: AbortSignal): Promise<Message> {
    signal.throwIfAborted();
    const action = nextAction(request.messages);
    // Ids must be unique within a run, including across processes that pick up the same
    // run: the execution ledger is keyed by them. The position of the turn in the
    // conversation is, and it keeps traces identical from one run to the next.
    const n = request.messages.length;
    const content: Message["content"] =
      action.kind === "tool"
        ? [
            {
              type: "tool_use",
              id: `toolu_scripted_${n}`,
              name: action.name,
              input: action.input,
              caller: { type: "direct" },
            },
          ]
        : [{ type: "text", text: action.text, citations: null }];
    return Promise.resolve({
      id: `msg_scripted_${n}`,
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason: action.kind === "tool" ? "tool_use" : "end_turn",
      stop_sequence: null,
      stop_details: null,
      container: null,
      context_management: null,
      diagnostics: null,
      usage: {
        input_tokens: estimateTokens(request),
        output_tokens: estimateTokens(content),
        cache_creation: null,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        fallback_credit: null,
        inference_geo: null,
        iterations: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      },
    });
  }
}
