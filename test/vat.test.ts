import { describe, expect, it } from "vitest";
import { applyRate, checkVat, expectedRates } from "../src/domain/vat.js";

describe("applyRate", () => {
  it("rounds half up in integer arithmetic", () => {
    expect(applyRate(420000, 15)).toBe(63000);
    expect(applyRate(1, 50)).toBe(1); // 0.5 -> 1
    expect(applyRate(10000, 9.975)).toBe(998); // 997.5 -> 998
    // Large enough that float multiplication would lose precision.
    expect(applyRate(9_007_199_254_740, 15)).toBe(1_351_079_888_211);
  });
});

describe("checkVat", () => {
  const base = { currency: "SAR" as const };

  it("accepts a correct Saudi invoice at 15%", () => {
    const r = checkVat({
      ...base,
      jurisdiction: "SA",
      subtotalMinor: 420000,
      vatRate: 15,
      vatMinor: 63000,
      totalMinor: 483000,
    });
    expect(r).toMatchObject({ applicable: true, ok: true, expectedVatMinor: 63000, issues: [] });
  });

  it("accepts the UAE 5% rate and rejects 15% there", () => {
    const ok = checkVat({
      currency: "AED",
      jurisdiction: "AE",
      subtotalMinor: 1850000,
      vatRate: 5,
      vatMinor: 92500,
      totalMinor: 1942500,
    });
    expect(ok.ok).toBe(true);

    const wrong = checkVat({
      currency: "AED",
      jurisdiction: "AE",
      subtotalMinor: 100000,
      vatRate: 15,
      vatMinor: 15000,
      totalMinor: 115000,
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.issues[0]).toMatch(/not a standard rate for AE \(expected 5%\)/);
  });

  it("flags a UK invoice whose VAT does not match 20%", () => {
    const r = checkVat({
      currency: "GBP",
      jurisdiction: "GB",
      subtotalMinor: 124000,
      vatRate: 20,
      vatMinor: 28400,
      totalMinor: 152400,
    });
    expect(r.ok).toBe(false);
    expect(r.expectedVatMinor).toBe(24800);
    expect(r.issues).toEqual([
      "20% of GBP 1,240.00 is GBP 248.00, but the invoice states GBP 284.00",
    ]);
  });

  it("tolerates per-line rounding drift but not more", () => {
    const args = {
      currency: "GBP" as const,
      jurisdiction: "GB",
      subtotalMinor: 100000,
      vatRate: 20,
    };
    expect(checkVat({ ...args, vatMinor: 20005, totalMinor: 120005 }).ok).toBe(true);
    expect(checkVat({ ...args, vatMinor: 20006, totalMinor: 120006 }).ok).toBe(false);
  });

  it("uses the provincial HST rate in Canada", () => {
    expect(expectedRates("CA-ON")).toEqual([13]);
    expect(expectedRates("CA-NS")).toEqual([14]);
    expect(expectedRates("CA-AB")).toEqual([5]);
    expect(expectedRates("CA")).toBeNull();

    const r = checkVat({
      currency: "CAD",
      jurisdiction: "CA-ON",
      subtotalMinor: 1280000,
      vatRate: 5,
      vatMinor: 64000,
      totalMinor: 1344000,
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatch(/expected 13%/);
  });

  it("flags zero-rated invoices for a human", () => {
    const r = checkVat({
      ...base,
      jurisdiction: "SA",
      subtotalMinor: 100000,
      vatRate: 0,
      vatMinor: 0,
      totalMinor: 100000,
    });
    expect(r.ok).toBe(false);
  });

  it("catches totals that do not add up", () => {
    const r = checkVat({
      ...base,
      jurisdiction: "SA",
      subtotalMinor: 100000,
      vatRate: 15,
      vatMinor: 15000,
      totalMinor: 125000,
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatch(/invoice total is SAR 1,250.00/);
  });

  it("treats the US as not applicable but still checks the arithmetic", () => {
    const r = checkVat({
      currency: "USD",
      jurisdiction: "US",
      subtotalMinor: 50000,
      vatRate: 0,
      vatMinor: 0,
      totalMinor: 50000,
    });
    expect(r).toMatchObject({ applicable: false, ok: true });
  });

  it("refuses to guess for unknown jurisdictions", () => {
    const r = checkVat({
      ...base,
      jurisdiction: "FR",
      subtotalMinor: 100,
      vatRate: 20,
      vatMinor: 20,
      totalMinor: 120,
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatch(/no VAT\/GST rules/);
  });
});
