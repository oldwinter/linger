/**
 * Truncates a string to at most `maxCodeUnits` UTF-16 code units without
 * splitting a surrogate pair (0xD800-0xDBFF followed by 0xDC00-0xDFFF).
 */
export function truncateUtf16(value: string, maxCodeUnits: number): string {
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0) return "";
  const limit = Math.floor(maxCodeUnits);
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return value.slice(0, limit - 1);
  }
  return value.slice(0, limit);
}

/**
 * Truncates a string to at most `maxCodeUnits` UTF-16 code units, appending an
 * ellipsis when truncated while never leaving a dangling high surrogate.
 */
export function truncateUtf16WithEllipsis(
  value: string,
  maxCodeUnits: number,
  ellipsis = "\u2026",
): string {
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0) return "";
  const limit = Math.floor(maxCodeUnits);
  if (value.length <= limit) return value;
  if (limit <= ellipsis.length) return truncateUtf16(ellipsis, limit);
  return `${truncateUtf16(value, limit - ellipsis.length)}${ellipsis}`;
}
