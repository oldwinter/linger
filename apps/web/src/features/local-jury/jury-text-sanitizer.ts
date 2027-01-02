export function runeLength(value: string): number {
  return Array.from(value).length;
}

function clipRunes(
  trimmed: string,
  maxRunes: number,
  fallback: string,
): string {
  if (!trimmed) return fallback;
  const runes = Array.from(trimmed);
  if (runes.length <= maxRunes) return trimmed;
  if (maxRunes <= 1) return runes.slice(0, Math.max(0, maxRunes)).join("");
  return `${runes
    .slice(0, maxRunes - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * Collapses CR/LF/tabs and C0/DEL/C1 control characters into single spaces,
 * trims, and truncates cleanly by Unicode code points to match TeamHub
 * `juryverdict.cleanSingleLine`.
 */
export function sanitizeSingleLine(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  if (typeof value !== "string") return fallback;
  let cleaned = "";
  let prevWasSpace = false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      if (!prevWasSpace) {
        cleaned += " ";
        prevWasSpace = true;
      }
      continue;
    }
    if (ch === " ") {
      if (!prevWasSpace) {
        cleaned += " ";
        prevWasSpace = true;
      }
      continue;
    }
    cleaned += ch;
    prevWasSpace = false;
  }
  return clipRunes(cleaned.trim(), maxRunes, fallback);
}

/**
 * Normalizes CRLF/CR line endings to LF, strips disallowed C0/DEL/C1 control
 * characters (preserving `\n` and `\t`), and truncates cleanly by Unicode code
 * points to match TeamHub `juryverdict.cleanText`.
 */
export function sanitizeMultiline(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let cleaned = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code === 0x09 ||
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      cleaned += ch;
    }
  }
  return clipRunes(cleaned.trim(), maxRunes, fallback);
}

/**
 * Strips unsafe control chars, normalizes CRLF/CR line endings to LF, and
 * truncates cleanly by Unicode code points.
 */
export function sanitizeAndClipRunes(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  return sanitizeMultiline(value, maxRunes, fallback);
}
