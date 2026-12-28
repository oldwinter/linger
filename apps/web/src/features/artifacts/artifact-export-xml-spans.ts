import { stripInvalidXmlChars } from "./artifact-export-css-sanitize";

export type CodeSpan = readonly [number, number];

export interface SpanCursor {
  index: number;
}

export interface ScanTagFailCache {
  mask: Uint8Array | null;
}

export type StyleCloseMode = "html-foreign" | "html-rawtext" | "xml";

export const TAG_NAME_AT_RE =
  /([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)(?=$|[\s/>])/iuy;

export const AUTOLINK_AT_RE =
  /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iuy;
const NESTED_TAG_AT_RE =
  /<[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?(?:[\s/>]|$)/iuy;
export const BLANK_LINE_AT_RE = /\r?\n[ \t]*\r?\n/uy;
export const LINGER_COMMENT_PREFIX_AT_RE =
  /\s*(?:linger|lingerx)[a-z0-9_-]*/iuy;
const DATA_LINGER_ATTR_RE = /[\s/]data-linger-[a-z0-9_-]+(?=$|[\s/>=])/iu;
const SVG_META_DECL_RE = /<(?:\?|!(?!--|\[CDATA\[))/u;
const FAIL_CACHE_THRESHOLD = 64;

const XML_PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

const HTML_CSS_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  bsol: "\\",
  colon: ":",
  gt: ">",
  lpar: "(",
  lt: "<",
  newline: "\n",
  quot: '"',
  rpar: ")",
  semi: ";",
  sol: "/",
  tab: "\t",
};

const XML_ENTITY_ONCE_RE =
  /&(?:#x([0-9a-f]+);|#(\d+);|(amp|lt|gt|quot|apos);)/giu;
const HTML_ENTITY_ONCE_RE = /&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z]+);)/giu;

export const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

export const isXmlWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const asciiLowerCode = (code: number): number =>
  code >= 0x41 && code <= 0x5a ? code + 0x20 : code;

export const testAt = (re: RegExp, input: string, index: number): boolean => {
  re.lastIndex = index;
  return re.test(input);
};

export const isBlankAt = (input: string, i: number): boolean =>
  (input[i] === "\n" || input[i] === "\r") &&
  testAt(BLANK_LINE_AT_RE, input, i);

export function codeSpanEndAt(
  spans: readonly CodeSpan[],
  cursor: SpanCursor,
  pos: number,
  inclusive = false,
): number {
  while (cursor.index < spans.length && spans[cursor.index]![1] <= pos) {
    cursor.index += 1;
  }
  if (cursor.index < spans.length) {
    const span = spans[cursor.index]!;
    if ((inclusive ? pos >= span[0] : pos > span[0]) && pos < span[1]) {
      return span[1];
    }
  }
  return -1;
}

/** Linear O(|value|) check for `linger...preview` preview IDs (no regex backtracking). */
export function isLingerPreviewId(value: string): boolean {
  if (!value) return false;
  const lower = value.toLowerCase();
  const idx = lower.indexOf("linger");
  return idx !== -1 && lower.indexOf("preview", idx + 6) !== -1;
}

function decodeNumericCodePoint(raw: string, radix: 10 | 16): string {
  const cp = Number.parseInt(raw, radix);
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
  if (
    cp <= 0x08 ||
    cp === 0x0b ||
    cp === 0x0c ||
    (cp >= 0x0e && cp <= 0x1f) ||
    cp === 0x7f
  ) {
    return "";
  }
  return String.fromCodePoint(cp);
}

/**
 * Decodes XML 1.0 predefined and numeric character references in a single pass
 * (never double-decoding `&amp;amp;` or non-XML HTML named entities).
 */
export function decodeXmlEntitiesOnce(raw: string): string {
  if (!raw.includes("&")) return stripInvalidXmlChars(raw);
  return stripInvalidXmlChars(
    raw.replace(
      XML_ENTITY_ONCE_RE,
      (full, hex?: string, dec?: string, name?: string) => {
        if (hex !== undefined) return decodeNumericCodePoint(hex, 16);
        if (dec !== undefined) return decodeNumericCodePoint(dec, 10);
        if (name !== undefined) {
          return XML_PREDEFINED_ENTITIES[name.toLowerCase()] ?? full;
        }
        return full;
      },
    ),
  );
}

/**
 * Decodes HTML attribute/text character references in a single pass (never
 * double-decoding `&amp;amp;` or `&amp;#x75;`, preserving readable literal text).
 */
export function decodeHtmlEntitiesOnce(raw: string): string {
  if (!raw.includes("&")) return stripInvalidXmlChars(raw);
  return stripInvalidXmlChars(
    raw.replace(
      HTML_ENTITY_ONCE_RE,
      (full, hex?: string, dec?: string, name?: string) => {
        if (hex !== undefined) return decodeNumericCodePoint(hex, 16);
        if (dec !== undefined) return decodeNumericCodePoint(dec, 10);
        if (name !== undefined) {
          return HTML_CSS_NAMED_ENTITIES[name.toLowerCase()] ?? full;
        }
        return full;
      },
    ),
  );
}

function scanTagStateBit(
  quote: '"' | "'" | null,
  expectQuote: boolean,
): number {
  if (quote === '"') return 4;
  if (quote === "'") return 8;
  return expectQuote ? 2 : 1;
}

function markFailedTagPath(
  input: string,
  start: number,
  end: number,
  mode: "decl" | "raw-tag" | "tag",
  mask: Uint8Array,
): void {
  let quote: '"' | "'" | null = null;
  let expectQuote = mode === "decl";
  for (let i = start; i < end; i += 1) {
    mask[i] = (mask[i] ?? 0) | scanTagStateBit(quote, expectQuote);
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (mode === "decl" || expectQuote)) {
      quote = ch;
      expectQuote = false;
      continue;
    }
    if (mode === "decl") continue;
    if (ch === "=") expectQuote = true;
    else if (!isAsciiWhitespace(ch)) expectQuote = false;
  }
}

export function scanTagEnd(
  input: string,
  start: number,
  mode: "decl" | "raw-tag" | "tag",
  markdownMode = false,
  limit = input.length,
  failCache?: ScanTagFailCache,
): { readonly end: number; readonly closed: boolean } {
  let quote: '"' | "'" | null = null;
  let expectQuote = mode === "decl";
  const failAt = (end: number) => {
    if (
      failCache &&
      (failCache.mask !== null || end - start > FAIL_CACHE_THRESHOLD)
    ) {
      if (failCache.mask === null) {
        failCache.mask = new Uint8Array(input.length);
      }
      markFailedTagPath(input, start, end, mode, failCache.mask);
    }
    return { closed: false, end } as const;
  };
  for (let i = start; i < limit; i += 1) {
    if (failCache?.mask) {
      const bit = scanTagStateBit(quote, expectQuote);
      if ((failCache.mask[i]! & bit) !== 0) {
        return failAt(i);
      }
    }
    const ch = input[i]!;
    if (markdownMode && mode !== "decl" && isBlankAt(input, i)) {
      return failAt(i);
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (mode === "decl" || expectQuote)) {
      quote = ch;
      expectQuote = false;
      continue;
    }
    if (ch === ">") return { closed: true, end: i };
    if (mode === "decl") continue;
    if (ch === "=") expectQuote = true;
    else if (!isAsciiWhitespace(ch)) expectQuote = false;
    if (
      ch === "<" &&
      (testAt(AUTOLINK_AT_RE, input, i) ||
        (mode === "tag" && testAt(NESTED_TAG_AT_RE, input, i)))
    ) {
      return failAt(i);
    }
  }
  return failAt(limit);
}

/**
 * Strips closed `<!-- linger* -->` / `<!-- lingerx* -->` preview comments in a
 * single O(N) forward pass. Stops immediately if no closing `-->` exists in the
 * remaining suffix so unclosed preview comments never trigger O(N^2) rescanning.
 */
export function stripLingerPreviewComments(
  input: string,
  codeSpans: readonly CodeSpan[] = [],
): string {
  if (!input.includes("<!--")) return input;
  const spanCursor: SpanCursor = { index: 0 };
  const out: string[] = [];
  let copiedUpTo = 0;
  let pos = 0;
  let edited = false;

  while (pos < input.length) {
    const lt = input.indexOf("<!--", pos);
    if (lt === -1) break;
    if (codeSpans.length > 0) {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd;
        continue;
      }
    }
    const close = input.indexOf("-->", lt + 4);
    if (close === -1) break;
    LINGER_COMMENT_PREFIX_AT_RE.lastIndex = lt + 4;
    if (LINGER_COMMENT_PREFIX_AT_RE.test(input)) {
      if (lt > copiedUpTo) out.push(input.slice(copiedUpTo, lt));
      copiedUpTo = close + 3;
      edited = true;
    }
    pos = close + 3;
  }

  if (!edited) return input;
  if (copiedUpTo < input.length) out.push(input.slice(copiedUpTo));
  return out.join("");
}

/**
 * Single-pass O(|attrSlice|) quote-aware attribute value reader replacing
 * per-tag dynamic RegExp compilation.
 */
export function readAttrValueLinear(
  attrSlice: string,
  attrNameLower: string,
): string {
  let i = 0;
  while (i < attrSlice.length) {
    while (
      i < attrSlice.length &&
      (isAsciiWhitespace(attrSlice[i]!) || attrSlice[i] === "/")
    ) {
      i += 1;
    }
    if (i >= attrSlice.length) break;
    const nameStart = i;
    while (
      i < attrSlice.length &&
      !isAsciiWhitespace(attrSlice[i]!) &&
      attrSlice[i] !== "=" &&
      attrSlice[i] !== "/"
    ) {
      i += 1;
    }
    const name = attrSlice.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < attrSlice.length && isAsciiWhitespace(attrSlice[j]!)) j += 1;
    let hasValue = false;
    let rawValue = "";
    let attrEnd = i;
    if (j < attrSlice.length && attrSlice[j] === "=") {
      hasValue = true;
      j += 1;
      while (j < attrSlice.length && isAsciiWhitespace(attrSlice[j]!)) j += 1;
      const ch = attrSlice[j];
      if (ch === '"' || ch === "'") {
        const close = attrSlice.indexOf(ch, j + 1);
        rawValue =
          close === -1 ? attrSlice.slice(j + 1) : attrSlice.slice(j + 1, close);
        attrEnd = close === -1 ? attrSlice.length : close + 1;
      } else {
        const valStart = j;
        while (j < attrSlice.length && !isAsciiWhitespace(attrSlice[j]!)) {
          j += 1;
        }
        rawValue = attrSlice.slice(valStart, j);
        attrEnd = j;
      }
    }
    if (hasValue && name.toLowerCase() === attrNameLower) {
      return rawValue;
    }
    i = attrEnd;
  }
  return "";
}

/**
 * Returns true if a `<style ...>` start tag carries Linger preview attributes
 * (`data-linger-*` or an `id` matching `*linger*preview*`).
 */
export function isPreviewStyleStartTag(attrSlice: string): boolean {
  if (DATA_LINGER_ATTR_RE.test(attrSlice)) return true;
  const idVal = readAttrValueLinear(attrSlice, "id");
  return idVal.length > 0 && isLingerPreviewId(idVal);
}

/** Returns true if a DOM `<style>` element belongs to Linger preview instrumentation. */
export function isPreviewStyleElement(element: Element): boolean {
  for (const attrName of element.getAttributeNames()) {
    if (attrName.toLowerCase().startsWith("data-linger-")) return true;
  }
  const id = element.getAttribute("id") ?? "";
  return id.length > 0 && isLingerPreviewId(id);
}

export function scanEndTagEnd(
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
 * Finds the next closing tag for a `<style>` element with zero-allocation
 * linear matching (bounded to <= 1 comparison per char even for multi-kilobyte
 * namespace prefixes) and strictly separated HTML vs XML end-tag rules:
 * - `"html-rawtext"`: HTML5 RAWTEXT `<style>` (case-insensitive, accepts
 *   `</style>`, `</style >`, `</style/x>`, `</style attr>`, does NOT skip CDATA/comments).
 * - `"html-foreign"`: HTML5 foreign `<svg><style>` / `<math><style>` (skips
 *   `<![CDATA[...]]>` and `<!--...-->`, uses HTML5 case-insensitive end tags).
 * - `"xml"`: XML 1.0 `ETag ::= '</' Name S? '>'` (skips `<![CDATA[...]]>` and
 *   `<!--...-->`, case-sensitive exact tag name, optional XML whitespace only).
 */
export function findStyleCloseTag(
  html: string,
  bodyStart: number,
  tagName: string,
  mode: StyleCloseMode,
): StyleCloseTagMatch | null {
  const skipXmlNodes = mode !== "html-rawtext";
  const strictXml = mode === "xml";
  const target = strictXml ? tagName : tagName.toLowerCase();
  const targetLen = target.length;
  let pos = bodyStart;

  while (pos < html.length) {
    const lt = skipXmlNodes ? html.indexOf("<", pos) : html.indexOf("</", pos);
    if (lt === -1) return null;

    if (skipXmlNodes) {
      if (html.startsWith("<![CDATA[", lt)) {
        const cdataEnd = html.indexOf("]]>", lt + 9);
        if (cdataEnd === -1) return null;
        pos = cdataEnd + 3;
        continue;
      }
      if (html.startsWith("<!--", lt)) {
        const commentEnd = html.indexOf("-->", lt + 4);
        if (commentEnd === -1) return null;
        pos = commentEnd + 3;
        continue;
      }
      if (strictXml && html.startsWith("<?", lt)) {
        const piEnd = html.indexOf("?>", lt + 2);
        if (piEnd === -1) return null;
        pos = piEnd + 2;
        continue;
      }
      if (html[lt + 1] !== "/") {
        pos = lt + 1;
        continue;
      }
    }

    const nameStart = lt + 2;
    const afterName = nameStart + targetLen;
    if (afterName >= html.length) return null;

    let j = 0;
    if (strictXml) {
      while (
        j < targetLen &&
        html.charCodeAt(nameStart + j) === target.charCodeAt(j)
      ) {
        j += 1;
      }
    } else {
      while (
        j < targetLen &&
        asciiLowerCode(html.charCodeAt(nameStart + j)) === target.charCodeAt(j)
      ) {
        j += 1;
      }
    }
    if (j < targetLen) {
      pos = nameStart + j;
      continue;
    }

    const boundary = html[afterName]!;
    if (strictXml) {
      let wsEnd = afterName;
      while (wsEnd < html.length && isXmlWhitespace(html[wsEnd]!)) wsEnd += 1;
      if (wsEnd < html.length && html[wsEnd] === ">") {
        return {
          closed: true,
          end: wsEnd + 1,
          normalized: `</${tagName}>`,
          start: lt,
        };
      }
      pos = afterName;
      continue;
    }

    if (boundary === ">") {
      const exactCase = html.slice(nameStart, afterName) === tagName;
      return {
        closed: true,
        end: afterName + 1,
        normalized: exactCase ? html.slice(lt, afterName + 1) : `</${tagName}>`,
        start: lt,
      };
    }
    if (isAsciiWhitespace(boundary) || boundary === "/") {
      const scan = scanEndTagEnd(html, afterName);
      if (!scan.closed) {
        return {
          closed: false,
          end: scan.end,
          normalized: `</${tagName}>`,
          start: lt,
        };
      }
      const between = html.slice(afterName, scan.end);
      const whitespaceOnly = /^[ \t\n\r\f]*$/u.test(between);
      const exactCase = html.slice(nameStart, afterName) === tagName;
      return {
        closed: true,
        end: scan.end + 1,
        normalized:
          whitespaceOnly && exactCase
            ? html.slice(lt, scan.end + 1)
            : `</${tagName}>`,
        start: lt,
      };
    }
    pos = afterName;
  }

  return null;
}

/**
 * Extracts effective CSS text from an XML/SVG or HTML-foreign `<style>` body in
 * a single O(N) pass matching DOM `element.textContent`: keeps `<![CDATA[...]]>`
 * literally (zero entity decoding inside CDATA), drops `<!--...-->` comments,
 * and decodes entities ONCE per format (`"xml"` vs `"html"`) outside CDATA.
 */
export function extractXmlStyleText(
  cssBody: string,
  entityFormat: "html" | "xml" = "xml",
): string {
  const decode =
    entityFormat === "xml" ? decodeXmlEntitiesOnce : decodeHtmlEntitiesOnce;
  if (!cssBody.includes("<")) return decode(cssBody);
  const parts: string[] = [];
  let textStart = 0;
  let i = 0;
  while (i < cssBody.length) {
    const lt = cssBody.indexOf("<", i);
    if (lt === -1) break;
    if (cssBody.startsWith("<![CDATA[", lt)) {
      if (lt > textStart) parts.push(decode(cssBody.slice(textStart, lt)));
      const end = cssBody.indexOf("]]>", lt + 9);
      if (end === -1) {
        parts.push(cssBody.slice(lt + 9));
        textStart = cssBody.length;
        break;
      }
      parts.push(cssBody.slice(lt + 9, end));
      i = end + 3;
      textStart = i;
      continue;
    }
    if (cssBody.startsWith("<!--", lt)) {
      if (lt > textStart) parts.push(decode(cssBody.slice(textStart, lt)));
      const end = cssBody.indexOf("-->", lt + 4);
      if (end === -1) {
        textStart = cssBody.length;
        break;
      }
      i = end + 3;
      textStart = i;
      continue;
    }
    i = lt + 1;
  }
  if (textStart < cssBody.length) parts.push(decode(cssBody.slice(textStart)));
  return parts.join("");
}

/**
 * Returns sorted disjoint `[start, end]` spans of XML comments and CDATA
 * sections in strict SVG/XML documents so `stripUnclosedForbiddenTags` skips
 * legitimate literal content inside CDATA and comments in O(N) time.
 */
export function findXmlProtectedSpans(input: string): readonly CodeSpan[] {
  if (!input.includes("<!--") && !input.includes("<![CDATA[")) return [];
  const spans: CodeSpan[] = [];
  let i = 0;
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt === -1) break;
    if (input.startsWith("<![CDATA[", lt)) {
      const end = input.indexOf("]]>", lt + 9);
      const spanEnd = end === -1 ? input.length : end + 3;
      spans.push([lt, spanEnd]);
      i = spanEnd;
      continue;
    }
    if (input.startsWith("<!--", lt)) {
      const end = input.indexOf("-->", lt + 4);
      const spanEnd = end === -1 ? input.length : end + 3;
      spans.push([lt, spanEnd]);
      i = spanEnd;
      continue;
    }
    i = lt + 1;
  }
  return spans;
}

/**
 * Scans an XML `<!...>` declaration (e.g. `<!DOCTYPE ...>` with optional
 * internal `[...]` DTD subset, XML comments, processing instructions, and
 * quoted literals) in a single linear forward pass.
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
    if (bracketDepth > 0 && ch === "<") {
      if (html.startsWith("<!--", i)) {
        const commentEnd = html.indexOf("-->", i + 4);
        if (commentEnd === -1) return html.length;
        i = commentEnd + 2;
        continue;
      }
      if (html.startsWith("<?", i)) {
        const piEnd = html.indexOf("?>", i + 2);
        if (piEnd === -1) return html.length;
        i = piEnd + 1;
        continue;
      }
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
  const tagFailCache: ScanTagFailCache = { mask: null };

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
            ? scanTagEnd(
                input,
                i + 1 + m[1]!.length,
                "tag",
                true,
                input.length,
                tagFailCache,
              )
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
