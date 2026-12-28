import {
  EXTERNAL_URL_RE,
  decodeHtmlEntitiesForUriCheck,
  isBlockedUriValue,
  stripUnsafeCssUrls,
} from "./artifact-export-css-sanitize";
import {
  type CodeSpan,
  LINGER_COMMENT_PREFIX_AT_RE,
  type SpanCursor,
  type StyleCloseMode,
  TAG_NAME_AT_RE,
  codeSpanEndAt,
  decodeHtmlEntitiesOnce,
  decodeXmlEntitiesOnce,
  extractXmlStyleText,
  findStyleCloseTag,
  isAsciiWhitespace,
  isPreviewStyleStartTag,
  isXmlWhitespace,
  readAttrValueLinear,
  scanEndTagEnd,
  scanTagEnd,
  scanXmlDeclarationEnd,
  testAt,
} from "./artifact-export-xml-spans";

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.split(" "));

export const FORBIDDEN_DOM_TAGS = wordSet(
  "script noscript iframe object embed applet frame frameset base template foreignobject animate animatecolor animatemotion animatetransform set mpath",
);
export const FORBIDDEN_META_HTTP_EQUIV = wordSet("refresh location set-cookie");
const VALUED_STRIPPED_ATTRS = wordSet(
  "srcdoc srcset imagesrcset ping xml:base manifest archive codebase dynsrc lowsrc",
);
const BOOLEAN_STRIPPED_ATTRS = wordSet("attributionsrc browsingtopics");
export const URI_ATTRS = wordSet(
  "href src xlink:href action formaction poster background data cite longdesc",
);
export const CSS_URL_ATTRS = wordSet(
  "fill stroke filter clip-path mask marker-start marker-mid marker-end cursor shape-outside",
);
export const LINGER_PREVIEW_CLASS_RE =
  /\.linger-(?:office-preview|preview-zoom|preview-bridge|preview-overlay)/iu;
export const UNSAFE_LINK_REL_RE =
  /(?:preconnect|dns-prefetch|stylesheet|preload|prefetch|modulepreload)/iu;

const NESTING_FORBIDDEN_TAGS = wordSet("template foreignobject");
const HTML_INTEGRATION_TAGS = wordSet("desc title mi mo mn ms mtext");
const FORBIDDEN_UNCLOSED_NAME_AT_RE =
  /\/?(?:[a-z][a-z0-9_-]*:)?([a-z][a-z0-9_-]*)(?=$|[\r\n \t/])/iuy;
const STARTS_WITH_ATTR_AT_RE = /[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const ATTR_PREFIX_AT_RE =
  /[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;

export interface HtmlSanitizeOptions {
  readonly stripExternalUrls: boolean;
  readonly strictSvg?: boolean;
  readonly markdownMode?: boolean;
  readonly deferMarkdownLinks?: boolean;
}

export const localNameOf = (rawLower: string): string =>
  rawLower.includes(":") ? rawLower.slice(rawLower.indexOf(":") + 1) : rawLower;

export const isResourceUriAttr = (lower: string, localAttr: string): boolean =>
  lower === "src" ||
  lower === "poster" ||
  lower === "background" ||
  localAttr === "href";

export const isValuedForbiddenAttr = (
  lower: string,
  localAttr: string,
): boolean =>
  VALUED_STRIPPED_ATTRS.has(lower) || VALUED_STRIPPED_ATTRS.has(localAttr);

export const isBooleanForbiddenAttr = (
  lower: string,
  localAttr: string,
): boolean =>
  BOOLEAN_STRIPPED_ATTRS.has(lower) ||
  BOOLEAN_STRIPPED_ATTRS.has(localAttr) ||
  lower.startsWith("data-linger-") ||
  lower.startsWith("shadowroot");

const escapeXmlStyleText = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const skipWs = (input: string, start: number): number => {
  let i = start;
  while (i < input.length && isAsciiWhitespace(input[i]!)) i += 1;
  return i;
};

const isForbiddenMetaAttrSlice = (attrSlice: string): boolean => {
  const raw = readAttrValueLinear(attrSlice, "http-equiv");
  return (
    raw.length > 0 &&
    FORBIDDEN_META_HTTP_EQUIV.has(
      decodeHtmlEntitiesForUriCheck(raw).toLowerCase(),
    )
  );
};

const isUnsafeLinkAttrSlice = (attrSlice: string): boolean =>
  EXTERNAL_URL_RE.test(
    decodeHtmlEntitiesForUriCheck(readAttrValueLinear(attrSlice, "href")),
  ) || UNSAFE_LINK_REL_RE.test(readAttrValueLinear(attrSlice, "rel"));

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
      out += input.slice(copied, lt);
      copied = lineEnd;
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
    const scan = scanEndTagEnd(html, afterName);
    return scan.closed ? { end: scan.end + 1 } : null;
  }
  return null;
}

function findForbiddenCloseEnd(
  html: string,
  bodyStart: number,
  localTagLower: string,
  xmlMode: boolean,
): number {
  let pos = bodyStart;
  while (pos < html.length) {
    const lt = xmlMode ? html.indexOf("<", pos) : html.indexOf("</", pos);
    if (lt === -1) return -1;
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
    const matched = matchCloseLocalTag(html, lt, localTagLower, xmlMode);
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
      const closed = matchCloseLocalTag(html, lt, localTagLower, xmlMode);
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
        const scan = scanTagEnd(html, lt + 1 + raw.length, "tag", markdownMode);
        if (scan.closed) {
          if (html[scan.end - 1] !== "/") openStack.push(lt);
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

function isStandaloneBooleanAttr(
  slice: string,
  sepStart: number,
  nameStart: number,
  end: number,
): boolean {
  const sep = slice.slice(sepStart, nameStart);
  const prev = sepStart > 0 ? slice[sepStart - 1] : undefined;
  const prevPath =
    sep.includes("/") &&
    !/\s/u.test(sep) &&
    sepStart > 0 &&
    prev !== '"' &&
    prev !== "'";
  const nextPath =
    !(sepStart === 0 && sep.includes("/")) &&
    slice[end] === "/" &&
    end + 1 < slice.length &&
    !isAsciiWhitespace(slice[end + 1]!) &&
    !/^\/[^\s/>=]+=/u.test(slice.slice(end));
  return !prevPath && !nextPath;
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
  const extracted = extractXmlStyleText(
    cssBody,
    mode === "xml" ? "xml" : "html",
  );
  return LINGER_PREVIEW_CLASS_RE.test(extracted)
    ? null
    : escapeXmlStyleText(stripUnsafeCssUrls(extracted));
}

function appendUnmodifiedSpan(
  out: string,
  span: string,
  afterEdit: boolean,
): string {
  if (!span) return out;
  if (!afterEdit) return out + span;
  if (span.startsWith("/")) {
    const rest = span.replace(/^\/+/u, "");
    return rest ? out + (isAsciiWhitespace(rest[0]!) ? rest : ` ${rest}`) : out;
  }
  const needsSpace =
    out.length > 0 &&
    !isAsciiWhitespace(out[out.length - 1]!) &&
    !isAsciiWhitespace(span[0]!);
  return needsSpace ? `${out} ${span}` : out + span;
}

function sanitizeStartTagAttributes(
  attrSlice: string,
  options: HtmlSanitizeOptions,
  isClosed: boolean,
): string {
  let out = "";
  let copiedUpTo = 0;
  let edited = false;
  let i = 0;
  while (i < attrSlice.length) {
    const sepStart = i;
    while (
      i < attrSlice.length &&
      (isAsciiWhitespace(attrSlice[i]!) || attrSlice[i] === "/")
    )
      i += 1;
    if (i >= attrSlice.length) break;
    const nameStart = i;
    while (
      i < attrSlice.length &&
      !isAsciiWhitespace(attrSlice[i]!) &&
      attrSlice[i] !== "=" &&
      attrSlice[i] !== "/"
    )
      i += 1;
    const name = attrSlice.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    let j = skipWs(attrSlice, i);
    let hasValue = false;
    let rawValue = "";
    let attrEnd = i;
    if (j < attrSlice.length && attrSlice[j] === "=") {
      hasValue = true;
      j = skipWs(attrSlice, j + 1);
      const ch = attrSlice[j];
      if (ch === '"' || ch === "'") {
        const close = attrSlice.indexOf(ch, j + 1);
        rawValue =
          close === -1 ? attrSlice.slice(j + 1) : attrSlice.slice(j + 1, close);
        attrEnd = close === -1 ? attrSlice.length : close + 1;
      } else {
        const valStart = j;
        while (j < attrSlice.length && !isAsciiWhitespace(attrSlice[j]!))
          j += 1;
        rawValue = attrSlice.slice(valStart, j);
        attrEnd = j;
      }
    }
    i = attrEnd;

    const lower = name.toLowerCase();
    const localAttr = localNameOf(lower);
    let replacement: string | null | undefined;
    if (
      (hasValue &&
        (lower.startsWith("on") || isValuedForbiddenAttr(lower, localAttr))) ||
      (isBooleanForbiddenAttr(lower, localAttr) &&
        (hasValue ||
          (isClosed &&
            isStandaloneBooleanAttr(attrSlice, sepStart, nameStart, attrEnd))))
    ) {
      replacement = null;
    } else if (hasValue && (URI_ATTRS.has(lower) || localAttr === "href")) {
      const stripExternal =
        options.stripExternalUrls ||
        (Boolean(options.markdownMode) &&
          (lower === "src" || lower === "poster" || lower === "background"));
      if (
        isBlockedUriValue(rawValue, {
          allowHashOnly: Boolean(
            options.strictSvg && isResourceUriAttr(lower, localAttr),
          ),
          stripExternalUrls: stripExternal,
        })
      )
        replacement = null;
    } else if (
      hasValue &&
      (lower === "style" ||
        (options.stripExternalUrls && CSS_URL_ATTRS.has(lower)))
    ) {
      const decoded = options.strictSvg
        ? decodeXmlEntitiesOnce(rawValue)
        : decodeHtmlEntitiesOnce(rawValue);
      const cleanedCss = stripUnsafeCssUrls(decoded).trim();
      if (!cleanedCss) replacement = null;
      else if (cleanedCss !== decoded)
        replacement = `${name}="${escapeXmlStyleText(cleanedCss).replaceAll('"', "&quot;")}"`;
    }
    if (replacement === undefined) continue;
    out = appendUnmodifiedSpan(
      out,
      attrSlice.slice(copiedUpTo, sepStart),
      edited,
    );
    if (replacement !== null) {
      const sep = attrSlice.slice(sepStart, nameStart);
      out += `${sep.includes("/") ? " " : sep || " "}${replacement}`;
    }
    copiedUpTo = attrEnd;
    edited = true;
  }
  return edited
    ? appendUnmodifiedSpan(out, attrSlice.slice(copiedUpTo), true)
    : attrSlice;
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
  const noCloseTags = new Set<string>();
  const unpairedNestedStarts = new Set<number>();
  const matchedNestedRanges = new Map<number, number>();
  const strictSvg = Boolean(options.strictSvg);
  const mdMode = Boolean(options.markdownMode);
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

    if (codeSpans.length > 0) {
      const spanEnd = codeSpanEndAt(codeSpans, spanCursor, lt);
      if (spanEnd !== -1) {
        copyTo(lt, spanEnd);
        continue;
      }
    }

    const inForeignXml = !strictSvg && foreignDepth > 0;
    const inCdataContext =
      strictSvg || (inForeignXml && htmlIntegrationDepth === 0);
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
      const scan = scanTagEnd(html, lt + 2, "decl");
      copyTo(lt, scan.closed ? scan.end + 1 : scan.end);
      continue;
    }

    if (nextChar === "!") {
      if (strictSvg) {
        i = scanXmlDeclarationEnd(html, lt + 2);
        continue;
      }
      const scan = scanTagEnd(html, lt + 2, "decl");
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
      const scan = scanTagEnd(html, lt + 2 + closeName.length, "tag", mdMode);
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
    const scan = scanTagEnd(html, afterName, scanMode, mdMode);
    const isClosed = scan.closed;
    const nextI = isClosed ? scan.end + 1 : scan.end;

    const beforeSlash =
      isClosed && scan.end >= 2 ? html[scan.end - 2] : undefined;
    const isSelfClosing =
      isClosed &&
      html[scan.end - 1] === "/" &&
      (strictSvg ||
        inForeignXml ||
        isForbiddenTag ||
        scan.end - 1 === afterName ||
        beforeSlash === '"' ||
        beforeSlash === "'" ||
        (beforeSlash !== undefined && isAsciiWhitespace(beforeSlash)));

    if (isForbiddenTag && isClosed) {
      if (isSelfClosing || localTag === "base") {
        i = nextI;
        continue;
      }
      if (NESTING_FORBIDDEN_TAGS.has(localTag)) {
        const preMatchedEnd = matchedNestedRanges.get(lt);
        if (preMatchedEnd !== undefined) {
          i = preMatchedEnd;
          continue;
        }
        if (unpairedNestedStarts.has(lt) || noCloseTags.has(localTag)) {
          i = nextI;
          continue;
        }
        const nested = scanNestingForbiddenElement(
          html,
          lt,
          nextI,
          localTag,
          strictSvg,
          mdMode,
        );
        if (nested.matchedEnd !== -1) {
          i = nested.matchedEnd;
          continue;
        }
        if (nested.matchedRanges.size === 0) {
          noCloseTags.add(localTag);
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
      if (!noCloseTags.has(localTag)) {
        const closeEnd = findForbiddenCloseEnd(
          html,
          nextI,
          localTag,
          strictSvg,
        );
        if (closeEnd !== -1) {
          i = closeEnd;
          continue;
        }
        noCloseTags.add(localTag);
      }
      i = nextI;
      continue;
    }

    const attrSlice = html.slice(
      afterName,
      isSelfClosing ? scan.end - 1 : scan.end,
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

    if (!strictSvg && isClosed && !isSelfClosing) {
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
    const rebuiltOpen = isClosed
      ? `<${tagName}${cleanedAttrs}${isSelfClosing ? "/>" : ">"}`
      : `<${tagName}${cleanedAttrs}`;

    if (localTag === "style" && isClosed) {
      const previewStyle = isPreviewStyleStartTag(attrSlice);
      if (isSelfClosing) {
        if (!previewStyle) out += rebuiltOpen;
        i = nextI;
        continue;
      }
      const styleMode: StyleCloseMode = strictSvg
        ? "xml"
        : inForeignXml
          ? "html-foreign"
          : "html-rawtext";
      const bodyStart = scan.end + 1;
      const closeMatch = findStyleCloseTag(html, bodyStart, tagName, styleMode);
      if (previewStyle) {
        i = closeMatch ? closeMatch.end : html.length;
        continue;
      }
      const body = html.slice(bodyStart, closeMatch?.start ?? html.length);
      const nextBody =
        options.stripExternalUrls || mdMode
          ? sanitizeStyleBody(body, styleMode)
          : body;
      if (nextBody !== null) {
        out += `${rebuiltOpen}${nextBody}${closeMatch ? closeMatch.normalized : ""}`;
      }
      i = closeMatch ? closeMatch.end : html.length;
      continue;
    }

    out += rebuiltOpen;
    i = nextI;
  }
  return out;
}
