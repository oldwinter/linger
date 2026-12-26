import { sliceUnicodeCodePoints, truncateUnicode } from "./unicode-slice";

/**
 * Normalizes a target entity label for use inside a target-scoped `aria-label`,
 * collapsing whitespace, stripping lone UTF-16 surrogates, and truncating
 * safely by Unicode grapheme clusters so emoji and ZWJ sequences are never
 * split and blank or non-positive limits return `""`.
 */
export function compactAriaTarget(
  raw: string | null | undefined,
  maxLength = 80,
): string {
  if (typeof raw !== "string" || Number.isNaN(maxLength)) return "";
  const limit = Math.floor(maxLength);
  if (limit <= 0) return "";
  const normalized = sliceUnicodeCodePoints(raw, Number.POSITIVE_INFINITY)
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  if (limit === 1) return sliceUnicodeCodePoints(normalized, 1);
  if (sliceUnicodeCodePoints(normalized, limit) === normalized) {
    return normalized;
  }
  return truncateUnicode(normalized, limit - 1, "\u2026", { trimEnd: true });
}
