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

export interface FenceSafeMarkdownOptions {
  readonly trimChunks?: boolean;
  /**
   * Optional provider-specific ranges (such as URLs in Feishu) that plain-text
   * splitting should avoid breaking when the whole span fits inside `maxChars`.
   */
  readonly avoidSplitRanges?: (
    text: string,
  ) => readonly { readonly start: number; readonly end: number }[];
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

function mightContainFenceSyntax(text: string): boolean {
  return text.includes("```") || text.includes("~~~");
}

/**
 * Computes bounded exponential backoff with symmetric jitter (default +/-25%)
 * so concurrent channel bindings never stampede reconnects in lockstep.
 * Non-finite inputs always fall back to safe finite defaults (never returns NaN).
 */
export function computeJitteredBackoffMs(
  options: JitteredBackoffOptions,
): number {
  const safeAttempt = Number.isFinite(options.attempt)
    ? Math.max(1, Math.floor(options.attempt))
    : 1;
  const step = Math.min(safeAttempt - 1, 16);
  const baseMs = Number.isFinite(options.baseMs)
    ? Math.max(1, Math.floor(options.baseMs))
    : 1_000;
  const maxMs = Number.isFinite(options.maxMs)
    ? Math.max(1, Math.floor(options.maxMs))
    : Math.max(baseMs, 60_000);
  const base = Math.min(baseMs * 2 ** step, maxMs);
  const rawRatio = options.jitterRatio;
  const ratio =
    rawRatio !== undefined && Number.isFinite(rawRatio)
      ? Math.max(0, Math.min(rawRatio, 0.5))
      : 0.25;
  const random = options.random ?? Math.random;
  const rawSample = random();
  const sample = Number.isFinite(rawSample)
    ? Math.max(0, Math.min(1, rawSample))
    : 0.5;
  const factor = 1 - ratio + sample * ratio * 2;
  const rawMinMs = options.minMs;
  const safeMinMs =
    rawMinMs !== undefined && Number.isFinite(rawMinMs)
      ? Math.max(1, Math.floor(rawMinMs))
      : 100;
  const minMs = Math.max(1, Math.min(safeMinMs, maxMs));
  return Math.max(minMs, Math.min(maxMs, Math.round(base * factor)));
}

/**
 * Computes the largest prefix length <= `maxChars` UTF-16 code units that
 * never splits a grapheme cluster or a UTF-16 surrogate pair.
 *
 * Contract:
 * - For `maxChars >= 2`, always returns a value in `[1, Math.min(text.length, Math.floor(maxChars))]`
 *   with zero lone surrogates (or `0` when `text` is empty).
 * - For `maxChars === 1`, returns `1` for BMP characters and `2` only when
 *   index `0..1` is a UTF-16 surrogate pair (the minimal valid Unicode scalar
 *   value, preventing UTF-16 corruption into lone surrogates).
 */
export function graphemeSafeSliceLength(
  text: string,
  maxChars: number,
): number {
  if (!text.length) return 0;
  if (maxChars === Number.POSITIVE_INFINITY) return text.length;
  const limit = Number.isFinite(maxChars)
    ? Math.max(1, Math.floor(maxChars))
    : 1;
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
  if (!mightContainFenceSyntax(line)) return undefined;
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
  const ch = marker[0];
  if (ch !== "`" && ch !== "~") return false;
  if (!line.includes(marker)) return false;
  const clean = line.replace(/\r$/u, "");
  const match =
    ch === "`"
      ? COMMONMARK_FENCE_CLOSE_BACKTICK_RE.exec(clean)?.[1]
      : COMMONMARK_FENCE_CLOSE_TILDE_RE.exec(clean)?.[1];
  return Boolean(match && match.length >= marker.length);
}

function bodyHasClosingFenceLine(body: string, marker: string): boolean {
  if (!body.includes(marker)) return false;
  for (const line of body.replace(/\r\n?/gu, "\n").split("\n")) {
    if (isMatchingClosingFenceLine(line, marker)) return true;
  }
  return false;
}

function maxConsecutiveCharRun(text: string, ch: string): number {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) {
      current += 1;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  return maxRun;
}

function findNextFenceBlock(text: string): ParsedFenceBlock | undefined {
  if (!mightContainFenceSyntax(text)) return undefined;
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
  if (!mightContainFenceSyntax(text)) return false;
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

function collectGraphemeBoundaries(slice: string): number[] {
  const boundaries: number[] = [];
  for (const { index, segment } of graphemeSegmenter.segment(slice)) {
    const end = index + segment.length;
    if (end >= 1 && end <= slice.length) boundaries.push(end);
  }
  return boundaries;
}

function isSurrogateSafeBoundary(text: string, pos: number): boolean {
  if (pos < 1 || pos > text.length) return false;
  if (
    pos < text.length &&
    isHighSurrogate(text.charCodeAt(pos - 1)) &&
    isLowSurrogate(text.charCodeAt(pos))
  ) {
    return false;
  }
  return true;
}

function trimChunkSafely(chunk: string): string {
  const trimmed = chunk.trim();
  if (!trimmed) return "";
  if (!hasUnclosedCommonMarkFence(trimmed)) return trimmed;
  // Trimming leading horizontal indentation exposed a CommonMark fence opener
  // (e.g. a 4-space indented code line `"    ```"`). Preserve horizontal
  // indentation on the first non-empty line and trim only blank lines/tail.
  const lineTrimmed = chunk.replace(/^(?:[ \t]*\r?\n)+/u, "").trimEnd();
  if (lineTrimmed && !hasUnclosedCommonMarkFence(lineTrimmed)) {
    return lineTrimmed;
  }
  return chunk;
}

function splitPlainPreservingOrder(
  value: string,
  maxChars: number,
  options: FenceSafeMarkdownOptions = {},
): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = value;

  while (rest.length > limit || hasUnclosedCommonMarkFence(rest)) {
    const maxWindow = Math.min(limit, rest.length);
    const windowLimit = graphemeSafeSliceLength(rest, maxWindow);
    const effectiveCap =
      rest.length <= limit ? Math.max(1, windowLimit - 1) : windowLimit;
    const window = rest.slice(0, effectiveCap);
    const minBreak = Math.floor(limit * 0.45);

    let preferredCut: number;
    if (rest.length <= limit) {
      preferredCut = effectiveCap;
    } else {
      const newline = window.lastIndexOf("\n");
      if (newline >= minBreak && newline + 1 <= effectiveCap) {
        preferredCut = newline + 1;
      } else {
        const space = window.lastIndexOf(" ");
        preferredCut =
          space > minBreak && space + 1 <= effectiveCap
            ? space + 1
            : effectiveCap;
      }
      if (options.avoidSplitRanges) {
        const crossing = options
          .avoidSplitRanges(rest)
          .find(
            (span) =>
              span.start > 0 &&
              span.start < preferredCut &&
              span.end > preferredCut &&
              span.end - span.start <= limit,
          );
        if (crossing) {
          preferredCut = crossing.start;
        }
      }
    }

    const isHeadSafe = (pos: number): boolean =>
      isSurrogateSafeBoundary(rest, pos) &&
      !hasUnclosedCommonMarkFence(rest.slice(0, pos));
    const isTailStartSafe = (pos: number): boolean => {
      if (pos >= rest.length) return true;
      const nextNl = rest.indexOf("\n", pos);
      const nextFirstLine = rest.slice(pos, nextNl < 0 ? rest.length : nextNl);
      return !parseOpeningFenceLine(nextFirstLine);
    };
    const isDoublySafe = (pos: number): boolean =>
      pos >= 1 &&
      pos <= effectiveCap &&
      isHeadSafe(pos) &&
      isTailStartSafe(pos);

    let chosenCut = isDoublySafe(preferredCut) ? preferredCut : -1;

    if (chosenCut < 0) {
      // 1. Try earlier natural word/line boundaries before preferredCut.
      for (let pos = preferredCut - 1; pos >= 1; pos -= 1) {
        const prev = rest[pos - 1];
        if ((prev === "\n" || prev === " ") && isDoublySafe(pos)) {
          chosenCut = pos;
          break;
        }
      }
    }

    if (chosenCut < 0) {
      const boundaries = collectGraphemeBoundaries(rest.slice(0, effectiveCap));
      // 2. Try grapheme boundaries ahead of preferredCut up to effectiveCap.
      for (const pos of boundaries) {
        if (pos > preferredCut && isDoublySafe(pos)) {
          chosenCut = pos;
          break;
        }
      }
      // 3. Try grapheme boundaries behind preferredCut down to 1.
      if (chosenCut < 0) {
        for (let i = boundaries.length - 1; i >= 0; i -= 1) {
          const pos = boundaries[i]!;
          if (pos < preferredCut && isDoublySafe(pos)) {
            chosenCut = pos;
            break;
          }
        }
      }
      // 4. Try any surrogate-safe code-point boundary that is doubly safe.
      if (chosenCut < 0) {
        for (let pos = effectiveCap; pos >= 1; pos -= 1) {
          if (isDoublySafe(pos)) {
            chosenCut = pos;
            break;
          }
        }
      }
      // 5. Fallback when every split leaves tail starting with a fence line
      // (e.g. `"    ```"` at limit 4): pick largest head-safe cut; the loop
      // condition guarantees the remaining tail will be split safely next.
      if (chosenCut < 0) {
        for (let i = boundaries.length - 1; i >= 0; i -= 1) {
          const pos = boundaries[i]!;
          if (isHeadSafe(pos)) {
            chosenCut = pos;
            break;
          }
        }
      }
      if (chosenCut < 0) {
        for (let pos = effectiveCap; pos >= 1; pos -= 1) {
          if (isHeadSafe(pos)) {
            chosenCut = pos;
            break;
          }
        }
      }
    }

    const safeCut = Math.max(1, chosenCut);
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
): string[] | undefined {
  const normalized = body.replace(/\r\n?/gu, "\n");
  if (!normalized) return [];
  const limit = Math.max(1, Math.floor(maxBodyChars));
  const chunks: string[] = [];
  let rest = normalized;

  while (rest.length > 0) {
    if (rest.length <= limit) {
      const cleaned = rest.endsWith("\n") ? rest.slice(0, -1) : rest;
      if (bodyHasClosingFenceLine(cleaned, marker)) return undefined;
      chunks.push(cleaned);
      break;
    }
    if (rest.length === limit + 1 && rest.endsWith("\n")) {
      const cleaned = rest.slice(0, -1);
      if (bodyHasClosingFenceLine(cleaned, marker)) return undefined;
      chunks.push(cleaned);
      break;
    }
    const windowLimit = graphemeSafeSliceLength(rest, limit);
    if (windowLimit > limit) {
      // Do not silently exceed maxBodyChars inside a fenced wrapper (e.g. an
      // astral emoji when only 1 UTF-16 unit remains for the body).
      return undefined;
    }
    const window = rest.slice(0, windowLimit);
    const nl = window.lastIndexOf("\n");
    if (nl > 0) {
      const candidate = rest.slice(0, nl);
      if (bodyHasClosingFenceLine(candidate, marker)) return undefined;
      chunks.push(candidate);
      rest = rest.slice(nl + 1);
      continue;
    }
    if (nl === 0) {
      chunks.push("");
      rest = rest.slice(1);
      continue;
    }

    // Intra-line split: ensure neither the emitted head nor the remaining
    // continuation line matches this block's closing fence.
    const lineEnd = rest.indexOf("\n");
    const currentLine = lineEnd < 0 ? rest : rest.slice(0, lineEnd);
    const isSafeIntraLineCut = (cutPos: number): boolean => {
      if (cutPos < 1 || cutPos > limit) return false;
      if (!isSurrogateSafeBoundary(currentLine, cutPos)) return false;
      const head = currentLine.slice(0, cutPos);
      const tail = currentLine.slice(cutPos);
      return (
        !isMatchingClosingFenceLine(head, marker) &&
        !isMatchingClosingFenceLine(tail, marker)
      );
    };

    let chosenCut = isSafeIntraLineCut(windowLimit) ? windowLimit : -1;
    if (chosenCut < 0) {
      const boundaries = collectGraphemeBoundaries(
        currentLine.slice(0, windowLimit),
      );
      for (let i = boundaries.length - 1; i >= 0; i -= 1) {
        const pos = boundaries[i]!;
        if (isSafeIntraLineCut(pos)) {
          chosenCut = pos;
          break;
        }
      }
      if (chosenCut < 0) {
        for (let pos = windowLimit - 1; pos >= 1; pos -= 1) {
          if (isSafeIntraLineCut(pos)) {
            chosenCut = pos;
            break;
          }
        }
      }
    }
    if (chosenCut < 0) return undefined;
    chunks.push(rest.slice(0, chosenCut));
    rest = rest.slice(chosenCut);
  }
  return chunks;
}

function tryWrapFenceBlock(
  block: ParsedFenceBlock,
  body: string,
  marker: string,
  limit: number,
  options: FenceSafeMarkdownOptions,
): string[] | undefined {
  const closing = marker;
  const canKeepInfo = !(marker[0] === "`" && block.info.includes("`"));
  const fullOpener = `${block.indent}${marker}${block.info}\n`;
  const bareOpener = `${block.indent}${marker}\n`;
  const fullWrapperLen = fullOpener.length + 1 + closing.length;
  const bareWrapperLen = bareOpener.length + 1 + closing.length;

  if (canKeepInfo && fullWrapperLen < limit) {
    const parts = splitCodeBodyChunks(body, limit - fullWrapperLen, marker);
    if (!parts) return undefined;
    if (parts.length === 0) return [`${fullOpener}${closing}`];
    return parts.map((part) => `${fullOpener}${part}\n${closing}`);
  }
  if (bareWrapperLen < limit) {
    const parts = splitCodeBodyChunks(body, limit - bareWrapperLen, marker);
    if (!parts) return undefined;
    const out: string[] = [];
    const infoText = block.info.trim();
    if (infoText) {
      out.push(...splitPlainPreservingOrder(`${infoText}\n`, limit, options));
    }
    if (parts.length === 0) {
      out.push(`${bareOpener}${closing}`);
    } else {
      for (const part of parts) {
        out.push(`${bareOpener}${part}\n${closing}`);
      }
    }
    return out;
  }
  return undefined;
}

/**
 * Splits CommonMark Markdown monotonically into chunks <= `maxChars` UTF-16
 * code units (except when `maxChars === 1` and a chunk is a single astral
 * surrogate pair) while preserving UTF-16 surrogate pairs / grapheme clusters
 * and guaranteeing every emitted chunk has balanced CommonMark fences.
 */
export function splitFenceSafeMarkdown(
  text: string,
  maxChars: number,
  options: FenceSafeMarkdownOptions = {},
): readonly string[] {
  if (Number.isNaN(maxChars) || maxChars < 1) return [];
  const limit =
    maxChars === Number.POSITIVE_INFINITY
      ? Math.max(1, text.length)
      : Math.floor(maxChars);
  const trimChunks = options.trimChunks === true;
  if (text.length <= limit && !hasUnclosedCommonMarkFence(text)) {
    const single = trimChunks ? trimChunkSafely(text) : text;
    return single ? [single] : [];
  }

  const rawChunks: string[] = [];
  let rest = text;
  while (rest) {
    const block = findNextFenceBlock(rest);
    if (!block) {
      rawChunks.push(...splitPlainPreservingOrder(rest, limit, options));
      break;
    }
    if (block.start > 0) {
      const prefix = rest.slice(0, block.start);
      rawChunks.push(...splitPlainPreservingOrder(prefix, limit, options));
      rest = rest.slice(block.start);
      continue;
    }

    const body = rest.slice(block.bodyStart, block.bodyEnd);
    const fullEmpty = `${block.openerWithNewline}${block.marker}`;

    // Preserve empty fenced blocks intact when they fit.
    if (!body && fullEmpty.length <= limit) {
      rawChunks.push(fullEmpty);
      rest = rest.slice(block.end);
      continue;
    }

    const fenceChar = block.marker[0]!;
    const maxRunInBody = maxConsecutiveCharRun(body, fenceChar);
    const escalatedSize = Math.max(block.marker.length + 1, maxRunInBody + 1);
    const altChar = fenceChar === "`" ? "~" : "`";
    const altSize = Math.max(3, maxConsecutiveCharRun(body, altChar) + 1);

    const wrapped =
      tryWrapFenceBlock(block, body, block.marker, limit, options) ??
      tryWrapFenceBlock(
        block,
        body,
        fenceChar.repeat(escalatedSize),
        limit,
        options,
      ) ??
      tryWrapFenceBlock(block, body, altChar.repeat(altSize), limit, options);

    if (wrapped) {
      rawChunks.push(...wrapped);
    } else {
      // Limit is smaller than any safe fence wrapper: emit payload as safe
      // plain text so no unclosed fence or dropped content can occur.
      const infoText = block.info.trim();
      const plainPayload = infoText ? `${infoText}\n${body}` : body;
      const fallback = plainPayload || rest.slice(0, block.end);
      rawChunks.push(...splitPlainPreservingOrder(fallback, limit, options));
    }

    rest = rest.slice(block.end);
  }

  if (!trimChunks) return rawChunks;
  return rawChunks.map((chunk) => trimChunkSafely(chunk)).filter(Boolean);
}
