export const CURRENCIES = ["SAR", "AED", "USD", "GBP", "CAD"] as const;
export type Currency = (typeof CURRENCIES)[number];

// Every supported currency has two minor digits. Three-digit currencies (KWD, BHD,
// OMR) are left out on purpose rather than half-supported.
const MINOR_PER_MAJOR = 100;

/** Converts a major-unit amount (e.g. 4830.5) to integer minor units (483050). */
export function toMinor(amount: number): number {
  if (!Number.isFinite(amount)) throw new RangeError("amount must be a finite number");
  const scaled = amount * MINOR_PER_MAJOR;
  const minor = Math.round(scaled);
  if (Math.abs(scaled - minor) > 1e-6) {
    throw new RangeError(`amount ${amount} has more than two decimal places`);
  }
  return minor;
}

export function fromMinor(minor: number): number {
  return minor / MINOR_PER_MAJOR;
}

export function formatMoney(minor: number, currency: Currency): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const major = Math.floor(abs / MINOR_PER_MAJOR).toLocaleString("en-US");
  const cents = String(abs % MINOR_PER_MAJOR).padStart(2, "0");
  return `${currency} ${sign}${major}.${cents}`;
}

const ARABIC_INDIC_ZERO = 0x0660;
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0;

/**
 * Maps Arabic-Indic (U+0660..) and Extended Arabic-Indic (U+06F0..) digits to ASCII,
 * along with the Arabic decimal (U+066B) and thousands (U+066C) separators. Invoices
 * from Saudi and Emirati suppliers routinely use these.
 */
export function normalizeDigits(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= ARABIC_INDIC_ZERO && cp <= ARABIC_INDIC_ZERO + 9) {
      out += String(cp - ARABIC_INDIC_ZERO);
    } else if (cp >= EXTENDED_ARABIC_INDIC_ZERO && cp <= EXTENDED_ARABIC_INDIC_ZERO + 9) {
      out += String(cp - EXTENDED_ARABIC_INDIC_ZERO);
    } else if (ch === "\u066B") {
      out += ".";
    } else if (ch === "\u066C") {
      out += ",";
    } else {
      out += ch;
    }
  }
  return out;
}

/** Parses "1,234.50", "1234.5" or "١٬٢٣٤٫٥٠". Returns null when the text is not an amount. */
export function parseAmount(text: string): number | null {
  const cleaned = normalizeDigits(text)
    .trim()
    .replace(/,(?=\d{3}(\D|$))/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return Number(cleaned);
}
