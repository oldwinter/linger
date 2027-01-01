/**
 * Structured outcome returned when canceling a queued Room/Thread message.
 * Only `"canceled"` represents a confirmed withdrawal in the active Room whose
 * original text may safely be restored to the composer draft.
 */
export type QueuedMessageCancelOutcome =
  | "canceled"
  | "canceled_quote"
  | "already_claimed"
  | "not_queued"
  | "failed"
  | "stale_room";

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isBidiControl(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function isAsciiOrUnicodeSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Single-pass O(n) Unicode code-point truncation that never splits UTF-16
 * surrogate pairs and strips any pre-existing lone surrogates.
 */
export function truncateCodePointsSafe(
  text: string,
  maxCodePoints: number,
): string {
  if (maxCodePoints <= 0 || text.length === 0) return "";
  const parts: string[] = [];
  let count = 0;
  let truncated = false;

  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
        if (count >= maxCodePoints) {
          truncated = true;
          break;
        }
        parts.push(text.slice(i, i + 2));
        count += 1;
        i += 2;
        continue;
      }
      // Skip lone high surrogate so output stays valid UTF-16.
      i += 1;
      continue;
    }
    if (isLowSurrogate(code)) {
      // Skip lone low surrogate.
      i += 1;
      continue;
    }
    if (count >= maxCodePoints) {
      truncated = true;
      break;
    }
    parts.push(text[i]!);
    count += 1;
    i += 1;
  }

  return truncated ? `${parts.join("")}\u2026` : parts.join("");
}

/**
 * Normalizes a withdrawn queued message for lossless restoration into the
 * composer while preserving newlines, tabs, Markdown, CJK, and non-BMP emojis.
 * Strict O(n) single-pass scanner with zero backtracking regexes.
 */
export function normalizeWithdrawnMessageDraft(rawMessage: string): string {
  if (typeof rawMessage !== "string" || rawMessage.length === 0) return "";

  const parts: string[] = [];
  for (let i = 0; i < rawMessage.length; ) {
    const code = rawMessage.charCodeAt(i);
    if (code === 0x0d /* \r */) {
      parts.push("\n");
      if (i + 1 < rawMessage.length && rawMessage.charCodeAt(i + 1) === 0x0a) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (isHighSurrogate(code)) {
      if (
        i + 1 < rawMessage.length &&
        isLowSurrogate(rawMessage.charCodeAt(i + 1))
      ) {
        parts.push(rawMessage.slice(i, i + 2));
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (isLowSurrogate(code)) {
      i += 1;
      continue;
    }
    if (
      (code < 0x20 && code !== 0x0a && code !== 0x09) ||
      code === 0x7f ||
      isBidiControl(code)
    ) {
      i += 1;
      continue;
    }
    parts.push(rawMessage[i]!);
    i += 1;
  }

  const normalized = parts.join("");
  let start = 0;
  let end = normalized.length;
  while (start < end && isAsciiOrUnicodeSpace(normalized.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isAsciiOrUnicodeSpace(normalized.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end > start ? normalized.slice(start, end) : "";
}

/**
 * Single-pass O(n) single-line preview for aria labels and the inline fallback
 * recovery banner, collapsing whitespace and truncating safely by code point.
 */
export function formatWithdrawnPreview(
  rawMessage: string,
  maxCodePoints = 64,
): string {
  if (typeof rawMessage !== "string" || rawMessage.length === 0) return "";

  const parts: string[] = [];
  let inSpace = true;

  for (let i = 0; i < rawMessage.length; ) {
    const code = rawMessage.charCodeAt(i);
    if (isAsciiOrUnicodeSpace(code)) {
      if (!inSpace) {
        parts.push(" ");
        inSpace = true;
      }
      i += 1;
      continue;
    }
    if (isHighSurrogate(code)) {
      if (
        i + 1 < rawMessage.length &&
        isLowSurrogate(rawMessage.charCodeAt(i + 1))
      ) {
        parts.push(rawMessage.slice(i, i + 2));
        inSpace = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (isLowSurrogate(code)) {
      i += 1;
      continue;
    }
    if (code < 0x20 || code === 0x7f || isBidiControl(code)) {
      i += 1;
      continue;
    }
    parts.push(rawMessage[i]!);
    inSpace = false;
    i += 1;
  }

  if (parts.length > 0 && parts[parts.length - 1] === " ") {
    parts.pop();
  }
  return truncateCodePointsSafe(parts.join(""), maxCodePoints);
}

/**
 * Only a confirmed `"canceled"` outcome with non-empty text may restore the
 * withdrawn message back into the composer draft.
 */
export function shouldRestoreWithdrawnDraft(
  outcome: void | QueuedMessageCancelOutcome,
  rawMessage: string,
): boolean {
  if (outcome !== "canceled") return false;
  return normalizeWithdrawnMessageDraft(rawMessage).length > 0;
}
