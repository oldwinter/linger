import { stripUnsafeCssUrls } from "./artifact-export-css-sanitize";
import {
  CSS_URL_ATTRS,
  FORBIDDEN_META_HTTP_EQUIV,
  type HtmlSanitizeOptions,
  UNSAFE_LINK_REL_RE,
  URI_ATTRS,
  escapeXmlStyleText,
  isBooleanForbiddenAttr,
  isForbiddenMetaAttrSlice,
  isResourceUriAttr,
  isUnsafeLinkAttrSlice,
  isValuedForbiddenAttr,
  localNameOf,
  sanitizeStartTagAttributes,
} from "./artifact-export-html-attrs";
import {
  type CodeSpan,
  LINGER_COMMENT_PREFIX_AT_RE,
  PRESERVED_ENTITY_AMP,
  type ScanTagFailCache,
  type SpanCursor,
  type StyleCloseMode,
  TAG_NAME_AT_RE,
  codeSpanEndAt,
  extractXmlStyleText,
  findStyleCloseTag,
  isAsciiWhitespace,
  isPreviewStyleStartTag,
  isXmlWhitespace,
  scanEndTagEnd,
  scanTagEnd,
  scanXmlDeclarationEnd,
  testAt,
} from "./artifact-export-xml-spans";

export {
  CSS_URL_ATTRS,
  FORBIDDEN_META_HTTP_EQUIV,
  type HtmlSanitizeOptions,
  UNSAFE_LINK_REL_RE,
  URI_ATTRS,
  isBooleanForbiddenAttr,
  isResourceUriAttr,
  isValuedForbiddenAttr,
  localNameOf,
};

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.split(" "));

export const FORBIDDEN_DOM_TAGS = wordSet(
  "script noscript iframe object embed applet frame frameset base template foreignobject animate animatecolor animatemotion animatetransform set mpath",
);
export const LINGER_PREVIEW_CLASS_RE =
  /\.linger-(?:office-preview|preview-zoom|preview-bridge|preview-overlay)/iu;

const NESTING_FORBIDDEN_TAGS = wordSet("template foreignobject");
const HTML_VOID_FORBIDDEN_TAGS = wordSet("base embed frame");
const HTML_INTEGRATION_TAGS = wordSet("desc title mi mo mn ms mtext");
const FORBIDDEN_UNCLOSED_NAME_AT_RE =
  /\/?(?:[a-z][a-z0-9_-]*:)?([a-z][a-z0-9_-]*)(?=$|[\r\n \t/])/iuy;
const STARTS_WITH_ATTR_AT_RE = /[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const ATTR_PREFIX_AT_RE =
  /[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;

/**
 * Single backward O(L) pass computing for every index `k` in `[lineStart, lineEnd)`
 * whether scanning forward from `k` with `quote = null` reaches an unquoted `>`.
 */
function buildLineHasUnquotedGt(
  input: string,
  lineStart: number,
  lineEnd: number,
): Uint8Array {
  const table = new Uint8Array(lineEnd - lineStart);
  let r0 = 0;
  let r1 = 0;
  let r2 = 0;
  for (let k = lineEnd - 1; k >= lineStart; k -= 1) {
    const ch = input[k]!;
    if (ch === ">") {
      r0 = 1;
    } else if (ch === '"') {
      const tmp = r0;
      r0 = r1;
      r1 = tmp;
    } else if (ch === "'") {
      const tmp = r0;
      r0 = r2;
      r2 = tmp;
    }
    table[k - lineStart] = r0;
  }
  return table;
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
  const rawTagFailCache: ScanTagFailCache = { cacheClosed: true, mask: null };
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
    let lineUnquotedGtTable: Uint8Array | null = null;

    for (let pos = nextLt; pos < lineEnd; ) {
      if (nextLt !== -1 && nextLt < pos) nextLt = input.indexOf("<", pos);
      if (nextLt === -1 || nextLt >= lineEnd) break;
      const lt = nextLt;
      const spanEnd = codeSpanEndAt(spans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd < lineEnd ? spanEnd : lineEnd;
        continue;
      }
      const nextSpan =
        markdownMode && spanCursor.index < spans.length
          ? spans[spanCursor.index]!
          : null;
      const tagLimit = nextSpan ? nextSpan[0] : input.length;
      const effectiveLineEnd = nextSpan
        ? Math.min(lineEnd, nextSpan[0])
        : lineEnd;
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
        nextNonWs < effectiveLineEnd &&
        (input[nextNonWs] === " " || input[nextNonWs] === "\t")
      )
        nextNonWs += 1;
      const emptyTail = nextNonWs === effectiveLineEnd;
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
        effectiveLineEnd === lineEnd &&
        (lineEnd > lastNonWs || (!markdownMode && lastGt < lineEnd));
      if (!startsWithAttr && !nonOperandAttrPrefix && !standaloneEof) {
        pos = lt + 1;
        continue;
      }
      if (lineHasGt && effectiveLineEnd === lineEnd) {
        if (lineUnquotedGtTable === null) {
          lineUnquotedGtTable = buildLineHasUnquotedGt(
            input,
            lineStart,
            lineEnd,
          );
        }
        if (
          afterName < lineEnd &&
          lineUnquotedGtTable[afterName - lineStart] === 1
        ) {
          pos = lt + 1;
          continue;
        }
      }
      if (
        lastGt >= afterName &&
        (effectiveLineEnd < lineEnd || lastGt >= lineEnd)
      ) {
        const crossLine = scanTagEnd(
          input,
          afterName,
          "raw-tag",
          markdownMode,
          tagLimit,
          rawTagFailCache,
        );
        if (crossLine.closed) {
          pos = lt + 1;
          continue;
        }
      }
      out += input.slice(copied, lt);
      copied = effectiveLineEnd;
      if (
        nextSpan &&
        effectiveLineEnd === nextSpan[0] &&
        nextSpan[1] < lineEnd
      ) {
        pos = nextSpan[1];
        continue;
      }
      break;
    }
    lineStart = nextLineStart;
  }
  return copied === 0 ? input : out + input.slice(copied);
}

function matchCloseLocalTag(
  html: string,
  lt: number,
  localTagLower: string,
  xmlMode: boolean,
  endTagFailCache?: ScanTagFailCache,
): { readonly end: number } | null {
  TAG_NAME_AT_RE.lastIndex = lt + 2;
  const m = TAG_NAME_AT_RE.exec(html);
  if (!m) return null;
  const raw = m[1]!;
  if (localNameOf(raw.toLowerCase()) !== localTagLower) return null;
  const afterName = lt + 2 + raw.length;
  if (afterName >= html.length) return null;
  const boundary = html[afterName]!;
  if (boundary === ">") return { end: afterName + 1 };
  if (xmlMode) {
    let ws = afterName;
    while (ws < html.length && isXmlWhitespace(html[ws]!)) ws += 1;
    if (ws < html.length && html[ws] === ">") return { end: ws + 1 };
    return null;
  }
  if (isAsciiWhitespace(boundary) || boundary === "/") {
    const scan = scanEndTagEnd(html, afterName, endTagFailCache);
    return scan.closed ? { end: scan.end + 1 } : null;
  }
  return null;
}

function findForbiddenCloseEnd(
  html: string,
  bodyStart: number,
  localTagLower: string,
  xmlMode: boolean,
  codeSpans: readonly CodeSpan[],
  endTagFailCache: ScanTagFailCache,
  spanCursor: SpanCursor,
): number {
  let pos = bodyStart;
  while (pos < html.length) {
    const lt = xmlMode ? html.indexOf("<", pos) : html.indexOf("</", pos);
    if (lt === -1) return -1;
    if (codeSpans.length > 0) {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd;
        continue;
      }
    }
    if (xmlMode) {
      if (html.startsWith("<![CDATA[", lt)) {
        const end = html.indexOf("]]>", lt + 9);
        if (end === -1) return -1;
        pos = end + 3;
        continue;
      }
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        if (end === -1) return -1;
        pos = end + 3;
        continue;
      }
      if (html[lt + 1] !== "/") {
        pos = lt + 1;
        continue;
      }
    }
    const matched = matchCloseLocalTag(
      html,
      lt,
      localTagLower,
      xmlMode,
      endTagFailCache,
    );
    if (matched) return matched.end;
    pos = lt + 2;
  }
  return -1;
}

function scanNestingForbiddenElement(
  html: string,
  outerLt: number,
  bodyStart: number,
  localTagLower: string,
  xmlMode: boolean,
  markdownMode: boolean,
  codeSpans: readonly CodeSpan[],
  rawTagFailCache: ScanTagFailCache,
  endTagFailCache: ScanTagFailCache,
  spanCursor: SpanCursor,
): {
  readonly matchedEnd: number;
  readonly unpairedStarts: ReadonlySet<number>;
  readonly matchedRanges: ReadonlyMap<number, number>;
} {
  const openStack: number[] = [outerLt];
  const matchedRanges = new Map<number, number>();
  let pos = bodyStart;

  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) break;
    if (codeSpans.length > 0) {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd;
        continue;
      }
    }
    const nextSpanLimit =
      markdownMode && spanCursor.index < codeSpans.length
        ? codeSpans[spanCursor.index]![0]
        : html.length;
    if (xmlMode && html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (html[lt + 1] === "/") {
      const closed = matchCloseLocalTag(
        html,
        lt,
        localTagLower,
        xmlMode,
        endTagFailCache,
      );
      if (closed) {
        const openedAt = openStack.pop()!;
        if (openStack.length === 0) {
          return {
            matchedEnd: closed.end,
            matchedRanges,
            unpairedStarts: new Set(),
          };
        }
        matchedRanges.set(openedAt, closed.end);
        pos = closed.end;
        continue;
      }
      pos = lt + 2;
      continue;
    }
    TAG_NAME_AT_RE.lastIndex = lt + 1;
    const m = TAG_NAME_AT_RE.exec(html);
    if (m) {
      const raw = m[1]!;
      if (localNameOf(raw.toLowerCase()) === localTagLower) {
        const scan = scanTagEnd(
          html,
          lt + 1 + raw.length,
          "raw-tag",
          markdownMode,
          nextSpanLimit,
          rawTagFailCache,
        );
        if (scan.closed) {
          if (!(xmlMode && html[scan.end - 1] === "/")) openStack.push(lt);
          pos = scan.end + 1;
          continue;
        }
        pos = scan.end;
        continue;
      }
    }
    pos = lt + 1;
  }

  return {
    matchedEnd: -1,
    matchedRanges,
    unpairedStarts: new Set(openStack),
  };
}

function indexLastStyleCloseTags(
  html: string,
  mode: StyleCloseMode,
  codeSpans: readonly CodeSpan[],
): ReadonlyMap<string, number> {
  const skipXmlNodes = mode !== "html-rawtext";
  const strictXml = mode === "xml";
  const spanCursor: SpanCursor = { index: 0 };
  const lastByName = new Map<string, number>();
  let pos = 0;

  while (pos < html.length) {
    const lt = skipXmlNodes ? html.indexOf("<", pos) : html.indexOf("</", pos);
    if (lt === -1) break;
    if (codeSpans.length > 0) {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd;
        continue;
      }
    }
    if (skipXmlNodes) {
      if (html.startsWith("<![CDATA[", lt)) {
        const end = html.indexOf("]]>", lt + 9);
        if (end === -1) break;
        pos = end + 3;
        continue;
      }
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        if (end === -1) break;
        pos = end + 3;
        continue;
      }
      if (strictXml && html.startsWith("<?", lt)) {
        const end = html.indexOf("?>", lt + 2);
        if (end === -1) break;
        pos = end + 2;
        continue;
      }
      if (html[lt + 1] !== "/") {
        pos = lt + 1;
        continue;
      }
    }
    TAG_NAME_AT_RE.lastIndex = lt + 2;
    const m = TAG_NAME_AT_RE.exec(html);
    if (!m) {
      pos = lt + 2;
      continue;
    }
    const raw = m[1]!;
    const afterName = lt + 2 + raw.length;
    const lower = raw.toLowerCase();
    if (localNameOf(lower) === "style" && afterName < html.length) {
      const boundary = html[afterName]!;
      if (strictXml) {
        let wsEnd = afterName;
        while (wsEnd < html.length && isXmlWhitespace(html[wsEnd]!)) wsEnd += 1;
        if (wsEnd < html.length && html[wsEnd] === ">") {
          lastByName.set(raw, lt);
          pos = wsEnd + 1;
          continue;
        }
        pos = wsEnd;
        continue;
      }
      if (boundary === ">" || isAsciiWhitespace(boundary) || boundary === "/") {
        lastByName.set(lower, lt);
      }
    }
    pos = afterName;
  }
  return lastByName;
}

function sanitizeStyleBody(
  cssBody: string,
  mode: StyleCloseMode,
): string | null {
  if (mode === "html-rawtext") {
    return LINGER_PREVIEW_CLASS_RE.test(cssBody)
      ? null
      : stripUnsafeCssUrls(cssBody);
  }
  const preserveUnknown = mode === "html-foreign";
  const extracted = extractXmlStyleText(
    cssBody,
    mode === "xml" ? "xml" : "html",
    preserveUnknown,
  );
  if (LINGER_PREVIEW_CLASS_RE.test(extracted)) return null;
  const escaped = escapeXmlStyleText(stripUnsafeCssUrls(extracted));
  return preserveUnknown
    ? escaped.replaceAll(PRESERVED_ENTITY_AMP, "&")
    : escaped;
}

/**
 * Unified single-pass O(N) markup sanitizer handling inline code spans,
 * preview comments, CDATA partitioning, XML declarations/PIs, paired/nested
 * forbidden elements, `<style>` bodies (separated HTML vs XML closing rules),
 * and start-tag attributes without quadratic suffix rescanning.
 */
export function sanitizeMarkupLinear(
  html: string,
  options: HtmlSanitizeOptions,
  codeSpans: readonly CodeSpan[] = [],
): string {
  const spanCursor: SpanCursor = { index: 0 };
  const tagFailCache: ScanTagFailCache = { mask: null };
  const rawTagFailCache: ScanTagFailCache = { mask: null };
  const declFailCache: ScanTagFailCache = { mask: null };
  const endTagFailCache: ScanTagFailCache = { mask: null };
  const noCloseTags = new Set<string>();
  const noCloseStyleKeys = new Set<string>();
  const lastStyleCloseByMode = new Map<
    StyleCloseMode,
    ReadonlyMap<string, number>
  >();
  const unpairedNestedStarts = new Set<number>();
  const matchedNestedRanges = new Map<number, number>();
  const strictSvg = Boolean(options.strictSvg);
  const mdMode = Boolean(options.markdownMode);
  const mdSpans = mdMode ? codeSpans : [];
  let foreignDepth = 0;
  let htmlIntegrationDepth = 0;
  let out = "";
  let i = 0;
  const copyTo = (lt: number, end: number) => {
    out += html.slice(lt, end);
    i = end;
  };

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return out + html.slice(i);
    out += html.slice(i, lt);

    if (mdSpans.length > 0) {
      const spanEnd = codeSpanEndAt(mdSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        copyTo(lt, spanEnd);
        continue;
      }
    }
    const tagLimit =
      mdMode && spanCursor.index < mdSpans.length
        ? mdSpans[spanCursor.index]![0]
        : html.length;

    const inForeignXml = !strictSvg && foreignDepth > 0;
    const allowXmlSelfClosing =
      strictSvg || (inForeignXml && htmlIntegrationDepth === 0);
    const inCdataContext = allowXmlSelfClosing;
    const nextChar = html[lt + 1];

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) {
        copyTo(lt, html.length);
        break;
      }
      LINGER_COMMENT_PREFIX_AT_RE.lastIndex = lt + 4;
      if (LINGER_COMMENT_PREFIX_AT_RE.test(html)) {
        i = end + 3;
        continue;
      }
      copyTo(lt, end + 3);
      continue;
    }

    if (html.startsWith("<![CDATA[", lt)) {
      if (inCdataContext) {
        const end = html.indexOf("]]>", lt + 9);
        if (strictSvg) {
          copyTo(lt, end === -1 ? html.length : end + 3);
        } else {
          const body =
            end === -1 ? html.slice(lt + 9) : html.slice(lt + 9, end);
          out += escapeXmlStyleText(body);
          i = end === -1 ? html.length : end + 3;
        }
      } else {
        const gt = html.indexOf(">", lt + 2);
        copyTo(lt, gt === -1 ? html.length : gt + 1);
      }
      continue;
    }

    if (nextChar === "?") {
      if (strictSvg) {
        const piEnd = html.indexOf("?>", lt + 2);
        i = piEnd === -1 ? html.length : piEnd + 2;
        continue;
      }
      const scan = scanTagEnd(
        html,
        lt + 2,
        "decl",
        false,
        tagLimit,
        declFailCache,
      );
      copyTo(lt, scan.closed ? scan.end + 1 : scan.end);
      continue;
    }

    if (nextChar === "!") {
      if (strictSvg) {
        i = scanXmlDeclarationEnd(html, lt + 2);
        continue;
      }
      const scan = scanTagEnd(
        html,
        lt + 2,
        "decl",
        false,
        tagLimit,
        declFailCache,
      );
      copyTo(lt, scan.closed ? scan.end + 1 : scan.end);
      continue;
    }

    if (nextChar === "/") {
      TAG_NAME_AT_RE.lastIndex = lt + 2;
      const closeMatch = TAG_NAME_AT_RE.exec(html);
      if (!closeMatch) {
        copyTo(lt, lt + 1);
        continue;
      }
      const closeName = closeMatch[1]!;
      const closeLocal = localNameOf(closeName.toLowerCase());
      const scan = scanTagEnd(
        html,
        lt + 2 + closeName.length,
        "tag",
        mdMode,
        tagLimit,
        tagFailCache,
      );
      const closeEnd = scan.closed ? scan.end + 1 : scan.end;
      if (FORBIDDEN_DOM_TAGS.has(closeLocal) && scan.closed) {
        i = closeEnd;
        continue;
      }
      if (!strictSvg && foreignDepth > 0 && scan.closed) {
        if (closeLocal === "svg" || closeLocal === "math") {
          foreignDepth -= 1;
          if (foreignDepth === 0) htmlIntegrationDepth = 0;
        } else if (
          htmlIntegrationDepth > 0 &&
          HTML_INTEGRATION_TAGS.has(closeLocal)
        ) {
          htmlIntegrationDepth -= 1;
        }
      }
      copyTo(lt, closeEnd);
      continue;
    }

    TAG_NAME_AT_RE.lastIndex = lt + 1;
    const nameMatch = TAG_NAME_AT_RE.exec(html);
    if (!nameMatch) {
      copyTo(lt, lt + 1);
      continue;
    }
    const tagName = nameMatch[1]!;
    const afterName = lt + 1 + tagName.length;
    const localTag = localNameOf(tagName.toLowerCase());
    const isForbiddenTag = FORBIDDEN_DOM_TAGS.has(localTag);
    const scanMode =
      isForbiddenTag ||
      localTag === "style" ||
      localTag === "meta" ||
      localTag === "link"
        ? "raw-tag"
        : "tag";
    const scan = scanTagEnd(
      html,
      afterName,
      scanMode,
      mdMode,
      tagLimit,
      scanMode === "raw-tag" ? rawTagFailCache : tagFailCache,
    );
    const isClosed = scan.closed;
    const nextI = isClosed ? scan.end + 1 : scan.end;

    const beforeSlash =
      isClosed && scan.end >= 2 ? html[scan.end - 2] : undefined;
    const hasSlashSyntax =
      isClosed &&
      html[scan.end - 1] === "/" &&
      (allowXmlSelfClosing ||
        isForbiddenTag ||
        scan.end - 1 === afterName ||
        beforeSlash === '"' ||
        beforeSlash === "'" ||
        (beforeSlash !== undefined && isAsciiWhitespace(beforeSlash)));
    const isXmlSelfClosing =
      hasSlashSyntax &&
      (allowXmlSelfClosing || localTag === "svg" || localTag === "math");

    if (isForbiddenTag) {
      if (!isClosed) {
        copyTo(lt, nextI);
        continue;
      }
      if (isXmlSelfClosing || HTML_VOID_FORBIDDEN_TAGS.has(localTag)) {
        i = nextI;
        continue;
      }
      const closeTagKey = `${allowXmlSelfClosing ? "x" : "h"}:${localTag}`;
      if (NESTING_FORBIDDEN_TAGS.has(localTag)) {
        const preMatchedEnd = matchedNestedRanges.get(lt);
        if (preMatchedEnd !== undefined) {
          i = preMatchedEnd;
          continue;
        }
        if (unpairedNestedStarts.has(lt) || noCloseTags.has(closeTagKey)) {
          i = nextI;
          continue;
        }
        const localSpanCursor: SpanCursor = { index: spanCursor.index };
        const nested = scanNestingForbiddenElement(
          html,
          lt,
          nextI,
          localTag,
          allowXmlSelfClosing,
          mdMode,
          mdSpans,
          rawTagFailCache,
          endTagFailCache,
          localSpanCursor,
        );
        if (nested.matchedEnd !== -1) {
          spanCursor.index = localSpanCursor.index;
          i = nested.matchedEnd;
          continue;
        }
        if (nested.matchedRanges.size === 0) {
          noCloseTags.add(closeTagKey);
        } else {
          for (const pos of nested.unpairedStarts)
            unpairedNestedStarts.add(pos);
          for (const [k, v] of nested.matchedRanges) {
            matchedNestedRanges.set(k, v);
          }
        }
        i = nextI;
        continue;
      }
      if (!noCloseTags.has(closeTagKey)) {
        const localSpanCursor: SpanCursor = { index: spanCursor.index };
        const closeEnd = findForbiddenCloseEnd(
          html,
          nextI,
          localTag,
          allowXmlSelfClosing,
          mdSpans,
          endTagFailCache,
          localSpanCursor,
        );
        if (closeEnd !== -1) {
          spanCursor.index = localSpanCursor.index;
          i = closeEnd;
          continue;
        }
        noCloseTags.add(closeTagKey);
      }
      i = nextI;
      continue;
    }

    const attrSlice = html.slice(
      afterName,
      hasSlashSyntax ? scan.end - 1 : scan.end,
    );

    if (
      (localTag === "meta" && isForbiddenMetaAttrSlice(attrSlice)) ||
      (options.stripExternalUrls &&
        localTag === "link" &&
        isUnsafeLinkAttrSlice(attrSlice))
    ) {
      i = nextI;
      continue;
    }

    if (!strictSvg && isClosed && !isXmlSelfClosing) {
      if (localTag === "svg" || localTag === "math") {
        foreignDepth += 1;
      } else if (foreignDepth > 0 && HTML_INTEGRATION_TAGS.has(localTag)) {
        htmlIntegrationDepth += 1;
      }
    }

    const cleanedAttrs = sanitizeStartTagAttributes(
      attrSlice,
      options,
      isClosed,
    );
    const emitSlash = localTag === "style" ? isXmlSelfClosing : hasSlashSyntax;
    const rebuiltOpen = isClosed
      ? `<${tagName}${cleanedAttrs}${emitSlash ? "/>" : ">"}`
      : `<${tagName}${cleanedAttrs}`;

    if (localTag === "style" && isClosed) {
      const previewStyle = isPreviewStyleStartTag(attrSlice);
      if (isXmlSelfClosing) {
        if (!previewStyle) out += rebuiltOpen;
        i = nextI;
        continue;
      }
      const styleMode: StyleCloseMode = strictSvg
        ? "xml"
        : inForeignXml && htmlIntegrationDepth === 0
          ? "html-foreign"
          : "html-rawtext";
      const bodyStart = scan.end + 1;
      const styleTarget = styleMode === "xml" ? tagName : tagName.toLowerCase();
      const styleCloseKey = `${styleMode}:${styleTarget}`;
      const indexedModeMap = lastStyleCloseByMode.get(styleMode);
      const indexedLast = indexedModeMap?.get(styleTarget);
      const knownMissing =
        noCloseStyleKeys.has(styleCloseKey) ||
        (indexedModeMap !== undefined &&
          (indexedLast === undefined || indexedLast < bodyStart));
      const localSpanCursor: SpanCursor = { index: spanCursor.index };
      const closeMatch = knownMissing
        ? null
        : findStyleCloseTag(
            html,
            bodyStart,
            tagName,
            styleMode,
            mdSpans,
            endTagFailCache,
            localSpanCursor,
          );
      if (closeMatch !== null) {
        spanCursor.index = localSpanCursor.index;
      } else if (!knownMissing) {
        noCloseStyleKeys.add(styleCloseKey);
        if (
          noCloseStyleKeys.size >= 2 &&
          !lastStyleCloseByMode.has(styleMode)
        ) {
          lastStyleCloseByMode.set(
            styleMode,
            indexLastStyleCloseTags(html, styleMode, mdSpans),
          );
        }
      }
      const unclosedEnd =
        mdMode && tagLimit >= bodyStart ? tagLimit : html.length;
      if (previewStyle) {
        i = closeMatch ? closeMatch.end : unclosedEnd;
        continue;
      }
      const bodyEnd = closeMatch ? closeMatch.start : unclosedEnd;
      const body = html.slice(bodyStart, bodyEnd);
      const nextBody =
        options.stripExternalUrls || mdMode
          ? sanitizeStyleBody(body, styleMode)
          : body;
      if (nextBody !== null) {
        out += `${rebuiltOpen}${nextBody}${closeMatch ? closeMatch.normalized : ""}`;
      }
      i = closeMatch ? closeMatch.end : unclosedEnd;
      continue;
    }

    out += rebuiltOpen;
    i = nextI;
  }
  return out;
}
