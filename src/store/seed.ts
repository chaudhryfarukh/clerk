import { addDays, localDate } from "../domain/calendar.js";
import { normalizeForSearch } from "../domain/text.js";
import type { Db } from "./db.js";

// Fictional master data for Mirqab Software, a B2B software company with offices in
// Riyadh, Dubai, London and Toronto. Every company, person, address and number here is
// invented. Phone numbers use ranges reserved for fiction where one exists (NANP 555-01xx,
// Ofcom's drama ranges). IBANs and tax numbers carry valid check digits so they pass
// format checks, but they were generated, not copied from real accounts.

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
    name: "Al Murabba Office Supplies Est.",
    aliases: ["Al Murabba Office Supplies", "مؤسسة المربع للمستلزمات المكتبية"],
    country: "SA",
    taxId: "302147896500003",
    currency: "SAR",
    iban: "SA2580000045619181468439",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1002",
    name: "Creekline Facility Services LLC",
    aliases: ["Creekline Facility Services", "Creekline FM"],
    country: "AE",
    taxId: "100492673800003",
    currency: "AED",
    // Switched from Emirates NBD to Mashreq after the vendor's letter; not yet verified.
    iban: "AE570337114127447036285",
    bankChangedDaysAgo: 6,
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1003",
    name: "Ropemaker Print Studio Ltd",
    aliases: ["Ropemaker Print Studio", "Ropemaker Print"],
    country: "GB",
    taxId: "GB381726439",
    currency: "GBP",
    iban: "GB93BARC20325319713512",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1004",
    name: "Humber Bay Freight Inc.",
    aliases: ["Humber Bay Freight"],
    country: "CA",
    region: "ON",
    taxId: "814527362RT0001",
    currency: "CAD",
    bankAccount: "transit 05172, institution 003, account 1093384",
    status: "active",
    termsDays: 45,
  },
  {
    id: "V-1005",
    name: "Ghaim Cloud Services Co.",
    aliases: ["Ghaim Cloud", "شركة غيم للخدمات السحابية"],
    country: "SA",
    taxId: "311875402900003",
    currency: "SAR",
    iban: "SA8310000059092804327843",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1006",
    name: "Pinecrest Telemetry LLC",
    aliases: ["Pinecrest Telemetry"],
    country: "US",
    taxId: "93-2714508",
    currency: "USD",
    bankAccount: "ACH routing 323070872, account 4418026615",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1007",
    name: "Barsha Kitchen Catering Services LLC",
    aliases: ["Barsha Kitchen Catering", "مطبخ البرشاء لخدمات التموين"],
    country: "AE",
    taxId: "100736218400003",
    currency: "AED",
    iban: "AE250306825182592023305",
    // Suspended after two failed food-safety inspections at the Dubai office pantry.
    status: "suspended",
    termsDays: 15,
  },
  {
    id: "V-1008",
    name: "Takhassusi Business Suites Co.",
    aliases: ["Takhassusi Business Suites", "شركة التخصصي لمكاتب الأعمال"],
    country: "SA",
    taxId: "300681247300003",
    currency: "SAR",
    iban: "SA1005000027131833200471",
    status: "active",
    termsDays: 15,
  },
  {
    id: "V-1009",
    name: "Hale & Northcote LLP",
    aliases: ["Hale and Northcote", "Hale Northcote"],
    country: "GB",
    taxId: "GB265901352",
    currency: "GBP",
    iban: "GB81HBUK40051536019364",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1010",
    name: "Dundas Ember Coffee Roasters Inc.",
    aliases: ["Dundas Ember Coffee", "Dundas Ember"],
    country: "CA",
    region: "ON",
    taxId: "703219543RT0001",
    currency: "CAD",
    bankAccount: "transit 01842, institution 004, account 5527190",
    status: "active",
    termsDays: 30,
  },
  {
    id: "V-1011",
    name: "Marina Arc Recruitment FZ-LLC",
    aliases: ["Marina Arc Recruitment", "Marina Arc"],
    country: "AE",
    taxId: "100248917600003",
    currency: "AED",
    iban: "AE600868089750478711792",
    status: "active",
    termsDays: 30,
  },
];

const CUSTOMERS = [
  [
    "C-2001",
    "Priya Natarajan",
    "priya.natarajan@danforthpayroll.ca",
    "+1 416 555 0142",
    "Danforth Payroll Services",
    "CA",
    "Business",
    "standard",
    "en",
  ],
  [
    "C-2002",
    "James Whitfield",
    "j.whitfield@whitfieldrowe.co.uk",
    "+44 20 7946 0731",
    "Whitfield & Rowe Architects",
    "GB",
    "Pro (annual)",
    "standard",
    "en",
  ],
  [
    "C-2003",
    "نورة العتيبي",
    "noura.alotaibi@sarawatretail.sa",
    "+966 55 012 3487",
    "Sarawat Retail Group",
    "SA",
    "Business",
    "standard",
    "ar",
  ],
  [
    "C-2004",
    "ليلى حداد",
    "layla.haddad@hittinlogistics.sa",
    "+966 50 771 2045",
    "Hittin Logistics",
    "SA",
    "Business (annual)",
    "standard",
    "ar",
  ],
  [
    "C-2005",
    "Omar Al-Mansoori",
    "omar.mansoori@alquozfreight.ae",
    "+971 50 412 7789",
    "Al Quoz Freightways",
    "AE",
    "Enterprise",
    "vip",
    "en",
  ],
  [
    "C-2006",
    "Sarah Okafor",
    "sarah.okafor@canonburydental.co.uk",
    "+44 20 7946 0518",
    "Canonbury Dental Group",
    "GB",
    "Pro",
    "standard",
    "en",
  ],
  [
    "C-2007",
    "Faisal Al-Qahtani",
    "faisal.alqahtani@arqaevents.sa",
    "+966 54 338 9120",
    "Arqa Events",
    "SA",
    "Enterprise",
    "vip",
    "en",
  ],
  [
    "C-2008",
    "Emily Tran",
    "emily@junctionbikeworks.ca",
    "+1 647 555 0119",
    "Junction Bike Works",
    "CA",
    "Starter",
    "standard",
    "en",
  ],
  [
    "C-2009",
    "Rania Khoury",
    "rania.khoury@deiraspice.ae",
    "+971 4 228 6403",
    "Deira Spice Traders",
    "AE",
    "Business",
    "standard",
    "en",
  ],
  [
    "C-2010",
    "Tom Brennan",
    "tom@brennanlettings.co.uk",
    "+44 20 7946 0284",
    "Brennan Lettings",
    "GB",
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
    body: "Mirqab will never ask you to change bank details or pay a new account by email. Forward suspicious messages to the security team and do not act on them. Changes to supplier bank details are verified by a call-back to a number already on file.",
  },
  {
    id: "KB-108",
    title: "Cancelling or downgrading a plan",
    language: "en",
    team: "billing",
    body: "Owners can cancel or move to a smaller plan from Settings > Billing > Plan. A cancellation takes effect at the end of the current billing period and the workspace becomes read-only for 60 days before it is deleted. Annual plans cancelled within 30 days of renewal are refunded pro rata; see the refund policy.",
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
  {
    id: "KB-203",
    title: "تصدير البيانات من مساحة العمل",
    language: "ar",
    team: "technical_support",
    body: "يستطيع مسؤولو مساحة العمل تصدير جميع السجلات بصيغة CSV من الإعدادات ثم البيانات ثم التصدير. يصل رابط التنزيل بالبريد الإلكتروني خلال ساعة إذا تجاوز حجم الملف ١ جيجابايت.",
  },
  {
    id: "KB-204",
    title: "استرداد المبالغ والخصم المكرر",
    language: "ar",
    team: "billing",
    body: "إذا خُصم الاشتراك مرتين، يُعاد المبلغ المكرر كاملاً إلى وسيلة الدفع الأصلية خلال ٥ إلى ١٠ أيام عمل بعد أن يتحقق منه فريق الفوترة. يمكن استرداد الاشتراكات السنوية بشكل نسبي خلال ٣٠ يوماً من تاريخ التجديد، وبعد ذلك نقدم رصيداً في الحساب. لا تُسترد الاشتراكات الشهرية لكن يمكن إلغاؤها في أي وقت.",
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
    // Paid through the ERP before Clerk existed. Resubmissions of these must be caught.
    const insertPayment = db.prepare(
      `INSERT INTO payments (id, invoice_id, vendor_id, invoice_number, amount_minor, currency, pay_on, run_id, approved_by, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, NULL, 'erp-import', ?)`,
    );
    const history: [string, string, string, number, string, number][] = [
      ["pay_seed_0412", "V-1001", "AMS-2026-0412", 310500, "SAR", 24],
      ["pay_seed_11704", "V-1002", "CFS-INV-11704", 1942500, "AED", 20],
      ["pay_seed_23981", "V-1003", "RPS-23981", 61200, "GBP", 41],
      ["pay_seed_29877", "V-1004", "HBF-29877", 603420, "CAD", 33],
      ["pay_seed_0688", "V-1005", "GCS-2026-0688", 7820000, "SAR", 79],
      ["pay_seed_1203", "V-1008", "TBS-2026-1203", 2875000, "SAR", 19],
    ];
    for (const [id, vendor, number, amount, currency, daysAgo] of history) {
      insertPayment.run(
        id,
        vendor,
        number,
        amount,
        currency,
        addDays(today, -daysAgo),
        now.toISOString(),
      );
    }
  })();
}
