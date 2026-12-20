import { describe, expect, it } from "vitest";
import { redact, redactText } from "../src/domain/redact.js";

describe("redactText", () => {
  it("masks emails, including non-ASCII local parts", () => {
    expect(redactText("Contact layla.haddad@example.com today")).toBe("Contact [email] today");
    expect(redactText("نورة <noura@example.sa>")).toBe("نورة <[email]>");
  });

  it("masks IBANs with and without spaces", () => {
    expect(redactText("IBAN: SA4420000001234567891234")).toBe("IBAN: [iban]");
    expect(redactText("pay to AE07 0331 2345 6789 0123 456 please")).toBe("pay to [iban] please");
    expect(redactText("GB29 NWBK 6016 1331 9268 19")).toBe("[iban]");
  });

  it("leaves VAT numbers, invoice numbers, dates and amounts alone", () => {
    const text = "VAT GB123456789, TRN 310123456700003, INV-2026-0417, 2026-11-03, SAR 4,830.00";
    expect(redactText(text)).toBe(text);
  });

  it("masks international and local phone numbers", () => {
    expect(redactText("call +966 50 123 4567")).toBe("call [phone]");
    expect(redactText("call +1 (416) 555-0142")).toBe("call [phone]");
    expect(redactText("tel (416) 555-0142")).toBe("tel [phone]");
    expect(redactText("mobile 050 123 4567")).toBe("mobile [phone]");
    expect(redactText("office 020 7946 0958")).toBe("office [phone]");
  });

  it("masks phone numbers written in Arabic-Indic digits", () => {
    expect(redactText("جوال: ٠٥٠ ١٢٣ ٤٥٦٧")).toBe("جوال: [phone]");
    expect(redactText("هاتف +٩٦٦ ٥٠ ١٢٣ ٤٥٦٧")).toBe("هاتف [phone]");
  });
});

describe("redact", () => {
  it("walks nested values and masks sensitive keys", () => {
    const input = {
      vendor: { name: "Al Murabba Office Supplies", iban: "SA0000", email: null },
      notes: ["reach me at sam@example.com"],
      amount: 4830,
    };
    expect(redact(input)).toEqual({
      vendor: { name: "Al Murabba Office Supplies", iban: "[redacted]", email: null },
      notes: ["reach me at [email]"],
      amount: 4830,
    });
  });
});
