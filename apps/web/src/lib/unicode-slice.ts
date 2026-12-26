/**
 * Single-pass O(n) Unicode-safe string slicing and truncation helpers.
 *
 * Uses `Intl.Segmenter` (granularity: "grapheme") when available with a
 * `for..of` code-point fallback, zero regular expressions, and explicit lone
 * UTF-16 surrogate stripping so non-BMP emojis, variation-selector sequences,
 * ZWJ clusters, and regional flags are never split into lone surrogates or
 * U+FFFD replacement glyphs.
 */

interface GraphemeSegment {
  readonly segment: string;
}
interface GraphemeSegmenter {
  segment(input: string): Iterable<GraphemeSegment>;
}

let cachedSegmenter: GraphemeSegmenter | null | undefined;

function getGraphemeSegmenter(): GraphemeSegmenter | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter;
  if (
    typeof Intl !== "undefined" &&
    "Segmenter" in Intl &&
    typeof Intl.Segmenter === "function"
  ) {
    cachedSegmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
  } else {
    cachedSegmenter = null;
  }
  return cachedSegmenter;
}

function sanitizeSegment(segment: string): string {
  let hasLone = false;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < segment.length ? segment.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      hasLone = true;
      break;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      hasLone = true;
      break;
    }
  }
  if (!hasLone) return segment;

  let cleaned = "";
  for (const ch of segment) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) continue;
    cleaned += ch;
  }
  return cleaned;
}

export function iterateGraphemes(value: string): Iterable<string> {
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    return {
      *[Symbol.iterator]() {
        for (const { segment } of segmenter.segment(value)) {
          const safe = sanitizeSegment(segment);
          if (safe) yield safe;
        }
      },
    };
  }
  return {
    *[Symbol.iterator]() {
      for (const ch of value) {
        const cp = ch.codePointAt(0);
        if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) continue;
        yield ch;
      }
    },
  };
}

/** Returns the first non-surrogate Unicode grapheme cluster, or `""` when empty. */
export function firstUnicodeChar(value: string): string {
  if (!value) return "";
  for (const grapheme of iterateGraphemes(value)) {
    return grapheme;
  }
  return "";
}

/**
 * Slices at most `max` Unicode grapheme clusters in a single O(n) pass without
 * ever splitting a UTF-16 surrogate pair, variation selector, or ZWJ emoji.
 */
export function sliceUnicodeCodePoints(value: string, max: number): string {
  if (!value || Number.isNaN(max)) return "";
  const limit = Math.floor(max);
  if (limit <= 0) return "";
  let out = "";
  let count = 0;
  for (const grapheme of iterateGraphemes(value)) {
    if (count >= limit) break;
    out += grapheme;
    count += 1;
  }
  return out;
}

/**
 * Truncates `value` to at most `max` Unicode grapheme clusters in a single O(n)
 * pass, appending `ellipsis` only when additional graphemes exist past `max`.
 */
export function truncateUnicode(
  value: string,
  max: number,
  ellipsis = "\u2026",
  options?: { readonly trimEnd?: boolean },
): string {
  if (!value || Number.isNaN(max)) return "";
  const limit = Math.floor(max);
  if (limit <= 0) return "";
  let out = "";
  let count = 0;
  let truncated = false;
  for (const grapheme of iterateGraphemes(value)) {
    if (count >= limit) {
      truncated = true;
      break;
    }
    out += grapheme;
    count += 1;
  }
  if (!truncated) return out;
  const prefix = options?.trimEnd ? out.trimEnd() : out;
  return `${prefix}${ellipsis}`;
}
