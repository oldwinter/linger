import { isBlockedUriValue } from "./artifact-export-css-sanitize";

export type CodeSpan = readonly [number, number];

export interface SpanCursor {
  index: number;
}

export const TAG_NAME_AT_RE =
  /([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)(?=$|[\s/>])/iuy;

const AUTOLINK_AT_RE =
  /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iuy;
const NESTED_TAG_AT_RE =
  /<[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?(?:[\s/>]|$)/iuy;
const BLANK_LINE_AT_RE = /\r?\n[ \t]*\r?\n/uy;
const BLANK_LINE_SEARCH_RE = /\r?\n[ \t]*\r?\n/gu;
const COMMONMARK_ESCAPE_RE = /\\([!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-])/gu;
const FORBIDDEN_UNCLOSED_NAME_AT_RE =
  /\/?(?:[a-z][a-z0-9_-]*:)?([a-z][a-z0-9_-]*)(?=$|[\r\n \t/])/iuy;
const STARTS_WITH_ATTR_AT_RE = /[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const ATTR_PREFIX_AT_RE =
  /[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const MAX_BARE_DEST_PAREN_DEPTH = 32;
const MAX_REFDEF_LABEL_LEN = 999;

export const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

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

const testAt = (re: RegExp, input: string, index: number): boolean => {
  re.lastIndex = index;
  return re.test(input);
};

const isBlankAt = (input: string, i: number): boolean =>
  (input[i] === "\n" || input[i] === "\r") &&
  testAt(BLANK_LINE_AT_RE, input, i);

export function scanTagEnd(
  input: string,
  start: number,
  mode: "decl" | "raw-tag" | "tag",
  markdownMode = false,
  limit = input.length,
): { readonly end: number; readonly closed: boolean } {
  let quote: '"' | "'" | null = null;
  let expectQuote = mode === "decl";
  for (let i = start; i < limit; i += 1) {
    const ch = input[i]!;
    if (markdownMode && mode !== "decl" && isBlankAt(input, i))
      return { end: i, closed: false };
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (mode === "decl" || expectQuote)) {
      quote = ch;
      expectQuote = false;
      continue;
    }
    if (ch === ">") return { end: i, closed: true };
    if (mode === "decl") continue;
    if (ch === "=") expectQuote = true;
    else if (!isAsciiWhitespace(ch)) expectQuote = false;
    if (
      ch === "<" &&
      (testAt(AUTOLINK_AT_RE, input, i) ||
        (mode === "tag" && testAt(NESTED_TAG_AT_RE, input, i)))
    ) {
      return { end: i, closed: false };
    }
  }
  return { end: limit, closed: false };
}

export function codeSpanEndAt(
  spans: readonly CodeSpan[],
  cursor: SpanCursor,
  pos: number,
): number {
  while (cursor.index < spans.length && spans[cursor.index]![1] <= pos) {
    cursor.index += 1;
  }
  if (cursor.index < spans.length) {
    const span = spans[cursor.index]!;
    if (pos > span[0] && pos < span[1]) return span[1];
  }
  return -1;
}

function codeSpanEndAtInclusive(
  spans: readonly CodeSpan[],
  cursor: SpanCursor,
  pos: number,
): number {
  while (cursor.index < spans.length && spans[cursor.index]![1] <= pos) {
    cursor.index += 1;
  }
  if (cursor.index < spans.length) {
    const span = spans[cursor.index]!;
    if (pos >= span[0] && pos < span[1]) return span[1];
  }
  return -1;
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
        if (len > 1) {
          pushRun(i + 1, j, i + 1 >= protectedUntil, false);
        }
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

function findUnquotedGtInLine(
  input: string,
  start: number,
  lineEnd: number,
): { readonly gtPos: number; readonly sawQuote: boolean } {
  let quote: '"' | "'" | null = null;
  let sawQuote = false;
  for (let i = start; i < lineEnd; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      sawQuote = true;
    } else if (ch === ">") return { gtPos: i, sawQuote };
  }
  return { gtPos: -1, sawQuote };
}

export function stripUnclosedForbiddenTags(
  input: string,
  markdownMode: boolean,
  spans: readonly CodeSpan[],
  forbiddenTags: ReadonlySet<string>,
): string {
  let nextLt = input.indexOf("<");
  if (nextLt === -1) return input;
  const lastGt = input.lastIndexOf(">");
  let lastNonWs = input.length - 1;
  while (lastNonWs >= 0 && isAsciiWhitespace(input[lastNonWs]!)) lastNonWs -= 1;

  const spanCursor: SpanCursor = { index: 0 };
  let out = "";
  let copied = 0;
  let lineStart = 0;
  let nextGt = -2;

  while (lineStart < input.length && nextLt !== -1) {
    const nlIdx = input.indexOf("\n", lineStart);
    const nextLineStart = nlIdx === -1 ? input.length : nlIdx + 1;
    const lineEnd =
      nlIdx === -1
        ? input.length
        : nlIdx > lineStart && input[nlIdx - 1] === "\r"
          ? nlIdx - 1
          : nlIdx;
    if (nextLt < lineStart) nextLt = input.indexOf("<", lineStart);
    if (nextLt === -1 || nextLt >= lineEnd) {
      lineStart = nextLineStart;
      continue;
    }
    if (nextGt === -2 || (nextGt !== -1 && nextGt < lineStart))
      nextGt = input.indexOf(">", lineStart);
    const lineHasGt = nextGt !== -1 && nextGt < lineEnd;
    let knownUnquotedGt = -1;

    for (let pos = nextLt; pos < lineEnd; ) {
      if (nextLt !== -1 && nextLt < pos) nextLt = input.indexOf("<", pos);
      if (nextLt === -1 || nextLt >= lineEnd) break;
      const lt = nextLt;
      const spanEnd = codeSpanEndAt(spans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd < lineEnd ? spanEnd : lineEnd;
        continue;
      }
      FORBIDDEN_UNCLOSED_NAME_AT_RE.lastIndex = lt + 1;
      const nameMatch = FORBIDDEN_UNCLOSED_NAME_AT_RE.exec(input);
      if (!nameMatch || !forbiddenTags.has(nameMatch[1]!.toLowerCase())) {
        pos = lt + 1;
        continue;
      }
      const afterName = lt + 1 + nameMatch[0].length;
      let p = lt - 1;
      while (p >= lineStart && (input[p] === " " || input[p] === "\t")) p -= 1;
      const prev = p >= 0 ? input[p] : undefined;
      const operandPrev = prev !== undefined && /[A-Za-z0-9_)\]]/u.test(prev);
      const tagCtx =
        prev === undefined || prev === "\n" || prev === "\r" || prev === ">";
      let nextNonWs = afterName;
      while (
        nextNonWs < lineEnd &&
        (input[nextNonWs] === " " || input[nextNonWs] === "\t")
      )
        nextNonWs += 1;
      const emptyTail = nextNonWs === lineEnd;
      const startsWithAttr =
        !emptyTail && testAt(STARTS_WITH_ATTR_AT_RE, input, afterName);
      const nonOperandAttrPrefix =
        !startsWithAttr &&
        !emptyTail &&
        !operandPrev &&
        testAt(ATTR_PREFIX_AT_RE, input, afterName);
      const standaloneEof =
        tagCtx &&
        emptyTail &&
        (lineEnd > lastNonWs || (!markdownMode && lastGt < lineEnd));
      if (!startsWithAttr && !nonOperandAttrPrefix && !standaloneEof) {
        pos = lt + 1;
        continue;
      }
      if (lineHasGt) {
        if (knownUnquotedGt >= afterName) {
          pos = lt + 1;
          continue;
        }
        const gtScan = findUnquotedGtInLine(input, afterName, lineEnd);
        if (gtScan.gtPos !== -1) {
          if (!gtScan.sawQuote) knownUnquotedGt = gtScan.gtPos;
          pos = lt + 1;
          continue;
        }
      }
      out += input.slice(copied, lt);
      copied = lineEnd;
      break;
    }
    lineStart = nextLineStart;
  }
  return copied === 0 ? input : out + input.slice(copied);
}

function scanEndTagEnd(
  input: string,
  start: number,
): { readonly end: number; readonly closed: boolean } {
  let quote: '"' | "'" | null = null;
  let expectQuote = false;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && expectQuote) {
      quote = ch;
      expectQuote = false;
      continue;
    }
    if (ch === ">") return { closed: true, end: i };
    if (ch === "=") expectQuote = true;
    else if (!isAsciiWhitespace(ch)) expectQuote = false;
  }
  return { closed: false, end: input.length };
}

export interface StyleCloseTagMatch {
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
  readonly normalized: string;
}

/**
 * Finds the next HTML5-compliant closing tag for a `<style>` element
 * (`</style>` / `</style >` / `</style/x>` / `</style attr>`), returning
 * a clean normalized close tag when junk attributes/slashes are present.
 */
export function findStyleCloseTag(
  html: string,
  bodyStart: number,
  tagName: string,
): StyleCloseTagMatch | null {
  const target = tagName.toLowerCase();
  const targetLen = target.length;
  let pos = bodyStart;
  while (pos < html.length) {
    const idx = html.indexOf("</", pos);
    if (idx === -1) return null;
    const nameStart = idx + 2;
    const afterName = nameStart + targetLen;
    if (
      afterName < html.length &&
      html.slice(nameStart, afterName).toLowerCase() === target
    ) {
      const boundary = html[afterName]!;
      if (boundary === ">") {
        return {
          closed: true,
          end: afterName + 1,
          normalized: html.slice(idx, afterName + 1),
          start: idx,
        };
      }
      if (isAsciiWhitespace(boundary) || boundary === "/") {
        const scan = scanEndTagEnd(html, afterName);
        if (!scan.closed) {
          return {
            closed: false,
            end: scan.end,
            normalized: "",
            start: idx,
          };
        }
        const between = html.slice(afterName, scan.end);
        const whitespaceOnly = /^[ \t\n\r\f]*$/u.test(between);
        return {
          closed: true,
          end: scan.end + 1,
          normalized: whitespaceOnly
            ? html.slice(idx, scan.end + 1)
            : `</${tagName}>`,
          start: idx,
        };
      }
    }
    pos = idx + 2;
  }
  return null;
}

/**
 * Scans an XML `<!...>` declaration (e.g. `<!DOCTYPE ...>` with optional
 * internal `[...]` DTD subset and comments) in a single linear forward pass.
 */
export function scanXmlDeclarationEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (bracketDepth > 0 && html.startsWith("<!--", i)) {
      const commentEnd = html.indexOf("-->", i + 4);
      if (commentEnd === -1) return html.length;
      i = commentEnd + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (ch === ">" && bracketDepth === 0) {
      return i + 1;
    }
  }
  return html.length;
}

const SVG_META_DECL_RE = /<(?:\?|!(?!--|\[CDATA\[))/u;

/**
 * Strips XML processing instructions (`<?...?>`) and non-comment/non-CDATA
 * `<!...>` declarations (such as `<!DOCTYPE ...>` / internal DTD subsets) from
 * SVG markup in a single O(N) forward pass before DOM parsing.
 */
export function stripSvgMarkupMeta(svg: string): string {
  if (!SVG_META_DECL_RE.test(svg)) return svg;
  const out: string[] = [];
  let copiedUpTo = 0;
  let i = 0;
  let edited = false;
  while (i < svg.length) {
    const lt = svg.indexOf("<", i);
    if (lt === -1) break;
    if (svg.startsWith("<!--", lt)) {
      const end = svg.indexOf("-->", lt + 4);
      i = end === -1 ? svg.length : end + 3;
      continue;
    }
    if (svg.startsWith("<![CDATA[", lt)) {
      const end = svg.indexOf("]]>", lt + 9);
      i = end === -1 ? svg.length : end + 3;
      continue;
    }
    const next = svg[lt + 1];
    if (next === "?") {
      if (lt > copiedUpTo) out.push(svg.slice(copiedUpTo, lt));
      const piEnd = svg.indexOf("?>", lt + 2);
      i = piEnd === -1 ? svg.length : piEnd + 2;
      copiedUpTo = i;
      edited = true;
      continue;
    }
    if (next === "!") {
      if (lt > copiedUpTo) out.push(svg.slice(copiedUpTo, lt));
      i = scanXmlDeclarationEnd(svg, lt + 2);
      copiedUpTo = i;
      edited = true;
      continue;
    }
    i = lt + 1;
  }
  if (!edited) return svg;
  if (copiedUpTo < svg.length) out.push(svg.slice(copiedUpTo));
  return out.join("");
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
    let j = i;
    while (j < input.length && (input[j] === " " || input[j] === "\t")) {
      j += 1;
    }
    if (j >= input.length || input[j] !== ">") break;
    j += 1;
    if (j < input.length && (input[j] === " " || input[j] === "\t")) {
      j += 1;
    }
    i = j;
    depth += 1;
  }
  return { depth, next: i };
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
      if (quoteDepth > 0) {
        i = consumeBlockquotePrefix(input, i, quoteDepth).next;
      }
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
    if (ch === ">") {
      return { dest: input.slice(start + 1, k), end: k + 1 };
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
  if (input[i] === ")") {
    return { dest: "", end: i + 1 };
  }

  let dest: string;
  if (input[i] === "<") {
    const parsed = parseAngleBracketDest(input, i);
    if (!parsed) return null;
    dest = parsed.dest;
    i = parsed.end;
  } else {
    let k = i;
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
        if (parenDepth === 0) break;
        parenDepth -= 1;
        k += 1;
        continue;
      }
      k += 1;
    }
    if (parenDepth !== 0 || k === i) return null;
    dest = input.slice(i, k);
    i = k;
  }

  const afterDest = i;
  i = skipInlineLinkWs(input, i, quoteDepth);
  if (i === -1 || i >= input.length) return null;
  if (input[i] === ")") {
    return { dest, end: i + 1 };
  }
  if (i === afterDest) return null;

  const titleEnd = parseLinkTitle(input, i);
  if (titleEnd === -1) return null;
  i = skipInlineLinkWs(input, titleEnd, quoteDepth);
  if (i === -1 || i >= input.length || input[i] !== ")") return null;
  return { dest, end: i + 1 };
}

function tryParseBlockedRefDef(
  input: string,
  bq: { readonly next: number; readonly depth: number },
): number {
  let i = skipHorizontalWs(input, bq.next);
  if (i >= input.length || input[i] !== "[") return -1;

  let k = i + 1;
  const labelLimit = Math.min(input.length, k + MAX_REFDEF_LABEL_LEN);
  let hasNonWs = false;
  let labelClose = -1;
  while (k < labelLimit) {
    const ch = input[k]!;
    if ((ch === "\n" || ch === "\r") && isBlankAt(input, k)) return -1;
    if (
      ch === "\\" &&
      k + 1 < input.length &&
      isAsciiPunctuation(input[k + 1]!)
    ) {
      hasNonWs = true;
      k += 2;
      continue;
    }
    if (ch === "[") return -1;
    if (ch === "]") {
      labelClose = k;
      break;
    }
    if (!isAsciiWhitespace(ch)) {
      if (!(bq.depth > 0 && ch === ">" && k > 0 && input[k - 1] === "\n")) {
        hasNonWs = true;
      }
    }
    k += 1;
  }
  if (labelClose === -1 || !hasNonWs || input[labelClose + 1] !== ":") {
    return -1;
  }

  i = skipHorizontalWs(input, labelClose + 2);
  if (i < input.length && input[i] === "\n") {
    i += 1;
    if (bq.depth > 0) {
      i = consumeBlockquotePrefix(input, i, bq.depth).next;
    }
    i = skipHorizontalWs(input, i);
  }
  if (i >= input.length || input[i] === "\n") return -1;

  let dest: string;
  let destEnd: number;
  if (input[i] === "<") {
    const parsed = parseAngleBracketDest(input, i);
    if (!parsed) return -1;
    dest = parsed.dest;
    destEnd = parsed.end;
  } else {
    let end = i;
    while (end < input.length) {
      const code = input.charCodeAt(end);
      if (code <= 0x20 || code === 0x7f) break;
      if (
        input[end] === "\\" &&
        end + 1 < input.length &&
        isAsciiPunctuation(input[end + 1]!)
      ) {
        end += 2;
        continue;
      }
      end += 1;
    }
    if (end === i) return -1;
    dest = input.slice(i, end);
    destEnd = end;
  }

  if (!isBlockedMarkdownDestination(dest, false)) return -1;

  const afterDestWs = skipHorizontalWs(input, destEnd);
  const destLineEnd = lineEndAt(input, destEnd);
  let end = destLineEnd;
  if (afterDestWs > destEnd && afterDestWs < destLineEnd) {
    const titleEnd = parseLinkTitle(input, afterDestWs);
    if (titleEnd !== -1) {
      const titleLineEnd = lineEndAt(input, titleEnd);
      if (skipHorizontalWs(input, titleEnd) === titleLineEnd) {
        end = titleLineEnd;
      }
    }
  } else if (afterDestWs === destLineEnd && destLineEnd < input.length) {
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
  return end;
}

interface BracketFrame {
  readonly prefixIdx: number;
  readonly isImage: boolean;
  readonly quoteDepth: number;
}

/**
 * Strips dangerous Markdown inline links, external/dangerous inline images,
 * dangerous autolinks, and dangerous single/multi-line link reference
 * definitions in a single linear pass while preserving nested/escaped/multiline
 * legitimate Markdown, inline code spans, and closed HTML comments.
 */
export function stripDangerousMarkdownLinks(
  input: string,
  codeSpans: readonly CodeSpan[] = [],
): string {
  if (!input.includes("[") && !input.includes("<")) return input;

  const out: string[] = [];
  const stack: BracketFrame[] = [];
  const spanCursor: SpanCursor = { index: 0 };
  const closeParenCursor = { value: -2 };
  let nextCommentClose = -2;
  let nextBlankLine = -2;
  let runStart = 0;
  let edited = false;
  let atLineStart = true;
  let lineQuoteDepth = 0;

  const flushRun = (end: number) => {
    if (end > runStart) {
      out.push(input.slice(runStart, end));
    }
    runStart = end;
  };

  for (let i = 0; i < input.length; ) {
    if (atLineStart) {
      atLineStart = false;
      const bq = consumeBlockquotePrefix(input, i, 16);
      lineQuoteDepth = bq.depth;
      const refDefEnd = tryParseBlockedRefDef(input, bq);
      if (refDefEnd !== -1) {
        flushRun(i);
        edited = true;
        i = refDefEnd;
        runStart = i;
        continue;
      }
    }

    const ch = input[i]!;
    if (ch === "\n") {
      if (stack.length > 0 && isBlankAt(input, i)) {
        stack.length = 0;
      }
      i += 1;
      atLineStart = true;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 < input.length && isAsciiPunctuation(input[i + 1]!)) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      const spanEnd = codeSpanEndAtInclusive(codeSpans, spanCursor, i);
      if (spanEnd !== -1) {
        i = spanEnd;
        continue;
      }
      i += 1;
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
      flushRun(i);
      const prefixIdx = out.length;
      out.push(isImage ? "![" : "[");
      stack.push({ isImage, prefixIdx, quoteDepth: lineQuoteDepth });
      i += isImage ? 2 : 1;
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
      i += 1;
      continue;
    }

    i += 1;
  }

  if (!edited) return input;
  flushRun(input.length);
  return out.join("");
}
