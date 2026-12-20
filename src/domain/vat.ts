import { formatMoney, type Currency } from "./money.js";

// Combined GST/HST rate by province. Provinces outside the HST system charge 5% GST
// here and their own PST/QST separately; we only check the federal/harmonized part.
const CANADA_GST_HST: Record<string, number> = {
  ON: 13,
  NS: 14,
  NB: 15,
  NL: 15,
  PE: 15,
  AB: 5,
  BC: 5,
  MB: 5,
  QC: 5,
  SK: 5,
  NT: 5,
  NU: 5,
  YT: 5,
};

// Standard and reduced rates we accept without a human looking. Zero-rated supplies
// are legitimate but rare for our vendors, so 0% is flagged rather than trusted.
const RATES: Record<string, number[]> = {
  SA: [15],
  AE: [5],
  GB: [20, 5],
};

// VAT is often rounded per line, so the invoice total can drift from subtotal x rate
// by a few minor units. Five covers ten lines of half-unit rounding.
export const VAT_TOLERANCE_MINOR = 5;

export interface VatInput {
  jurisdiction: string;
  currency: Currency;
  subtotalMinor: number;
  vatRate: number;
  vatMinor: number;
  totalMinor: number;
}

export interface VatCheck {
  applicable: boolean;
  ok: boolean;
  expectedRates: number[];
  expectedVatMinor: number | null;
  issues: string[];
}

export function expectedRates(jurisdiction: string): number[] | null {
  const [country, region] = jurisdiction.toUpperCase().split("-");
  if (country === "CA") {
    const rate = region ? CANADA_GST_HST[region] : undefined;
    return rate === undefined ? null : [rate];
  }
  return (country !== undefined && RATES[country]) || null;
}

/** Applies a percentage rate to a minor-unit amount, rounding half up, without float error. */
export function applyRate(amountMinor: number, ratePercent: number): number {
  // Rates such as 9.975% need three decimals, so work in thousandths of a percent.
  const milli = BigInt(Math.round(ratePercent * 1000));
  const numerator = BigInt(amountMinor) * milli;
  const denominator = 100_000n;
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

export function checkVat(input: VatInput): VatCheck {
  const issues: string[] = [];
  const country = input.jurisdiction.toUpperCase().split("-")[0];

  if (input.subtotalMinor + input.vatMinor !== input.totalMinor) {
    const diff = input.totalMinor - input.subtotalMinor - input.vatMinor;
    if (Math.abs(diff) > 1) {
      issues.push(
        `subtotal + VAT = ${formatMoney(input.subtotalMinor + input.vatMinor, input.currency)}, ` +
          `but the invoice total is ${formatMoney(input.totalMinor, input.currency)}`,
      );
    }
  }

  // The US has no VAT; sales tax depends on the buyer's state and is out of scope.
  if (country === "US") {
    return {
      applicable: false,
      ok: issues.length === 0,
      expectedRates: [],
      expectedVatMinor: null,
      issues,
    };
  }

  const rates = expectedRates(input.jurisdiction);
  if (!rates) {
    issues.push(`no VAT/GST rules for jurisdiction ${input.jurisdiction}`);
    return { applicable: true, ok: false, expectedRates: [], expectedVatMinor: null, issues };
  }
  if (!rates.includes(input.vatRate)) {
    issues.push(
      `${input.vatRate}% is not a standard rate for ${input.jurisdiction} (expected ${rates.join("% or ")}%)`,
    );
  }

  const expectedVatMinor = applyRate(input.subtotalMinor, input.vatRate);
  const drift = Math.abs(expectedVatMinor - input.vatMinor);
  if (drift > VAT_TOLERANCE_MINOR) {
    issues.push(
      `${input.vatRate}% of ${formatMoney(input.subtotalMinor, input.currency)} is ` +
        `${formatMoney(expectedVatMinor, input.currency)}, but the invoice states ` +
        `${formatMoney(input.vatMinor, input.currency)}`,
    );
  }

  return {
    applicable: true,
    ok: issues.length === 0,
    expectedRates: rates,
    expectedVatMinor,
    issues,
  };
}
