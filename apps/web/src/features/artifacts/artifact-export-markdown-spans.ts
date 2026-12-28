import { isBlockedUriValue } from "./artifact-export-css-sanitize";
import { stripUnclosedForbiddenTags } from "./artifact-export-html-markup";
import {
  AUTOLINK_AT_RE,
  type CodeSpan,
  type SpanCursor,
  codeSpanEndAt,
  findInlineCodeSpans,
  isAsciiWhitespace,
  isBlankAt,
  testAt,
} from "./artifact-export-xml-spans";

export {
  type CodeSpan,
  type SpanCursor,
  codeSpanEndAt,
  findInlineCodeSpans,
  stripUnclosedForbiddenTags,
};

const BLANK_LINE_SEARCH_RE = /\r?\n[ \t]*\r?\n/gu;
const COMMONMARK_ESCAPE_RE = /\\([!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-])/gu;
const MAX_BARE_DEST_PAREN_DEPTH = 32;
const MAX_REFDEF_LABEL_LEN = 999;

function isAsciiPunctuation(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

/** Unescapes CommonMark ASCII punctuation backslash escapes (e.g. `javascript\:void(0)`). */
export function unescapeCommonMarkPunctuation(input: string): string {
  if (!input.includes("\\")) return input;
  return input.replace(COMMONMARK_ESCAPE_RE, "$1");
}

function isBlockedMarkdownDestination(
  rawDest: string,
  isImage: boolean,
): boolean {
  const unescaped = unescapeCommonMarkPunctuation(rawDest);
  return (
    isBlockedUriValue(unescaped, { stripExternalUrls: isImage }) ||
    (unescaped !== rawDest &&
      isBlockedUriValue(rawDest, { stripExternalUrls: isImage }))
  );
}

function skipHorizontalWs(input: string, start: number): number {
  let i = start;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  return i;
}

function lineEndAt(input: string, start: number): number {
  const nl = input.indexOf("\n", start);
  return nl === -1 ? input.length : nl;
}

/**
 * Consumes up to `maxDepth` CommonMark blockquote markers (`>`), enforcing
 * the CommonMark <= 3 column leading indentation rule (4+ spaces or a tab
 * starts an indented code block, not a blockquote or reference definition).
 */
function consumeBlockquotePrefix(
  input: string,
  pos: number,
  maxDepth: number,
): { readonly next: number; readonly depth: number; readonly col: number } {
  let i = pos;
  let depth = 0;
  let col = 0;
  while (depth < maxDepth && i < input.length) {
    let j = i;
    let indent = 0;
    let c = col;
    while (j < input.length && (input[j] === " " || input[j] === "\t")) {
      const step = input[j] === "\t" ? 4 - (c % 4) : 1;
      indent += step;
      c += step;
      if (indent > 3) break;
      j += 1;
    }
    if (indent > 3 || j >= input.length || input[j] !== ">") break;
    j += 1;
    c += 1;
    if (j < input.length && input[j] === " ") {
      j += 1;
      c += 1;
    } else if (j < input.length && input[j] === "\t") {
      // CommonMark §2.2: tab after `>` expands to next 4-col stop; `>` consumes
      // 1 optional space from that expansion, leaving the remaining spaces as
      // normal indentation (never >= 4 columns on its own).
      j += 1;
      c += 4 - (c % 4);
    }
    i = j;
    col = c;
    depth += 1;
  }
  return { col, depth, next: i };
}

/**
 * CommonMark §4.7 reference label normalization: unwraps blockquote markers,
 * trims and collapses Unicode whitespace consistently, and performs full
 * Unicode case folding (`ß`/`ẞ`/`SS` -> `ss`, `ς`/`σ`/`Σ` -> `σ`, `ﬁ`/`FI` -> `fi`).
 */
function normalizeRefLabel(rawLabel: string, quoteDepth: number): string {
  const unwrapped =
    quoteDepth > 0 && rawLabel.includes("\n")
      ? rawLabel.replace(/\n[ \t]*(?:>[ \t]?)+/gu, "\n")
      : rawLabel;
  return unwrapped
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

function isWithinCodePointLimit(
  input: string,
  start: number,
  end: number,
  maxCodePoints: number,
): boolean {
  const utf16Len = end - start;
  if (utf16Len <= maxCodePoints) return true;
  if (utf16Len > maxCodePoints * 2) return false;
  let count = 0;
  for (let i = start; i < end; ) {
    count += 1;
    if (count > maxCodePoints) return false;
    const cp = input.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
  }
  return true;
}

function skipInlineLinkWs(
  input: string,
  start: number,
  quoteDepth: number,
): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\n" || ch === "\r") {
      if (isBlankAt(input, i)) return -1;
      i += 1;
      if (quoteDepth > 0)
        i = consumeBlockquotePrefix(input, i, quoteDepth).next;
      continue;
    }
    if (isAsciiWhitespace(ch)) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function parseLinkTitle(input: string, start: number): number {
  const open = input[start];
  if (open !== '"' && open !== "'" && open !== "(") return -1;
  const close = open === "(" ? ")" : open;
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if ((ch === "\n" || ch === "\r") && isBlankAt(input, i)) return -1;
    if (
      ch === "\\" &&
      i + 1 < input.length &&
      isAsciiPunctuation(input[i + 1]!)
    ) {
      i += 2;
      continue;
    }
    if (ch === close) return i + 1;
    if (open === "(" && ch === "(") return -1;
    i += 1;
  }
  return -1;
}

function parseAngleBracketDest(
  input: string,
  start: number,
): { readonly dest: string; readonly end: number } | null {
  if (input[start] !== "<") return null;
  let k = start + 1;
  while (k < input.length) {
    const ch = input[k]!;
    if (ch === "\n" || ch === "\r" || ch === "<") return null;
    if (
      ch === "\\" &&
      k + 1 < input.length &&
      isAsciiPunctuation(input[k + 1]!)
    ) {
      k += 2;
      continue;
    }
    if (ch === ">") return { dest: input.slice(start + 1, k), end: k + 1 };
    k += 1;
  }
  return null;
}

function parseBareDest(
  input: string,
  start: number,
  stopOnUnmatchedCloseParen: boolean,
): { readonly dest: string; readonly end: number } | null {
  let k = start;
  let parenDepth = 0;
  while (k < input.length) {
    const ch = input[k]!;
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) break;
    if (
      ch === "\\" &&
      k + 1 < input.length &&
      isAsciiPunctuation(input[k + 1]!)
    ) {
      k += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      if (parenDepth > MAX_BARE_DEST_PAREN_DEPTH) return null;
      k += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        if (stopOnUnmatchedCloseParen) break;
        return null;
      }
      parenDepth -= 1;
      k += 1;
      continue;
    }
    k += 1;
  }
  if (parenDepth !== 0 || k === start) return null;
  return { dest: input.slice(start, k), end: k };
}

/**
 * Parses a CommonMark §4.7 link label `[...]` (strictly at most 999 Unicode
 * code points inside brackets, no unescaped `[`, no blank line). When
 * `allowEmpty` is true, also accepts collapsed empty `[]`.
 */
function parseBracketLabelAt(
  input: string,
  openIdx: number,
  quoteDepth: number,
  allowEmpty: boolean,
): { readonly raw: string; readonly end: number } | null {
  if (input[openIdx] !== "[") return null;
  const labelStart = openIdx + 1;
  if (allowEmpty && input[labelStart] === "]") {
    return { end: labelStart + 1, raw: "" };
  }
  let hasNonWs = false;
  let codePoints = 0;
  let k = labelStart;
  while (k < input.length) {
    const ch = input[k]!;
    if (ch === "]") {
      return hasNonWs ? { end: k + 1, raw: input.slice(labelStart, k) } : null;
    }
    if (codePoints >= MAX_REFDEF_LABEL_LEN) return null;
    if ((ch === "\n" || ch === "\r") && isBlankAt(input, k)) return null;
    if (
      ch === "\\" &&
      k + 1 < input.length &&
      isAsciiPunctuation(input[k + 1]!)
    ) {
      if (codePoints + 2 > MAX_REFDEF_LABEL_LEN) return null;
      hasNonWs = true;
      codePoints += 2;
      k += 2;
      continue;
    }
    if (ch === "[") return null;
    const cp = input.codePointAt(k)!;
    const step = cp > 0xffff ? 2 : 1;
    if (step === 2 || (!isAsciiWhitespace(ch) && !/\s/u.test(ch))) {
      if (!(quoteDepth > 0 && ch === ">" && k > 0 && input[k - 1] === "\n")) {
        hasNonWs = true;
      }
    }
    codePoints += 1;
    k += step;
  }
  return null;
}

function parseInlineLinkTail(
  input: string,
  openParenIdx: number,
  closeParenCursor: { value: number },
  quoteDepth: number,
): { readonly dest: string; readonly end: number } | null {
  if (input[openParenIdx] !== "(") return null;
  if (
    closeParenCursor.value === -2 ||
    (closeParenCursor.value !== -1 && closeParenCursor.value <= openParenIdx)
  ) {
    closeParenCursor.value = input.indexOf(")", openParenIdx + 1);
  }
  if (closeParenCursor.value === -1) return null;

  let i = skipInlineLinkWs(input, openParenIdx + 1, quoteDepth);
  if (i === -1 || i >= input.length) return null;
  if (input[i] === ")") return { dest: "", end: i + 1 };

  const parsedDest =
    input[i] === "<"
      ? parseAngleBracketDest(input, i)
      : parseBareDest(input, i, true);
  if (!parsedDest) return null;
  const { dest } = parsedDest;
  const afterDest = parsedDest.end;

  i = skipInlineLinkWs(input, afterDest, quoteDepth);
  if (i === -1 || i >= input.length) return null;
  if (input[i] === ")") return { dest, end: i + 1 };
  if (i === afterDest) return null;

  const titleEnd = parseLinkTitle(input, i);
  if (titleEnd === -1) return null;
  i = skipInlineLinkWs(input, titleEnd, quoteDepth);
  if (i === -1 || i >= input.length || input[i] !== ")") return null;
  return { dest, end: i + 1 };
}

interface ParsedRefDef {
  readonly end: number;
  readonly normalizedLabel: string;
  readonly blockedForLink: boolean;
  readonly blockedForImage: boolean;
}

function measureLineIndent(
  input: string,
  start: number,
  lineEnd: number,
  startCol: number,
): { readonly cols: number; readonly next: number; readonly blank: boolean } {
  let i = start;
  let cols = 0;
  let c = startCol;
  while (i < lineEnd && (input[i] === " " || input[i] === "\t")) {
    const step = input[i] === "\t" ? 4 - (c % 4) : 1;
    cols += step;
    c += step;
    i += 1;
  }
  return { blank: i >= lineEnd || input[i] === "\r", cols, next: i };
}

function parseRefDefAt(
  input: string,
  bq: { readonly next: number; readonly depth: number; readonly col: number },
): ParsedRefDef | null {
  const ind = measureLineIndent(
    input,
    bq.next,
    lineEndAt(input, bq.next),
    bq.col,
  );
  if (ind.blank || ind.cols > 3) return null;
  const label = parseBracketLabelAt(input, ind.next, bq.depth, false);
  if (!label || input[label.end] !== ":") return null;

  let i = skipHorizontalWs(input, label.end + 1);
  if (i < input.length && input[i] === "\n") {
    i += 1;
    if (bq.depth > 0) i = consumeBlockquotePrefix(input, i, bq.depth).next;
    i = skipHorizontalWs(input, i);
  }
  if (i >= input.length || input[i] === "\n") return null;

  const parsedDest =
    input[i] === "<"
      ? parseAngleBracketDest(input, i)
      : parseBareDest(input, i, false);
  if (!parsedDest) return null;

  const afterDestWs = skipHorizontalWs(input, parsedDest.end);
  const destLineEnd = lineEndAt(input, parsedDest.end);
  let end: number;
  if (afterDestWs < destLineEnd) {
    if (afterDestWs === parsedDest.end) return null;
    const titleEnd = parseLinkTitle(input, afterDestWs);
    if (titleEnd === -1) return null;
    const titleLineEnd = lineEndAt(input, titleEnd);
    if (skipHorizontalWs(input, titleEnd) !== titleLineEnd) return null;
    end = titleLineEnd;
  } else {
    end = destLineEnd;
    if (destLineEnd < input.length) {
      let nextStart = destLineEnd + 1;
      if (bq.depth > 0) {
        nextStart = consumeBlockquotePrefix(input, nextStart, bq.depth).next;
      }
      nextStart = skipHorizontalWs(input, nextStart);
      const titleEnd = parseLinkTitle(input, nextStart);
      if (titleEnd !== -1) {
        const titleLineEnd = lineEndAt(input, titleEnd);
        if (skipHorizontalWs(input, titleEnd) === titleLineEnd) {
          end = titleLineEnd;
        }
      }
    }
  }

  const blockedForLink = isBlockedMarkdownDestination(parsedDest.dest, false);
  const blockedForImage =
    blockedForLink || isBlockedMarkdownDestination(parsedDest.dest, true);
  return {
    blockedForImage,
    blockedForLink,
    end,
    normalizedLabel: normalizeRefLabel(label.raw, bq.depth),
  };
}

function collectRefDefs(
  input: string,
  codeSpans: readonly CodeSpan[],
  firstByLabel: Map<string, ParsedRefDef>,
): ReadonlyMap<number, ParsedRefDef> {
  const byLineStart = new Map<number, ParsedRefDef>();
  if (!input.includes("]:")) return byLineStart;

  const spanCursor: SpanCursor = { index: 0 };
  let nextCommentClose = -2;
  let i = 0;

  while (i < input.length) {
    const lineStart = i;
    const lineEnd = lineEndAt(input, lineStart);
    const inCodeSpan = codeSpanEndAt(codeSpans, spanCursor, lineStart, true);
    if (inCodeSpan !== -1) {
      i = lineEndAt(input, inCodeSpan) + 1;
      continue;
    }

    const bq = consumeBlockquotePrefix(input, lineStart, 16);
    const parsed = parseRefDefAt(input, bq);
    if (parsed) {
      byLineStart.set(lineStart, parsed);
      if (!firstByLabel.has(parsed.normalizedLabel)) {
        firstByLabel.set(parsed.normalizedLabel, parsed);
      }
      i = parsed.end < input.length ? parsed.end + 1 : input.length;
      continue;
    }

    let pos = lineStart;
    while (pos < lineEnd) {
      const ch = input[pos]!;
      if (ch === "`") {
        const spanEnd = codeSpanEndAt(codeSpans, spanCursor, pos, true);
        if (spanEnd !== -1) {
          pos = spanEnd;
          continue;
        }
      } else if (ch === "<" && input.startsWith("<!--", pos)) {
        if (
          nextCommentClose === -2 ||
          (nextCommentClose !== -1 && nextCommentClose < pos + 4)
        ) {
          nextCommentClose = input.indexOf("-->", pos + 4);
        }
        if (nextCommentClose !== -1) {
          pos = nextCommentClose + 3;
          continue;
        }
      }
      pos += 1;
    }
    i = pos > lineEnd ? lineEndAt(input, pos) + 1 : lineEnd + 1;
  }

  return byLineStart;
}

interface BracketFrame {
  readonly prefixIdx: number;
  readonly isImage: boolean;
  readonly quoteDepth: number;
  readonly labelStart: number;
  hasUnescapedBracket: boolean;
}

interface ExternalRefDefSlot {
  readonly slotIdx: number;
  readonly normalizedLabel: string;
}

interface RewrittenMarkdownSegment {
  readonly original: string;
  readonly out: string[];
  edited: boolean;
  readonly externalRefDefSlots: readonly ExternalRefDefSlot[];
}

function resolveRefMatch(
  input: string,
  closeBracketIdx: number,
  frame: BracketFrame,
  firstByLabel: ReadonlyMap<string, ParsedRefDef>,
): {
  readonly label: string;
  readonly def: ParsedRefDef;
  readonly end: number;
} | null {
  const refLabel =
    input[closeBracketIdx + 1] === "["
      ? parseBracketLabelAt(input, closeBracketIdx + 1, frame.quoteDepth, true)
      : null;
  if (refLabel !== null) {
    let effective: string | null = null;
    if (refLabel.raw.length > 0) {
      effective = normalizeRefLabel(refLabel.raw, frame.quoteDepth);
    } else if (
      !frame.hasUnescapedBracket &&
      isWithinCodePointLimit(
        input,
        frame.labelStart,
        closeBracketIdx,
        MAX_REFDEF_LABEL_LEN,
      )
    ) {
      effective = normalizeRefLabel(
        input.slice(frame.labelStart, closeBracketIdx),
        frame.quoteDepth,
      );
    }
    const def = effective ? firstByLabel.get(effective) : undefined;
    return def && effective
      ? { def, end: refLabel.end, label: effective }
      : null;
  }

  if (
    !frame.hasUnescapedBracket &&
    isWithinCodePointLimit(
      input,
      frame.labelStart,
      closeBracketIdx,
      MAX_REFDEF_LABEL_LEN,
    )
  ) {
    const shortcutLabel = normalizeRefLabel(
      input.slice(frame.labelStart, closeBracketIdx),
      frame.quoteDepth,
    );
    const def = shortcutLabel ? firstByLabel.get(shortcutLabel) : undefined;
    if (def) return { def, end: closeBracketIdx + 1, label: shortcutLabel };
  }
  return null;
}

function rewriteMarkdownLinksSegment(
  input: string,
  codeSpans: readonly CodeSpan[],
  firstByLabel: ReadonlyMap<string, ParsedRefDef>,
  byLineStart: ReadonlyMap<number, ParsedRefDef>,
  linkReferencedLabels: Set<string>,
  imageStrippedLabels: Set<string>,
): RewrittenMarkdownSegment {
  if (!input.includes("[") && !input.includes("<")) {
    return {
      edited: false,
      externalRefDefSlots: [],
      original: input,
      out: [],
    };
  }

  const out: string[] = [];
  const stack: BracketFrame[] = [];
  const externalRefDefSlots: ExternalRefDefSlot[] = [];
  const spanCursor: SpanCursor = { index: 0 };
  const closeParenCursor = { value: -2 };
  let nextCommentClose = -2;
  let nextBlankLine = -2;
  let runStart = 0;
  let edited = false;
  let atLineStart = true;
  let lineQuoteDepth = 0;
  let prevLineBlank = true;
  let inIndentedCode = false;

  const flushRun = (end: number) => {
    if (end > runStart) out.push(input.slice(runStart, end));
    runStart = end;
  };

  for (let i = 0; i < input.length; ) {
    if (atLineStart) {
      atLineStart = false;
      const lineEnd = lineEndAt(input, i);
      const bq = consumeBlockquotePrefix(input, i, 16);
      const ind = measureLineIndent(input, bq.next, lineEnd, bq.col);
      if (ind.blank) {
        prevLineBlank = true;
      } else if (ind.cols >= 4 && (prevLineBlank || inIndentedCode)) {
        inIndentedCode = true;
        prevLineBlank = false;
        if (stack.length > 0) stack.length = 0;
        i = lineEnd < input.length ? lineEnd + 1 : input.length;
        atLineStart = true;
        continue;
      } else {
        inIndentedCode = false;
        prevLineBlank = false;
      }
      const refDef = byLineStart.get(i);
      if (refDef) {
        prevLineBlank = true;
        if (refDef.blockedForLink) {
          flushRun(i);
          edited = true;
          i = refDef.end;
          runStart = i;
          continue;
        }
        if (refDef.blockedForImage) {
          flushRun(i);
          const slotIdx = out.length;
          out.push(input.slice(i, refDef.end));
          externalRefDefSlots.push({
            normalizedLabel: refDef.normalizedLabel,
            slotIdx,
          });
          i = refDef.end;
          runStart = i;
          continue;
        }
      }
      lineQuoteDepth = bq.depth;
    }

    const ch = input[i]!;
    if (ch === "\n") {
      if (stack.length > 0 && isBlankAt(input, i)) stack.length = 0;
      i += 1;
      atLineStart = true;
      continue;
    }

    if (ch === "\\") {
      i += i + 1 < input.length && isAsciiPunctuation(input[i + 1]!) ? 2 : 1;
      continue;
    }

    if (ch === "`") {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, i, true);
      i = spanEnd !== -1 ? spanEnd : i + 1;
      continue;
    }

    if (ch === "<") {
      if (input.startsWith("<!--", i)) {
        if (
          nextCommentClose === -2 ||
          (nextCommentClose !== -1 && nextCommentClose < i + 4)
        ) {
          nextCommentClose = input.indexOf("-->", i + 4);
        }
        if (nextCommentClose !== -1) {
          if (stack.length === 0) {
            i = nextCommentClose + 3;
            continue;
          }
          if (
            nextBlankLine === -2 ||
            (nextBlankLine !== -1 && nextBlankLine < i)
          ) {
            BLANK_LINE_SEARCH_RE.lastIndex = i;
            const blankMatch = BLANK_LINE_SEARCH_RE.exec(input);
            nextBlankLine = blankMatch ? blankMatch.index : -1;
          }
          if (nextBlankLine === -1 || nextBlankLine >= nextCommentClose) {
            i = nextCommentClose + 3;
            continue;
          }
        }
      }
      let k = i + 1;
      while (
        k < input.length &&
        input[k] !== "<" &&
        input[k] !== ">" &&
        !isAsciiWhitespace(input[k]!)
      ) {
        k += 1;
      }
      if (k > i + 1 && k < input.length && input[k] === ">") {
        const inner = input.slice(i + 1, k);
        if (isBlockedUriValue(inner, { stripExternalUrls: false })) {
          flushRun(i);
          edited = true;
          i = k + 1;
          runStart = i;
          continue;
        }
        if (testAt(AUTOLINK_AT_RE, input, i)) {
          i = k + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === "[" || (ch === "!" && input[i + 1] === "[")) {
      const isImage = ch === "!";
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasUnescapedBracket = true;
      }
      flushRun(i);
      const prefixIdx = out.length;
      out.push(isImage ? "![" : "[");
      const labelStart = i + (isImage ? 2 : 1);
      stack.push({
        hasUnescapedBracket: false,
        isImage,
        labelStart,
        prefixIdx,
        quoteDepth: lineQuoteDepth,
      });
      i = labelStart;
      runStart = i;
      continue;
    }

    if (ch === "]" && stack.length > 0) {
      const frame = stack.pop()!;
      if (input[i + 1] === "(") {
        const tail = parseInlineLinkTail(
          input,
          i + 1,
          closeParenCursor,
          frame.quoteDepth,
        );
        if (tail !== null) {
          if (isBlockedMarkdownDestination(tail.dest, frame.isImage)) {
            flushRun(i);
            out[frame.prefixIdx] = "";
            edited = true;
            i = tail.end;
            runStart = i;
            continue;
          }
          i = tail.end;
          continue;
        }
      }

      if (firstByLabel.size > 0) {
        const refMatch = resolveRefMatch(input, i, frame, firstByLabel);
        if (refMatch) {
          const blocked = frame.isImage
            ? refMatch.def.blockedForImage
            : refMatch.def.blockedForLink;
          if (frame.isImage && blocked) {
            imageStrippedLabels.add(refMatch.label);
          } else if (!frame.isImage) {
            linkReferencedLabels.add(refMatch.label);
          }
          if (blocked) {
            flushRun(i);
            out[frame.prefixIdx] = "";
            edited = true;
            i = refMatch.end;
            runStart = i;
            continue;
          }
          i = refMatch.end;
          continue;
        }
      }

      i += 1;
      continue;
    }

    i += 1;
  }

  flushRun(input.length);
  return { edited, externalRefDefSlots, original: input, out };
}

function finalizeRewrittenSegment(
  rewritten: RewrittenMarkdownSegment,
  linkReferencedLabels: ReadonlySet<string>,
  imageStrippedLabels: ReadonlySet<string>,
): string {
  for (const slot of rewritten.externalRefDefSlots) {
    if (
      imageStrippedLabels.has(slot.normalizedLabel) &&
      !linkReferencedLabels.has(slot.normalizedLabel)
    ) {
      rewritten.out[slot.slotIdx] = "";
      rewritten.edited = true;
    }
  }
  return rewritten.edited ? rewritten.out.join("") : rewritten.original;
}

export interface MarkdownProseSegmentInput {
  readonly text: string;
  readonly isFence: boolean;
  readonly codeSpans: readonly CodeSpan[];
}

/**
 * Strips dangerous Markdown links, external/dangerous inline and reference
 * images, dangerous autolinks, and dangerous/image-only external reference
 * definitions across all prose segments of a Markdown document so reference
 * definitions separated by fenced code blocks resolve accurately.
 */
export function stripDangerousMarkdownLinksAcrossSegments(
  segments: readonly MarkdownProseSegmentInput[],
): string[] {
  const firstByLabel = new Map<string, ParsedRefDef>();
  const lineMaps: (ReadonlyMap<number, ParsedRefDef> | null)[] = segments.map(
    (seg) =>
      seg.isFence
        ? null
        : collectRefDefs(seg.text, seg.codeSpans, firstByLabel),
  );
  const linkReferencedLabels = new Set<string>();
  const imageStrippedLabels = new Set<string>();
  const rewritten = segments.map((seg, idx) =>
    seg.isFence
      ? null
      : rewriteMarkdownLinksSegment(
          seg.text,
          seg.codeSpans,
          firstByLabel,
          lineMaps[idx]!,
          linkReferencedLabels,
          imageStrippedLabels,
        ),
  );
  return segments.map((seg, idx) =>
    seg.isFence
      ? seg.text
      : finalizeRewrittenSegment(
          rewritten[idx]!,
          linkReferencedLabels,
          imageStrippedLabels,
        ),
  );
}

/**
 * Strips dangerous Markdown inline links, external/dangerous inline and
 * reference-style images, dangerous autolinks, and dangerous single/multi-line
 * link reference definitions in linear O(N) time while preserving nested,
 * escaped, multiline legitimate Markdown, inline code spans, and comments.
 */
export function stripDangerousMarkdownLinks(
  input: string,
  codeSpans: readonly CodeSpan[] = [],
): string {
  return stripDangerousMarkdownLinksAcrossSegments([
    { codeSpans, isFence: false, text: input },
  ])[0]!;
}
