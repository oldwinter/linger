/**
 * Fork-only channel resilience helpers shared across LingerX IM providers:
 * bounded jittered backoff, UTF-16 surrogate/grapheme-safe slicing, and
 * CommonMark §4.5 fence-safe Markdown chunking.
 */

export interface JitteredBackoffOptions {
  readonly attempt: number;
  readonly baseMs: number;
  readonly maxMs: number;
  readonly jitterRatio?: number;
  readonly minMs?: number;
  readonly random?: () => number;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

// CommonMark §4.5: 0-3 leading spaces, >= 3 backticks (info string cannot
// contain backticks) or >= 3 tildes.
const COMMONMARK_FENCE_OPEN_RE =
  /^( {0,3})(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/u;
const COMMONMARK_FENCE_CLOSE_BACKTICK_RE = /^ {0,3}(`{3,})[ \t]*$/u;
const COMMONMARK_FENCE_CLOSE_TILDE_RE = /^ {0,3}(~{3,})[ \t]*$/u;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Computes bounded exponential backoff with symmetric jitter (default +/-25%)
 * so concurrent channel bindings never stampede reconnects in lockstep.
 */
export function computeJitteredBackoffMs(
  options: JitteredBackoffOptions,
): number {
  const safeAttempt = Number.isFinite(options.attempt)
    ? Math.max(1, Math.floor(options.attempt))
    : 1;
  const step = Math.min(safeAttempt - 1, 16);
  const maxMs = Math.max(1, Math.floor(options.maxMs));
  const baseMs = Math.max(1, Math.floor(options.baseMs));
  const base = Math.min(baseMs * 2 ** step, maxMs);
  const ratio = Math.max(0, Math.min(options.jitterRatio ?? 0.25, 0.5));
  const random = options.random ?? Math.random;
  const rawSample = random();
  const sample = Number.isFinite(rawSample)
    ? Math.max(0, Math.min(1, rawSample))
    : 0.5;
  const factor = 1 - ratio + sample * ratio * 2;
  const minMs = Math.max(1, Math.min(options.minMs ?? 100, maxMs));
  return Math.max(minMs, Math.min(maxMs, Math.round(base * factor)));
}

/**
 * Computes the largest prefix length <= `maxChars` UTF-16 code units that
 * never splits a grapheme cluster or a UTF-16 surrogate pair.
 */
export function graphemeSafeSliceLength(
  text: string,
  maxChars: number,
): number {
  const limit = Math.max(1, Math.floor(maxChars));
  if (text.length <= limit) return text.length;
  let cut = 0;
  for (const { index, segment } of graphemeSegmenter.segment(text)) {
    const end = index + segment.length;
    if (end > limit) break;
    cut = end;
  }
  if (cut > 0) return cut;
  if (
    limit === 1 &&
    text.length >= 2 &&
    isHighSurrogate(text.charCodeAt(0)) &&
    isLowSurrogate(text.charCodeAt(1))
  ) {
    return 2;
  }
  if (limit > 1 && isHighSurrogate(text.charCodeAt(limit - 1))) {
    return limit - 1;
  }
  return Math.min(limit, text.length);
}

interface ParsedFenceBlock {
  readonly start: number;
  readonly indent: string;
  readonly marker: string;
  readonly info: string;
  readonly openerWithNewline: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly end: number;
  readonly hasClosingLine: boolean;
}

function parseOpeningFenceLine(line: string):
  | {
      readonly indent: string;
      readonly marker: string;
      readonly info: string;
    }
  | undefined {
  const match = COMMONMARK_FENCE_OPEN_RE.exec(line.replace(/\r$/u, ""));
  if (!match) return undefined;
  const indent = match[1] ?? "";
  if (match[2]) {
    return { indent, marker: match[2], info: match[3] ?? "" };
  }
  if (match[4]) {
    return { indent, marker: match[4], info: match[5] ?? "" };
  }
  return undefined;
}

function isMatchingClosingFenceLine(line: string, marker: string): boolean {
  const clean = line.replace(/\r$/u, "");
  const match =
    marker[0] === "`"
      ? COMMONMARK_FENCE_CLOSE_BACKTICK_RE.exec(clean)?.[1]
      : COMMONMARK_FENCE_CLOSE_TILDE_RE.exec(clean)?.[1];
  return Boolean(match && match.length >= marker.length);
}

function findNextFenceBlock(text: string): ParsedFenceBlock | undefined {
  let offset = 0;
  let opening:
    | {
        readonly start: number;
        readonly indent: string;
        readonly marker: string;
        readonly info: string;
        readonly openerWithNewline: string;
        readonly bodyStart: number;
      }
    | undefined;

  while (offset < text.length) {
    const nl = text.indexOf("\n", offset);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(offset, lineEnd);
    const nextOffset = nl < 0 ? text.length : nl + 1;

    if (!opening) {
      const parsed = parseOpeningFenceLine(line);
      if (parsed) {
        opening = {
          start: offset,
          indent: parsed.indent,
          marker: parsed.marker,
          info: parsed.info,
          openerWithNewline: `${parsed.indent}${parsed.marker}${parsed.info}\n`,
          bodyStart: nextOffset,
        };
      }
    } else if (isMatchingClosingFenceLine(line, opening.marker)) {
      return {
        ...opening,
        bodyEnd: offset,
        end: nextOffset,
        hasClosingLine: true,
      };
    }

    offset = nextOffset;
  }

  if (!opening) return undefined;
  return {
    ...opening,
    bodyEnd: text.length,
    end: text.length,
    hasClosingLine: false,
  };
}

/** Reports whether `text` leaves a CommonMark fenced code block unclosed. */
export function hasUnclosedCommonMarkFence(text: string): boolean {
  let activeMarker: string | undefined;
  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (!activeMarker) {
      const parsed = parseOpeningFenceLine(line);
      if (parsed) activeMarker = parsed.marker;
      continue;
    }
    if (isMatchingClosingFenceLine(line, activeMarker)) {
      activeMarker = undefined;
    }
  }
  return activeMarker !== undefined;
}

function splitPlainPreservingOrder(
  value: string,
  maxChars: number,
  preferNewlineOnly = false,
): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = value;
  while (rest.length > limit) {
    const windowLimit = graphemeSafeSliceLength(rest, limit);
    const window = rest.slice(0, windowLimit);
    const minBreak = preferNewlineOnly ? 0 : Math.floor(limit * 0.45);
    const newline = window.lastIndexOf("\n");
    let cut: number;
    if (newline >= minBreak && newline + 1 <= limit) {
      cut = newline + 1;
    } else if (!preferNewlineOnly) {
      const space = window.lastIndexOf(" ");
      cut = space > minBreak && space + 1 <= limit ? space + 1 : windowLimit;
    } else {
      cut = windowLimit;
    }
    const safeCut = Math.max(1, cut);
    chunks.push(rest.slice(0, safeCut));
    rest = rest.slice(safeCut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function splitCodeBodyChunks(
  body: string,
  maxBodyChars: number,
  marker: string,
): string[] {
  const normalized = body.replace(/\r\n?/gu, "\n");
  if (!normalized) return [];
  const limit = Math.max(1, Math.floor(maxBodyChars));
  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      const cleaned = rest.endsWith("\n") ? rest.slice(0, -1) : rest;
      chunks.push(cleaned);
      break;
    }
    if (rest.length === limit + 1 && rest.endsWith("\n")) {
      chunks.push(rest.slice(0, -1));
      break;
    }
    let windowLimit = graphemeSafeSliceLength(rest, limit);
    const window = rest.slice(0, windowLimit);
    const nl = window.lastIndexOf("\n");
    if (nl > 0) {
      chunks.push(rest.slice(0, nl));
      rest = rest.slice(nl + 1);
      continue;
    }
    if (nl === 0) {
      chunks.push("");
      rest = rest.slice(1);
      continue;
    }
    // Avoid an intra-line split whose continuation starts with a line matching
    // this block's closing fence (which would prematurely close the next chunk).
    const nextLineEnd = rest.indexOf("\n", windowLimit);
    const nextFirstLine = rest.slice(
      windowLimit,
      nextLineEnd < 0 ? rest.length : nextLineEnd,
    );
    if (windowLimit > 1 && isMatchingClosingFenceLine(nextFirstLine, marker)) {
      windowLimit = graphemeSafeSliceLength(rest, windowLimit - 1);
    }
    chunks.push(rest.slice(0, windowLimit));
    rest = rest.slice(windowLimit);
  }
  return chunks;
}

/**
 * Splits CommonMark Markdown monotonically into chunks <= `maxChars` UTF-16
 * code units while preserving UTF-16 surrogate pairs / grapheme clusters and
 * ensuring every fenced code block has its closing fence on its own line.
 */
export function splitFenceSafeMarkdown(
  text: string,
  maxChars: number,
  options: { readonly trimChunks?: boolean } = {},
): readonly string[] {
  if (maxChars < 1) return [];
  const limit = Math.floor(maxChars);
  const trimChunks = options.trimChunks === true;
  if (text.length <= limit && !hasUnclosedCommonMarkFence(text)) {
    const single = trimChunks ? text.trim() : text;
    return single ? [single] : [];
  }

  const rawChunks: string[] = [];
  let rest = text;
  while (rest) {
    const block = findNextFenceBlock(rest);
    if (!block) {
      rawChunks.push(...splitPlainPreservingOrder(rest, limit));
      break;
    }
    if (block.start > 0) {
      const prefix = rest.slice(0, block.start);
      rawChunks.push(...splitPlainPreservingOrder(prefix, limit));
      rest = rest.slice(block.start);
      continue;
    }

    const body = rest.slice(block.bodyStart, block.bodyEnd);
    const closing = block.marker;
    const fullOpener = block.openerWithNewline;
    const bareOpener = `${block.indent}${block.marker}\n`;
    const fullEmpty = `${fullOpener}${closing}`;

    // Preserve empty fenced blocks intact when they fit.
    if (!body && fullEmpty.length <= limit) {
      rawChunks.push(fullEmpty);
      rest = rest.slice(block.end);
      continue;
    }

    const fullWrapperLen = fullOpener.length + 1 + closing.length;
    const bareWrapperLen = bareOpener.length + 1 + closing.length;

    if (fullWrapperLen < limit) {
      const parts = splitCodeBodyChunks(
        body,
        limit - fullWrapperLen,
        block.marker,
      );
      if (parts.length === 0) {
        rawChunks.push(fullEmpty);
      } else {
        for (const part of parts) {
          rawChunks.push(`${fullOpener}${part}\n${closing}`);
        }
      }
    } else if (bareWrapperLen < limit) {
      // Opening info line is too long to fit alongside code + closing fence:
      // emit the info text first so nothing is lost, then wrap code in a bare fence.
      const infoText = block.info.trim();
      if (infoText) {
        rawChunks.push(...splitPlainPreservingOrder(`${infoText}\n`, limit));
      }
      const parts = splitCodeBodyChunks(
        body,
        limit - bareWrapperLen,
        block.marker,
      );
      if (parts.length === 0) {
        rawChunks.push(`${bareOpener}${closing}`);
      } else {
        for (const part of parts) {
          rawChunks.push(`${bareOpener}${part}\n${closing}`);
        }
      }
    } else {
      // Limit is smaller than even a bare fence wrapper: strip markers so no
      // unclosed fence or dropped payload can ever occur.
      const infoText = block.info.trim();
      const plainPayload = infoText ? `${infoText}\n${body}` : body;
      rawChunks.push(...splitPlainPreservingOrder(plainPayload, limit));
    }

    rest = rest.slice(block.end);
  }

  if (!trimChunks) return rawChunks;
  return rawChunks.map((chunk) => chunk.trim()).filter(Boolean);
}
