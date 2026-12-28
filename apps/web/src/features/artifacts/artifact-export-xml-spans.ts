import { decodeHtmlEntitiesBounded } from "./artifact-export-css-sanitize";

export type CodeSpan = readonly [number, number];

export interface SpanCursor {
  index: number;
}

export const TAG_NAME_AT_RE =
  /([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)(?=$|[\s/>])/iuy;

export const AUTOLINK_AT_RE =
  /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iuy;
const NESTED_TAG_AT_RE =
  /<[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?(?:[\s/>]|$)/iuy;
export const BLANK_LINE_AT_RE = /\r?\n[ \t]*\r?\n/uy;
const FORBIDDEN_UNCLOSED_NAME_AT_RE =
  /\/?(?:[a-z][a-z0-9_-]*:)?([a-z][a-z0-9_-]*)(?=$|[\r\n \t/])/iuy;
const STARTS_WITH_ATTR_AT_RE = /[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const ATTR_PREFIX_AT_RE =
  /[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const LINGER_COMMENT_PREFIX_AT_RE = /\s*(?:linger|lingerx)[a-z0-9_-]*/iuy;
const DATA_LINGER_ATTR_RE = /[\s/]data-linger-[a-z0-9_-]+(?=$|[\s/>=])/iu;
const ID_ATTR_RE = /[\s/]id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/iu;
const LINGER_PREVIEW_ID_RE = /linger.*preview/iu;
const SVG_META_DECL_RE = /<(?:\?|!(?!--|\[CDATA\[))/u;

export const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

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
      return { closed: false, end: i };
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
      return { closed: false, end: i };
    }
  }
  return { closed: false, end: limit };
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
 * Returns true if a `<style ...>` start tag carries Linger preview attributes
 * (`data-linger-*` or an `id` matching `*linger*preview*`).
 */
export function isPreviewStyleStartTag(rawTag: string): boolean {
  if (DATA_LINGER_ATTR_RE.test(rawTag)) return true;
  const idMatch = ID_ATTR_RE.exec(rawTag);
  if (!idMatch) return false;
  const idVal = idMatch[1] ?? idMatch[2] ?? idMatch[3] ?? "";
  return LINGER_PREVIEW_ID_RE.test(idVal);
}

/** Returns true if a DOM `<style>` element belongs to Linger preview instrumentation. */
export function isPreviewStyleElement(element: Element): boolean {
  for (const attrName of element.getAttributeNames()) {
    if (attrName.toLowerCase().startsWith("data-linger-")) return true;
  }
  const id = element.getAttribute("id") ?? "";
  return id.length > 0 && LINGER_PREVIEW_ID_RE.test(id);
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
 * Finds the next closing tag for a `<style>` element (`</style>`, `</style >`,
 * `</style/x>`, `</style attr>`), proving O(N) runtime even for arbitrarily
 * long namespace-prefixed tag names (zero substring `.slice().toLowerCase()`).
 *
 * In `xmlMode` (SVG or HTML5 foreign `<svg>`/`<math>` content), `<![CDATA[...]]>`
 * and `<!--...-->` are skipped so literal `</style>` inside XML CDATA/comments
 * cannot prematurely close `<style>`. In HTML5 RAWTEXT mode (`xmlMode: false`),
 * `</style>` closes immediately even after `<![CDATA[`.
 */
export function findStyleCloseTag(
  html: string,
  bodyStart: number,
  tagName: string,
  options?: { readonly xmlMode?: boolean },
): StyleCloseTagMatch | null {
  const xmlMode = Boolean(options?.xmlMode);
  const target = tagName.toLowerCase();
  const targetLen = target.length;
  let pos = bodyStart;

  while (pos < html.length) {
    const lt = xmlMode ? html.indexOf("<", pos) : html.indexOf("</", pos);
    if (lt === -1) return null;

    if (xmlMode) {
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
      if (html[lt + 1] !== "/") {
        pos = lt + 1;
        continue;
      }
    }

    const nameStart = lt + 2;
    const afterName = nameStart + targetLen;
    if (afterName >= html.length) return null;

    // `target` matches TAG_NAME_AT_RE (`[a-z0-9_:-]+`) and never contains `<`,
    // so any prefix matching `target[0..j-1]` cannot contain another `<`.
    // Advancing `pos = nameStart + j` on mismatch bounds total comparisons to
    // at most 1 per input character regardless of namespace prefix length.
    let j = 0;
    while (
      j < targetLen &&
      asciiLowerCode(html.charCodeAt(nameStart + j)) === target.charCodeAt(j)
    ) {
      j += 1;
    }
    if (j < targetLen) {
      pos = nameStart + j;
      continue;
    }

    const boundary = html[afterName]!;
    if (boundary === ">") {
      return {
        closed: true,
        end: afterName + 1,
        normalized: html.slice(lt, afterName + 1),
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
      return {
        closed: true,
        end: scan.end + 1,
        normalized: whitespaceOnly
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
 * Extracts effective CSS text from an XML/SVG `<style>` body in a single O(N)
 * pass matching XML DOM `element.textContent`: keeps `<![CDATA[...]]>` text
 * literally (even across split or multiple CDATA blocks), drops `<!--...-->`
 * comments, and decodes XML/HTML entities in plain text segments.
 */
export function extractXmlStyleText(cssBody: string): string {
  if (!cssBody.includes("<")) {
    return decodeHtmlEntitiesBounded(cssBody, { preserveWhitespace: true });
  }
  const parts: string[] = [];
  let textStart = 0;
  let i = 0;
  while (i < cssBody.length) {
    const lt = cssBody.indexOf("<", i);
    if (lt === -1) break;
    if (cssBody.startsWith("<![CDATA[", lt)) {
      if (lt > textStart) {
        parts.push(
          decodeHtmlEntitiesBounded(cssBody.slice(textStart, lt), {
            preserveWhitespace: true,
          }),
        );
      }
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
      if (lt > textStart) {
        parts.push(
          decodeHtmlEntitiesBounded(cssBody.slice(textStart, lt), {
            preserveWhitespace: true,
          }),
        );
      }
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
  if (textStart < cssBody.length) {
    parts.push(
      decodeHtmlEntitiesBounded(cssBody.slice(textStart), {
        preserveWhitespace: true,
      }),
    );
  }
  return parts.join("");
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
