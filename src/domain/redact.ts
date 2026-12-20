// Traces are for debugging and audit, so they keep the shape of what happened but not
// the personal data. Redaction is pattern-based and errs towards over-matching: a
// masked invoice number costs less than a leaked phone number.

const D = "[0-9\\u0660-\\u0669\\u06F0-\\u06F9]";
// \b is ASCII-only in JS, which silently fails next to Arabic-Indic digits.
const START = "(?<![\\p{L}\\p{N}])";
const END = "(?![\\p{L}\\p{N}])";

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const IBAN = new RegExp(`${START}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]){11,30}${END}`, "gu");
const PHONE_PATTERNS = [
  // +966 50 123 4567, +1 (416) 555-0142, +44 20 7946 0958
  new RegExp(`\\+\\s?${D}{1,3}(?:[\\s.-]?\\(?${D}{1,4}\\)?){2,4}${END}`, "gu"),
  // (416) 555-0142, 416-555-0142
  new RegExp(`${START}\\(?${D}{3}\\)?[\\s.-]${D}{3}[\\s.-]${D}{4}${END}`, "gu"),
  // Local numbers with a trunk prefix: 050 123 4567, 020 7946 0958, 07700 900123
  new RegExp(`${START}0${D}{2,4}[\\s-]?${D}{3,4}[\\s-]?${D}{3,4}${END}`, "gu"),
];

const SENSITIVE_KEYS = /^(email|phone|iban|account_number|bank_account)$/i;

export function redactText(text: string): string {
  let out = text.replace(EMAIL, "[email]").replace(IBAN, "[iban]");
  for (const pattern of PHONE_PATTERNS) out = out.replace(pattern, "[phone]");
  return out;
}

/** Deep-copies a JSON-like value with every string redacted and sensitive keys masked. */
export function redact(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.test(key) && inner != null ? "[redacted]" : redact(inner);
    }
    return out;
  }
  return value;
}
