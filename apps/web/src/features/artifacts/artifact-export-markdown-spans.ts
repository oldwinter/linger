import { isBlockedUriValue } from "./artifact-export-css-sanitize";
import {
  AUTOLINK_AT_RE,
  BLANK_LINE_AT_RE,
  type CodeSpan,
  type SpanCursor,
  TAG_NAME_AT_RE,
  codeSpanEndAt,
  isAsciiWhitespace,
  isBlankAt,
  scanTagEnd,
  stripUnclosedForbiddenTags,
  testAt,
} from "./artifact-export-xml-spans";

export {
  type CodeSpan,
  type SpanCursor,
  TAG_NAME_AT_RE,
  codeSpanEndAt,
  isAsciiWhitespace,
  scanTagEnd,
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

interface TickRun {
  readonly start: number;
  readonly end: number;
  readonly len: number;
  readonly canOpen: boolean;
}

function flushParagraphCodeSpans(
  runs: readonly TickRun[],
  runsByLen: ReadonlyMap<number, readonly number[]>,
  paraStart: number,
  out: CodeSpan[],
): void {
  const cursorByLen = new Map<number, number>();
  let minStart = paraStart;
  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r]!;
    if (!run.canOpen || run.start < minStart) continue;
    const list = runsByLen.get(run.len);
    if (!list) continue;
    let c = cursorByLen.get(run.len) ?? 0;
    while (c < list.length && list[c]! <= r) c += 1;
    if (c < list.length) {
      const closeRun = runs[list[c]!]!;
      out.push([run.start, closeRun.end]);
      minStart = closeRun.end;
      cursorByLen.set(run.len, c + 1);
    } else cursorByLen.set(run.len, list.length);
  }
}

export function findInlineCodeSpans(input: string): readonly CodeSpan[] {
  if (!input.includes("`")) return [];
  const spans: CodeSpan[] = [];
  const runs: TickRun[] = [];
  const runsByLen = new Map<number, number[]>();
  let paraStart = 0;
  let protectedUntil = 0;
  let nextCommentClose = -2;
  let nextGt = -2;
  let precedingBackslashes = 0;

  const pushRun = (
    start: number,
    end: number,
    canOpen: boolean,
    canClose: boolean,
  ) => {
    const len = end - start;
    const idx = runs.length;
    runs.push({ canOpen, end, len, start });
    if (!canClose) return;
    const list = runsByLen.get(len);
    if (list) list.push(idx);
    else runsByLen.set(len, [idx]);
  };

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!;
    if (isBlankAt(input, i)) {
      if (runs.length > 0) {
        flushParagraphCodeSpans(runs, runsByLen, paraStart, spans);
        runs.length = 0;
        runsByLen.clear();
      }
      BLANK_LINE_AT_RE.lastIndex = i;
      const m = BLANK_LINE_AT_RE.exec(input);
      i += m ? m[0].length : 1;
      paraStart = i;
      precedingBackslashes = 0;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < input.length && input[j] === "`") j += 1;
      const len = j - i;
      const escapedFirst = precedingBackslashes % 2 === 1;
      precedingBackslashes = 0;
      if (escapedFirst) {
        pushRun(i, j, false, true);
        if (len > 1) pushRun(i + 1, j, i + 1 >= protectedUntil, false);
      } else {
        pushRun(i, j, i >= protectedUntil, true);
      }
      i = j;
      continue;
    }
    if (ch === "\\") {
      precedingBackslashes += 1;
      i += 1;
      continue;
    }
    precedingBackslashes = 0;
    if (i >= protectedUntil && ch === "<") {
      if (input.startsWith("<!--", i)) {
        if (
          nextCommentClose === -2 ||
          (nextCommentClose !== -1 && nextCommentClose < i + 4)
        ) {
          nextCommentClose = input.indexOf("-->", i + 4);
        }
        if (nextCommentClose !== -1) protectedUntil = nextCommentClose + 3;
      } else {
        if (nextGt === -2 || (nextGt !== -1 && nextGt < i)) {
          nextGt = input.indexOf(">", i);
        }
        if (nextGt !== -1) {
          TAG_NAME_AT_RE.lastIndex = i + 1;
          const m = TAG_NAME_AT_RE.exec(input);
          const scan = m
            ? scanTagEnd(input, i + 1 + m[1]!.length, "tag", true)
            : null;
          if (scan?.closed) protectedUntil = scan.end + 1;
        }
      }
    }
    i += 1;
  }

  if (runs.length > 0) {
    flushParagraphCodeSpans(runs, runsByLen, paraStart, spans);
  }
  return spans;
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

function consumeBlockquotePrefix(
  input: string,
  pos: number,
  maxDepth: number,
): { readonly next: number; readonly depth: number } {
  let i = pos;
  let depth = 0;
  while (depth < maxDepth && i < input.length) {
    let j = skipHorizontalWs(input, i);
    if (j >= input.length || input[j] !== ">") break;
    j += 1;
    if (j < input.length && (input[j] === " " || input[j] === "\t")) j += 1;
    i = j;
    depth += 1;
  }
  return { depth, next: i };
}

function normalizeRefLabel(rawLabel: string, quoteDepth: number): string {
  const unwrapped =
    quoteDepth > 0 && rawLabel.includes("\n")
      ? rawLabel.replace(/\n[ \t]*(?:>[ \t]?)+/gu, "\n")
      : rawLabel;
  return unwrapped
    .trim()
    .replace(/[ \t\r\n]+/gu, " ")
    .toLowerCase();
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
 * Parses a CommonMark link label `[...]` (strictly at most 999 chars inside
 * brackets, no unescaped `[`, no blank line). When `allowEmpty` is true, also
 * accepts collapsed empty `[]`.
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
  const maxCloseIdx = Math.min(
    input.length - 1,
    labelStart + MAX_REFDEF_LABEL_LEN,
  );
  let hasNonWs = false;
  let k = labelStart;
  while (k <= maxCloseIdx) {
    const ch = input[k]!;
    if (ch === "]") {
      return hasNonWs ? { end: k + 1, raw: input.slice(labelStart, k) } : null;
    }
    if (k === labelStart + MAX_REFDEF_LABEL_LEN) return null;
    if ((ch === "\n" || ch === "\r") && isBlankAt(input, k)) return null;
    if (
      ch === "\\" &&
      k + 1 < input.length &&
      isAsciiPunctuation(input[k + 1]!)
    ) {
      if (k + 2 > labelStart + MAX_REFDEF_LABEL_LEN) return null;
      hasNonWs = true;
      k += 2;
      continue;
    }
    if (ch === "[") return null;
    if (!isAsciiWhitespace(ch)) {
      if (!(quoteDepth > 0 && ch === ">" && k > 0 && input[k - 1] === "\n")) {
        hasNonWs = true;
      }
    }
    k += 1;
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

/**
 * Parses a complete CommonMark §4.7 link reference definition starting at a
 * line boundary. Strictly enforces the 999-character label limit and requires
 * no trailing non-whitespace prose on the same line, returning `null` for
 * incomplete definitions so prose stays intact.
 */
function parseRefDefAt(
  input: string,
  bq: { readonly next: number; readonly depth: number },
): ParsedRefDef | null {
  const openIdx = skipHorizontalWs(input, bq.next);
  const label = parseBracketLabelAt(input, openIdx, bq.depth, false);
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
      closeBracketIdx - frame.labelStart <= MAX_REFDEF_LABEL_LEN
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
    closeBracketIdx - frame.labelStart <= MAX_REFDEF_LABEL_LEN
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

  const flushRun = (end: number) => {
    if (end > runStart) out.push(input.slice(runStart, end));
    runStart = end;
  };

  for (let i = 0; i < input.length; ) {
    if (atLineStart) {
      atLineStart = false;
      const refDef = byLineStart.get(i);
      if (refDef) {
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
      lineQuoteDepth = consumeBlockquotePrefix(input, i, 16).depth;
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
