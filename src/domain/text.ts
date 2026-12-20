import { normalizeDigits } from "./money.js";

const ARABIC_LETTER = /\p{Script=Arabic}/u;
// Harakat, superscript alef and tatweel carry no meaning for search.
const ARABIC_MARKS = /[\u064B-\u065F\u0670\u0640]/g;

export function arabicRatio(text: string): number {
  let arabic = 0;
  let letters = 0;
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue;
    letters++;
    if (ARABIC_LETTER.test(ch)) arabic++;
  }
  return letters === 0 ? 0 : arabic / letters;
}

/**
 * Folds text into the form both the knowledge-base index and queries use: lower case,
 * ASCII digits, Arabic diacritics stripped, alef/ya/ta marbuta variants unified and
 * the definite article removed, so "الفاتورة" and "فاتوره" find each other.
 */
export function normalizeForSearch(text: string): string {
  return normalizeDigits(text)
    .toLowerCase()
    .replace(ARABIC_MARKS, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((token) => (token.length > 4 ? token.replace(/^(?:وال|بال|فال|كال|لل|ال)/, "") : token))
    .join(" ");
}
