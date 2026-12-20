import { describe, expect, it } from "vitest";
import { readInvoice } from "../src/model/reading.js";
import { sample } from "./helpers.js";

const invoice = (taxLine: string, totalLine: string) =>
  ["Supplier Ltd", taxLine, "", "INVOICE", "Invoice No: S-1", "Subtotal 100.00", totalLine].join(
    "\n",
  );

describe("scripted invoice reader", () => {
  it("takes the jurisdiction from the tax number before the currency", () => {
    expect(readInvoice(invoice("VAT Reg No: GB 265 9013 52", "Total USD 120.00"))).toMatchObject({
      currency: "USD",
      jurisdiction: "GB",
    });
    expect(readInvoice(invoice("TRN: 100248917600003", "Total USD 105.00")).jurisdiction).toBe(
      "AE",
    );
    expect(readInvoice(invoice("EIN 93-2714508", "Total USD 100.00")).jurisdiction).toBe("US");
    expect(readInvoice(sample("invoice-03.txt")).jurisdiction).toBe("CA-ON");
  });
});
