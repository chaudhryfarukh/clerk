import { beforeEach, describe, expect, it } from "vitest";
import { normalizeForSearch } from "../src/domain/text.js";
import { BusinessStore } from "../src/store/business.js";
import { openDb, type Db } from "../src/store/db.js";
import { RunStore } from "../src/store/runs.js";
import { seedIfEmpty } from "../src/store/seed.js";

let db: Db;
let business: BusinessStore;
let runs: RunStore;

beforeEach(() => {
  db = openDb(":memory:");
  seedIfEmpty(db, new Date("2026-12-20T09:00:00Z"));
  business = new BusinessStore(db);
  runs = new RunStore(db);
});

describe("normalizeForSearch", () => {
  it("folds Arabic spelling variants and the definite article", () => {
    expect(normalizeForSearch("الفاتورة")).toBe(normalizeForSearch("فاتوره"));
    expect(normalizeForSearch("إعادة")).toBe("اعاده");
    expect(normalizeForSearch("كَلِمَة")).toBe("كلمه");
  });
});

describe("BusinessStore", () => {
  it("seeds once", () => {
    seedIfEmpty(db, new Date());
    const { n } = db.prepare("SELECT count(*) AS n FROM vendors").get() as { n: number };
    expect(n).toBe(11);
  });

  it("finds vendors by tax id regardless of formatting", () => {
    expect(business.findVendors({ taxId: "GB 381 7264 39" }).map((v) => v.id)).toEqual(["V-1003"]);
  });

  it("finds vendors by Arabic alias and ignores legal suffixes", () => {
    expect(business.findVendors({ name: "شركة غيم للخدمات السحابية" }).map((v) => v.id)).toEqual([
      "V-1005",
    ]);
    expect(business.findVendors({ name: "HUMBER BAY FREIGHT" }).map((v) => v.id)).toEqual([
      "V-1004",
    ]);
    expect(business.findVendors({ name: "Sandgrouse Technical Trading LLC" })).toEqual([]);
  });

  it("falls back to the name when the tax id does not match", () => {
    const found = business.findVendors({ taxId: "999", name: "Al Murabba Office Supplies" });
    expect(found.map((v) => v.id)).toEqual(["V-1001"]);
  });

  it("dates the Creekline bank change relative to the seed time", () => {
    expect(business.getVendor("V-1002")?.bankDetailsChangedAt).toBe("2026-12-14");
  });

  it("searches the knowledge base in Arabic and English", () => {
    expect(business.searchArticles("لا أستطيع تسجيل الدخول")[0]?.id).toBe("KB-201");
    expect(business.searchArticles("lost my phone, two-factor codes")[0]?.id).toBe("KB-101");
  });

  it("does not let a query inject FTS syntax", () => {
    expect(() => business.searchArticles('refund" OR title:* NEAR(')).not.toThrow();
    expect(business.searchArticles("***")).toEqual([]);
  });

  it("enforces one payment per vendor invoice number", () => {
    const payment = {
      id: "pay_x",
      invoiceId: null,
      vendorId: "V-1001",
      invoiceNumber: "AMS-2026-0412",
      amountMinor: 100,
      currency: "SAR" as const,
      payOn: "2026-12-21",
      runId: null,
      approvedBy: null,
    };
    expect(business.insertPayment(payment)).toBe(false);
    expect(
      business.insertPayment({ ...payment, id: "pay_y", invoiceNumber: "AMS-2026-0999" }),
    ).toBe(true);
  });

  it("looks customers up by email case-insensitively", () => {
    expect(business.findCustomerByEmail("Omar.Mansoori@AlQuozFreight.AE")?.id).toBe("C-2005");
  });
});

describe("RunStore", () => {
  function createRun(id = "run_1") {
    return runs.create({
      id,
      document: "From: sam@example.com\nPlease call +44 20 7946 0958",
      sourceName: "t.txt",
      idempotencyKey: null,
      model: "scripted",
      standInFor: "claude-sonnet-5-5",
      state: { messages: [] },
    });
  }

  it("redacts the document preview but hashes the original", () => {
    const run = createRun();
    expect(run.documentPreview).toBe("From: [email]\nPlease call [phone]");
    expect(run.documentSha256).toHaveLength(64);
  });

  it("lists runs newest first with blocked, approved and rejected call counts", () => {
    createRun("run_a");
    createRun("run_b");
    const step = (status: string, kind: "tool" | "approval" = "tool", approved?: boolean) => ({
      kind,
      name: "schedule_payment",
      status,
      input: {},
      output: null,
      ...(approved !== undefined && {
        policy: { approval: { approved, reviewer: "maha.alharbi", note: null } },
      }),
      latencyMs: 0.2,
      startedAt: new Date(),
    });
    runs.appendStep("run_a", step("blocked"));
    runs.appendStep("run_a", step("ok"));
    runs.appendStep("run_a", step("ok", "tool", true));
    runs.appendStep("run_b", step("awaiting_approval"));
    runs.appendStep("run_b", step("rejected", "approval"));
    runs.appendStep("run_b", step("rejected"));

    const listed = runs.list({ limit: 10 });
    expect(listed.map((r) => [r.id, r.blockedCalls, r.approvedCalls, r.rejectedCalls])).toEqual([
      ["run_b", 0, 0, 1],
      ["run_a", 1, 1, 0],
    ]);
    expect(runs.list({ limit: 10, status: "completed" })).toEqual([]);
  });

  it("redacts trace steps and numbers them per run", () => {
    createRun();
    runs.appendStep("run_1", {
      kind: "tool",
      name: "lookup_customer",
      status: "ok",
      input: { email: "sam@example.com" },
      output: { note: "IBAN SA4420000001234567891234" },
      latencyMs: 1.4,
      startedAt: new Date(),
    });
    runs.appendStep("run_1", {
      kind: "model",
      name: "scripted",
      status: "ok",
      input: {},
      output: {},
      latencyMs: 3,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.001,
      },
      startedAt: new Date(),
    });
    const steps = runs.steps("run_1");
    expect(steps.map((s) => s.seq)).toEqual([1, 2]);
    expect(steps[0]?.input).toEqual({ email: "[redacted]" });
    expect(steps[0]?.output).toEqual({ note: "IBAN [iban]" });
    expect(runs.mustGet("run_1")).toMatchObject({ modelCalls: 1, inputTokens: 10, costUsd: 0.001 });
  });

  it("lets exactly one caller claim a paused run", () => {
    createRun();
    runs.pause("run_1", { messages: [1] }, 10, new Date());
    const claims = [runs.claimForResume("run_1"), runs.claimForResume("run_1")];
    expect(claims.sort()).toEqual([false, true]);
  });

  it("clears resumable state when a run finishes", () => {
    createRun();
    runs.finish("run_1", { status: "completed", summary: "done, mailed sam@example.com" }, 42);
    const run = runs.mustGet("run_1");
    expect(run).toMatchObject({
      status: "completed",
      summary: "done, mailed [email]",
      activeMs: 42,
    });
    expect(() => runs.loadState("run_1")).toThrow(/no resumable state/);
  });

  it("fails runs left running by a previous process", () => {
    createRun("run_a");
    createRun("run_b");
    runs.pause("run_b", {}, 0, new Date());
    expect(runs.failInterrupted()).toBe(1);
    expect(runs.mustGet("run_a")).toMatchObject({ status: "failed", failureReason: "interrupted" });
    expect(runs.mustGet("run_b").status).toBe("awaiting_approval");
  });
});
