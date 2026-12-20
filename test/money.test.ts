import { describe, expect, it } from "vitest";
import { formatMoney, normalizeDigits, parseAmount, toMinor } from "../src/domain/money.js";

describe("money", () => {
  it("converts to minor units without float drift", () => {
    expect(toMinor(4830.5)).toBe(483050);
    expect(toMinor(0.1 + 0.2)).toBe(30);
    expect(toMinor(19425)).toBe(1942500);
  });

  it("rejects amounts with more than two decimals", () => {
    expect(() => toMinor(10.005)).toThrow(/two decimal places/);
    expect(() => toMinor(Number.NaN)).toThrow(RangeError);
  });

  it("formats with grouping and currency code", () => {
    expect(formatMoney(7820000, "SAR")).toBe("SAR 78,200.00");
    expect(formatMoney(5, "GBP")).toBe("GBP 0.05");
    expect(formatMoney(-150, "AED")).toBe("AED -1.50");
  });

  it("normalizes Arabic-Indic and Extended Arabic-Indic digits", () => {
    expect(normalizeDigits("٧٨٬٢٠٠٫٠٠")).toBe("78,200.00");
    expect(normalizeDigits("۱۲۳")).toBe("123");
    expect(normalizeDigits("INV ١٢")).toBe("INV 12");
  });

  it("parses Western and Arabic amounts", () => {
    expect(parseAmount("1,234.50")).toBe(1234.5);
    expect(parseAmount("١٠٬٢٠٠٫٠٠")).toBe(10200);
    expect(parseAmount("12,345,678")).toBe(12345678);
    expect(parseAmount("12.345")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
  });
});
