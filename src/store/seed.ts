import { addDays, localDate } from "../domain/calendar.js";
import { normalizeForSearch } from "../domain/text.js";
import type { Db } from "./db.js";

// Fictional master data for "Falak Software", a B2B software company with offices in
// Riyadh, Dubai, London and Toronto. Names, numbers and addresses are invented; emails
// use reserved example domains.

interface VendorSeed {
  id: string;
  name: string;
  aliases: string[];
  country: string;
  region?: string;
  taxId: string;
  currency: string;
  iban?: string;
  bankAccount?: string;
  bankChangedDaysAgo?: number;
  status: "active" | "suspended";
  termsDays: number;
}

const VENDORS: VendorSeed[] = [
  {
    id: "V-1001",
    name: "Najd Office Supplies Co.",
    aliases: ["Najd Office Supplies", "مؤسسة نجد للمستلزمات المكتبية"],
    country: "SA",
    taxId: "310458712300003",
    currency: "SAR",
    iban: "SA4420000001234567891234",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1002",
    name: "Gulf Breeze Facilities LLC",
    aliases: ["Gulf Breeze Facilities", "Gulf Breeze Facilities Management"],
    country: "AE",
    taxId: "100384756200003",
    currency: "AED",
    iban: "AE070331234567890123456",
    bankChangedDaysAgo: 6,
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1003",
    name: "Thames Valley Print Ltd",
    aliases: ["Thames Valley Print"],
    country: "GB",
    taxId: "GB284661905",
    currency: "GBP",
    iban: "GB29NWBK60161331926819",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1004",
    name: "Maple Ridge Logistics Inc.",
    aliases: ["Maple Ridge Logistics"],
    country: "CA",
    region: "ON",
    taxId: "784512369RT0001",
    currency: "CAD",
    bankAccount: "transit 04512, institution 003, account 7744210",
    status: "active",
    termsDays: 45,
  },
  {
    id: "V-1005",
    name: "Bayan Cloud Services",
    aliases: ["Bayan Cloud", "شركة بيان للخدمات السحابية"],
    country: "SA",
    taxId: "302918475600003",
    currency: "SAR",
    iban: "SA0380000000608010167519",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1006",
    name: "Cascade Data Tools LLC",
    aliases: ["Cascade Data Tools"],
    country: "US",
    taxId: "91-4410273",
    currency: "USD",
    bankAccount: "ACH routing 125000105, account 66108812",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1007",
    name: "Al Waha Catering",
    aliases: ["الواحة للتموين"],
    country: "AE",
    taxId: "100994412500003",
    currency: "AED",
    iban: "AE460260001015048791101",
    status: "suspended",
    termsDays: 15,
  },
];

const CUSTOMERS = [
  [
    "C-2001",
    "Priya Natarajan",
    "priya.natarajan@example.com",
    "+1 (416) 555-0142",
    "Lakeshore Analytics",
    "CA",
    "Business",
    "standard",
    "en",
  ],
  [
    "C-2002",
    "James Whitfield",
    "j.whitfield@example.co.uk",
    "+44 161 496 0731",
    "Whitfield & Rowe Architects",
    "GB",
    "Pro (annual)",
    "standard",
    "en",
  ],
  [
    "C-2003",
    "نورة العتيبي",
    "noura.otaibi@example.sa",
    "+966 55 012 3487",
    "Rawabi Retail Group",
    "SA",
    "Business",
    "standard",
    "ar",
  ],
  [
    "C-2004",
    "ليلى حداد",
    "layla.haddad@example.sa",
    "+966 50 771 2045",
    "Sadeem Logistics",
    "SA",
    "Business (annual)",
    "standard",
    "ar",
  ],
  [
    "C-2005",
    "Omar Al-Mansoori",
    "omar.mansoori@example.ae",
    "+971 50 412 7789",
    "Emirates Freight Hub",
    "AE",
    "Enterprise",
    "vip",
    "en",
  ],
  [
    "C-2006",
    "Sarah Okafor",
    "sarah.okafor@example.com",
    "+1 512 555 0187",
    "Okafor Dental Group",
    "US",
    "Pro",
    "standard",
    "en",
  ],
] as const;

const ARTICLES = [
  {
    id: "KB-101",
    title: "Resetting two-factor authentication (2FA)",
    language: "en",
    team: "technical_support",
    body: "If a user has lost the phone that holds their authenticator, a workspace owner can reset 2FA from Admin > Security > Members. Users can also sign in with one of the recovery codes issued at enrolment. If the account owner is the one locked out, support resets 2FA only after a signed request from another workspace admin; we never reset 2FA on the strength of an email alone.",
  },
  {
    id: "KB-102",
    title: "Refunds on annual plans",
    language: "en",
    team: "billing",
    body: "Annual plans can be refunded pro rata within 30 days of the renewal date. After 30 days we offer account credit instead. Refunds go back to the original payment method and take 5-10 business days to appear. Monthly plans are not refunded but can be cancelled at any time.",
  },
  {
    id: "KB-103",
    title: "Adding your VAT or tax registration number to invoices",
    language: "en",
    team: "billing",
    body: "Add a VAT number (KSA, 15 digits), UAE TRN, UK VAT number or Canadian GST/HST number under Settings > Billing > Tax details. Invoices from the last 90 days can be reissued with the number on request; older invoices cannot be changed.",
  },
  {
    id: "KB-104",
    title: "Service status and incident response",
    language: "en",
    team: "technical_support",
    body: "Live service status and incident updates are published on the status page. Enterprise plans carry a 99.9% monthly uptime commitment; Priority 1 incidents (production outage, API errors for all requests) get a first response within 30 minutes, around the clock. Include request IDs and timestamps with UTC offsets when reporting errors.",
  },
  {
    id: "KB-105",
    title: "Exporting your data",
    language: "en",
    team: "technical_support",
    body: "Workspace admins can export all records as CSV from Settings > Data > Export, or page through the REST API. Exports larger than 1 GB are delivered as a download link by email within an hour.",
  },
  {
    id: "KB-106",
    title: "Single sign-on with SAML",
    language: "en",
    team: "technical_support",
    body: "Business and Enterprise plans support SAML 2.0 single sign-on with Okta, Microsoft Entra ID and Google Workspace. Once SSO is enforced, password and 2FA settings are managed by the identity provider.",
  },
  {
    id: "KB-107",
    title: "Reporting suspected phishing or payment fraud",
    language: "en",
    team: "security",
    body: "Falak will never ask you to change bank details or pay a new account by email. Forward suspicious messages to the security team and do not act on them. Changes to supplier bank details are verified by a call-back to a number already on file.",
  },
  {
    id: "KB-201",
    title: "إعادة تعيين كلمة المرور وتسجيل الدخول",
    language: "ar",
    team: "technical_support",
    body: "إذا لم تتمكن من تسجيل الدخول، استخدم رابط «نسيت كلمة المرور» في صفحة الدخول وسيصلك رابط إعادة التعيين خلال دقائق. تأكد من فحص مجلد الرسائل غير المرغوب فيها. إذا كانت المصادقة الثنائية مفعلة يمكنك استخدام أحد رموز الاسترداد. لا يطلب فريق الدعم كلمة المرور أبداً.",
  },
  {
    id: "KB-202",
    title: "إضافة الرقم الضريبي إلى الفواتير",
    language: "ar",
    team: "billing",
    body: "يمكن إضافة رقم تسجيل ضريبة القيمة المضافة (١٥ رقماً في المملكة العربية السعودية) أو رقم التسجيل الضريبي في الإمارات من الإعدادات ثم الفوترة ثم البيانات الضريبية. يمكن إعادة إصدار الفواتير الصادرة خلال آخر ٩٠ يوماً متضمنة الرقم الضريبي عند الطلب.",
  },
];

export function seedIfEmpty(db: Db, now: Date): void {
  const count = db.prepare("SELECT count(*) AS n FROM vendors").get() as { n: number };
  if (count.n > 0) return;

  const today = localDate(now, "UTC");
  const insertVendor = db.prepare(`
    INSERT INTO vendors (id, name, aliases, country, region, tax_id, currency, iban, bank_account,
                         bank_details_changed_at, status, payment_terms_days)
    VALUES (@id, @name, @aliases, @country, @region, @taxId, @currency, @iban, @bankAccount,
            @bankChangedAt, @status, @termsDays)`);
  const insertCustomer = db.prepare(
    "INSERT INTO customers (id, name, email, phone, company, country, plan, tier, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertArticle = db.prepare(
    "INSERT INTO kb_articles (id, title, body, language, team) VALUES (?, ?, ?, ?, ?)",
  );
  const indexArticle = db.prepare("INSERT INTO kb_index (id, content) VALUES (?, ?)");

  db.transaction(() => {
    for (const v of VENDORS) {
      insertVendor.run({
        ...v,
        aliases: v.aliases.join("|"),
        region: v.region ?? null,
        iban: v.iban ?? null,
        bankAccount: v.bankAccount ?? null,
        bankChangedAt:
          v.bankChangedDaysAgo === undefined ? null : addDays(today, -v.bankChangedDaysAgo),
      });
    }
    for (const c of CUSTOMERS) insertCustomer.run(...c);
    for (const a of ARTICLES) {
      insertArticle.run(a.id, a.title, a.body, a.language, a.team);
      indexArticle.run(a.id, normalizeForSearch(`${a.title} ${a.body}`));
    }
    // Already paid through the ERP last month; a resubmission must be caught.
    db.prepare(
      `INSERT INTO payments (id, invoice_id, vendor_id, invoice_number, amount_minor, currency, pay_on, run_id, approved_by, created_at)
       VALUES ('pay_seed_0412', NULL, 'V-1001', 'NOS-2026-0412', 310500, 'SAR', ?, NULL, 'erp-import', ?)`,
    ).run(addDays(today, -24), now.toISOString());
  })();
}
