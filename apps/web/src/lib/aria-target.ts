/**
 * Normalizes a target entity label for use inside a target-scoped `aria-label`,
 * collapsing whitespace and truncating safely by Unicode code points so
 * surrogate pairs (emoji) are never split and blank values return `""`.
 */
export function compactAriaTarget(
  raw: string | null | undefined,
  maxCodePoints = 80,
): string {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxCodePoints) return normalized;
  return `${chars
    .slice(0, Math.max(1, maxCodePoints - 1))
    .join("")
    .trimEnd()}\u2026`;
}
