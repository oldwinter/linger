import {
  EXTERNAL_URL_RE,
  decodeHtmlEntitiesBounded,
  decodeHtmlEntitiesForUriCheck,
  isBlockedUriValue,
  isSafeOfflineImageUrl,
  stripInvalidXmlChars,
  stripUnsafeCssUrls,
} from "./artifact-export-css-sanitize";

export { isSafeOfflineImageUrl, stripInvalidXmlChars, stripUnsafeCssUrls };

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.split(" "));

const WINDOWS_RESERVED_BASENAMES = wordSet(
  "CON PRN AUX NUL COM0 COM1 COM2 COM3 COM4 COM5 COM6 COM7 COM8 COM9 COM\u00B9 COM\u00B2 COM\u00B3 LPT0 LPT1 LPT2 LPT3 LPT4 LPT5 LPT6 LPT7 LPT8 LPT9 LPT\u00B9 LPT\u00B2 LPT\u00B3",
);
const FORBIDDEN_DOM_TAGS = wordSet(
  "script noscript iframe object embed applet frame frameset base template foreignobject animate animatecolor animatemotion animatetransform set mpath",
);
const FORBIDDEN_META_HTTP_EQUIV = wordSet("refresh location set-cookie");
const VALUED_STRIPPED_ATTRS = wordSet(
  "srcdoc srcset imagesrcset ping xml:base manifest archive codebase dynsrc lowsrc",
);
const BOOLEAN_STRIPPED_ATTRS = wordSet("attributionsrc browsingtopics");
const URI_ATTRS = wordSet(
  "href src xlink:href action formaction poster background data cite longdesc",
);
const CSS_URL_ATTRS = wordSet(
  "fill stroke filter clip-path mask marker-start marker-mid marker-end cursor shape-outside",
);
const RESOURCE_TAG_NAMES = wordSet("img image use feimage");

const LINGER_PREVIEW_CLASS_RE =
  /\.linger-(?:office-preview|preview-zoom|preview-bridge|preview-overlay)/iu;
const LINGER_PREVIEW_COMMENT_RE =
  /<!--\s*(?:linger|lingerx)[a-z0-9_-]*[\s\S]*?-->/giu;
const LINGER_PREVIEW_STYLE_RE =
  /<style\b[^>]*(?:data-linger-[a-z0-9_-]+|id=["'][^"']*linger[^"']*preview[^"']*["'])[^>]*>[\s\S]*?<\/style>/giu;
const MAX_SANITIZE_PASSES = 5;

/** Escapes text for XML element bodies and attribute values after removing invalid XML 1.0 characters. */
export function escapeXml(input: string): string {
  return stripInvalidXmlChars(input)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Produces a safe cross-platform export filename with the requested extension. */
export function sanitizeExportFilename(
  rawTitle: string,
  extension: string,
): string {
  const normalizedExt = extension.startsWith(".")
    ? extension.toLowerCase()
    : `.${extension.toLowerCase()}`;
  const leaf = rawTitle.replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
  const withoutKnownExt = leaf.replace(
    /\.(?:md|markdown|html?|txt|docx|pptx|pdf|png|svg|mmd|mermaid|csv|json|xml|ya?ml)$/iu,
    "",
  );
  const cleaned = [...withoutKnownExt]
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
    .join("")
    .replaceAll(/[<>:"/\\|?*]/gu, "_")
    .replace(/^[ .]+|[ .]+$/gu, "")
    .replaceAll(/\.{2,}/gu, "_")
    .replace(/^[ .]+|[ .]+$/gu, "")
    .slice(0, 120)
    .replace(/[ .]+$/gu, "");
  const baseStem = (cleaned.split(".")[0] ?? "")
    .trim()
    .replace(/[. ]+$/u, "")
    .toUpperCase();
  const safeStem =
    !cleaned || cleaned === "." || cleaned === ".."
      ? "artifact"
      : WINDOWS_RESERVED_BASENAMES.has(baseStem)
        ? `_${cleaned}`
        : cleaned;
  return `${safeStem}${normalizedExt}`;
}

interface HtmlSanitizeOptions {
  readonly stripExternalUrls: boolean;
  readonly strictSvg?: boolean;
  readonly markdownMode?: boolean;
}

const PREVIEW_CONTAINER_ATTRS =
  "data-linger-preview-overlay data-linger-preview-toolbar data-linger-preview-bridge data-linger-instrumentation".split(
    " ",
  );
const localNameOf = (rawLower: string): string =>
  rawLower.includes(":") ? rawLower.slice(rawLower.indexOf(":") + 1) : rawLower;
const isResourceUriAttr = (lower: string, localAttr: string): boolean =>
  lower === "src" ||
  lower === "poster" ||
  lower === "background" ||
  localAttr === "href";
const isValuedForbiddenAttr = (lower: string, localAttr: string): boolean =>
  VALUED_STRIPPED_ATTRS.has(lower) || VALUED_STRIPPED_ATTRS.has(localAttr);
const isBooleanForbiddenAttr = (lower: string, localAttr: string): boolean =>
  BOOLEAN_STRIPPED_ATTRS.has(lower) ||
  BOOLEAN_STRIPPED_ATTRS.has(localAttr) ||
  lower.startsWith("data-linger-") ||
  lower.startsWith("shadowroot");

function sanitizeDomTree(root: ParentNode, options: HtmlSanitizeOptions): void {
  for (const element of [...root.querySelectorAll("*")]) {
    if (!element.parentNode) continue;
    const tagLower = localNameOf(
      (element.localName || element.tagName).toLowerCase(),
    );
    if (FORBIDDEN_DOM_TAGS.has(tagLower)) {
      if (tagLower === "template" && "content" in element) {
        const content = (element as HTMLTemplateElement).content;
        if (content) sanitizeDomTree(content, options);
      }
      element.remove();
      continue;
    }
    const isForbiddenMeta =
      tagLower === "meta" &&
      FORBIDDEN_META_HTTP_EQUIV.has(
        decodeHtmlEntitiesForUriCheck(
          element.getAttribute("http-equiv") ?? "",
        ).toLowerCase(),
      );
    const isPreviewEl =
      PREVIEW_CONTAINER_ATTRS.some((attr) => element.hasAttribute(attr)) ||
      (tagLower === "style" &&
        (element.hasAttribute("data-linger-preview") ||
          element.hasAttribute("data-linger-bridge")));
    if (isForbiddenMeta || isPreviewEl) {
      element.remove();
      continue;
    }
    if (tagLower === "style") {
      const cssText = element.textContent ?? "";
      if (LINGER_PREVIEW_CLASS_RE.test(cssText)) {
        element.remove();
        continue;
      }
      if (options.stripExternalUrls)
        element.textContent = stripUnsafeCssUrls(cssText);
    }

    for (const attrName of element.getAttributeNames()) {
      const lower = attrName.toLowerCase();
      const localAttr = localNameOf(lower);
      const value = element.getAttribute(attrName) ?? "";
      if (
        lower.startsWith("on") ||
        isValuedForbiddenAttr(lower, localAttr) ||
        isBooleanForbiddenAttr(lower, localAttr)
      ) {
        element.removeAttribute(attrName);
      } else if (
        lower === "style" ||
        (options.stripExternalUrls && CSS_URL_ATTRS.has(lower))
      ) {
        const cleanedCss = stripUnsafeCssUrls(value).trim();
        if (!cleanedCss) element.removeAttribute(attrName);
        else if (cleanedCss !== value)
          element.setAttribute(attrName, cleanedCss);
      } else if (URI_ATTRS.has(lower) || localAttr === "href") {
        const isRes =
          isResourceUriAttr(lower, localAttr) ||
          RESOURCE_TAG_NAMES.has(tagLower);
        if (
          isBlockedUriValue(value, {
            allowHashOnly: Boolean(options.strictSvg && isRes),
            stripExternalUrls: options.stripExternalUrls,
          })
        )
          element.removeAttribute(attrName);
      } else if (lower === "class") {
        const kept = value
          .split(/\s+/u)
          .filter(
            (t) =>
              t.length > 0 &&
              !/^linger-(?:preview|office-preview|bridge|instrumentation)/iu.test(
                t,
              ),
          );
        if (kept.length === 0) element.removeAttribute("class");
        else if (kept.join(" ") !== value.trim())
          element.setAttribute("class", kept.join(" "));
      }
    }
    if (
      tagLower === "link" &&
      options.stripExternalUrls &&
      (EXTERNAL_URL_RE.test((element.getAttribute("href") ?? "").trim()) ||
        UNSAFE_LINK_REL_RE.test(element.getAttribute("rel") ?? ""))
    ) {
      element.remove();
    }
  }
}

const UNSAFE_LINK_REL_RE =
  /(?:preconnect|dns-prefetch|stylesheet|preload|prefetch|modulepreload)/iu;

const readTagAttrValue = (tagText: string, attrName: string): string => {
  const m = new RegExp(
    `(?:[\\s/]+)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+?)(?=\\s|\\/?>|$))`,
    "iu",
  ).exec(tagText);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
};

const isForbiddenMetaTag = (tagText: string): boolean => {
  const raw = readTagAttrValue(tagText, "http-equiv");
  return (
    raw.length > 0 &&
    FORBIDDEN_META_HTTP_EQUIV.has(
      decodeHtmlEntitiesForUriCheck(raw).toLowerCase(),
    )
  );
};

const isUnsafeLinkTag = (tagText: string): boolean =>
  EXTERNAL_URL_RE.test(
    decodeHtmlEntitiesForUriCheck(readTagAttrValue(tagText, "href")),
  ) || UNSAFE_LINK_REL_RE.test(readTagAttrValue(tagText, "rel"));

const escapeXmlStyleText = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

const skipWs = (input: string, start: number): number => {
  let i = start;
  while (i < input.length && isAsciiWhitespace(input[i]!)) i += 1;
  return i;
};

const AUTOLINK_AT_RE =
  /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iuy;
const NESTED_TAG_AT_RE =
  /<[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?(?:[\s/>]|$)/iuy;
const TAG_NAME_AT_RE =
  /([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)(?=$|[\s/>])/iuy;
const BLANK_LINE_AT_RE = /\r?\n[ \t]*\r?\n/uy;
const testAt = (re: RegExp, input: string, index: number): boolean => {
  re.lastIndex = index;
  return re.test(input);
};
const isBlankAt = (input: string, i: number): boolean =>
  (input[i] === "\n" || input[i] === "\r") &&
  testAt(BLANK_LINE_AT_RE, input, i);

function scanTagEnd(
  input: string,
  start: number,
  mode: "decl" | "raw-tag" | "tag",
  markdownMode = false,
): { readonly end: number; readonly closed: boolean } {
  let quote: '"' | "'" | null = null;
  let expectQuote = mode === "decl";
  for (let i = start; i < input.length; i += 1) {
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
    )
      return { end: i, closed: false };
  }
  return { end: input.length, closed: false };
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

function sanitizeStyleBody(cssBody: string, strictSvg: boolean): string | null {
  if (!strictSvg)
    return LINGER_PREVIEW_CLASS_RE.test(cssBody)
      ? null
      : stripUnsafeCssUrls(cssBody);
  const cdata = /^(\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*)$/u.exec(cssBody);
  if (cdata) {
    return LINGER_PREVIEW_CLASS_RE.test(cdata[2]!)
      ? null
      : `${cdata[1]!}${stripUnsafeCssUrls(cdata[2]!).replaceAll("]]>", "")}${cdata[3]!}`;
  }
  const decoded = decodeHtmlEntitiesBounded(cssBody, {
    preserveWhitespace: true,
  });
  return LINGER_PREVIEW_CLASS_RE.test(decoded)
    ? null
    : escapeXmlStyleText(stripUnsafeCssUrls(decoded));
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
      const decoded = decodeHtmlEntitiesBounded(rawValue, {
        preserveWhitespace: true,
      });
      const cleanedCss = stripUnsafeCssUrls(decoded).trim();
      if (!cleanedCss) replacement = null;
      else if (cleanedCss !== decoded || decoded !== rawValue)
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

type CodeSpan = readonly [number, number];
const spanEndAt = (spans: readonly CodeSpan[], pos: number): number =>
  spans.find(([s, e]) => pos > s && pos < e)?.[1] ?? -1;

function sanitizeTagsAndStyles(
  html: string,
  options: HtmlSanitizeOptions,
  codeSpans: readonly CodeSpan[] = [],
): string {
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

    const spanEnd = spanEndAt(codeSpans, lt);
    if (spanEnd !== -1) {
      copyTo(lt, spanEnd);
      continue;
    }

    const nextChar = html[lt + 1];
    if (html.startsWith("<!--", lt) || html.startsWith("<![CDATA[", lt)) {
      const isComment = html.startsWith("<!--", lt);
      const end = html.indexOf(
        isComment ? "-->" : "]]>",
        lt + (isComment ? 4 : 9),
      );
      copyTo(lt, end === -1 ? html.length : end + 3);
      continue;
    }
    if (nextChar === "!" || nextChar === "?" || nextChar === "/") {
      const scan = scanTagEnd(html, lt + 2, "decl");
      copyTo(lt, scan.closed ? scan.end + 1 : scan.end);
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
    const scanMode =
      localTag === "style" || localTag === "meta" || localTag === "link"
        ? "raw-tag"
        : "tag";
    const scan = scanTagEnd(
      html,
      afterName,
      scanMode,
      Boolean(options.markdownMode),
    );
    const isClosed = scan.closed;
    const nextI = isClosed ? scan.end + 1 : scan.end;
    const rawTag = html.slice(lt, nextI);

    if (
      (localTag === "meta" && isForbiddenMetaTag(rawTag)) ||
      (options.stripExternalUrls &&
        localTag === "link" &&
        isUnsafeLinkTag(rawTag))
    ) {
      i = nextI;
      continue;
    }

    const beforeSlash =
      isClosed && scan.end >= 2 ? html[scan.end - 2] : undefined;
    const isSelfClosing =
      isClosed &&
      html[scan.end - 1] === "/" &&
      (Boolean(options.strictSvg) ||
        scan.end - 1 === afterName ||
        beforeSlash === '"' ||
        beforeSlash === "'" ||
        (beforeSlash !== undefined && isAsciiWhitespace(beforeSlash)));

    const cleanedAttrs = sanitizeStartTagAttributes(
      html.slice(afterName, isSelfClosing ? scan.end - 1 : scan.end),
      options,
      isClosed,
    );
    const rebuiltOpen = isClosed
      ? `<${tagName}${cleanedAttrs}${isSelfClosing ? "/>" : ">"}`
      : `<${tagName}${cleanedAttrs}`;

    if (localTag === "style" && isClosed && !isSelfClosing) {
      const bodyStart = scan.end + 1;
      const closeRe = new RegExp(`</${tagName}\\s*>`, "giu");
      closeRe.lastIndex = bodyStart;
      const closeMatch = closeRe.exec(html);
      const body = html.slice(bodyStart, closeMatch?.index ?? html.length);
      const nextBody =
        options.stripExternalUrls || options.markdownMode
          ? sanitizeStyleBody(body, Boolean(options.strictSvg))
          : body;
      if (nextBody !== null)
        out += `${rebuiltOpen}${nextBody}${closeMatch ? closeMatch[0] : ""}`;
      i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }

    out += rebuiltOpen;
    i = nextI;
  }
  return out;
}

const FORBIDDEN_TAG_NAMES_SRC =
  "script|noscript|iframe|object|embed|applet|frame|frameset|base|template|foreignobject|animate|animatecolor|animatemotion|animatetransform|set|mpath";
const FORBIDDEN_SELF_CLOSING_TAG_RE = new RegExp(
  `<(?:[a-z][a-z0-9_-]*:)?(?:${FORBIDDEN_TAG_NAMES_SRC})(?:[\\s/](?:[^>"']|"[^"]*"|'[^']*')*)?\\/\\s*>`,
  "giu",
);
const FORBIDDEN_UNPAIRED_TAG_RE = new RegExp(
  `<\\/?(?:[a-z][a-z0-9_-]*:)?(?:${FORBIDDEN_TAG_NAMES_SRC})(?:[\\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>`,
  "giu",
);
const FORBIDDEN_UNCLOSED_TAG_SRC = `<\\/?(?:[a-z][a-z0-9_-]*:)?(?:${FORBIDDEN_TAG_NAMES_SRC})([ \\t/](?:[^>\\r\\n"']|"[^"\\r\\n]*"|'[^'\\r\\n]*')*(?:"[^"\\r\\n]*|'[^'\\r\\n]*)?)?(?=\\r?$|$)`;
const STARTS_WITH_ATTR_RE = /^[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iu;
const ATTR_PREFIX_RE =
  /^[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iu;

const countTicks = (s: string, i: number): number => {
  let j = i;
  while (j < s.length && s[j] === "`") j += 1;
  return j - i;
};

function findMatchingTicks(input: string, start: number, len: number): number {
  for (let k = start; k < input.length && !isBlankAt(input, k); ) {
    if (input[k] !== "`") {
      k += 1;
      continue;
    }
    const closeLen = countTicks(input, k);
    if (closeLen === len) return k + closeLen;
    k += closeLen;
  }
  return -1;
}

function findInlineCodeSpans(input: string): readonly CodeSpan[] {
  const spans: [number, number][] = [];
  const failed = new Set<number>();
  for (let i = 0; i < input.length; ) {
    if (isBlankAt(input, i)) {
      failed.clear();
      i += 1;
    } else if (input[i] === "<") {
      const cEnd = input.startsWith("<!--", i)
        ? input.indexOf("-->", i + 4)
        : -1;
      if (cEnd !== -1) {
        i = cEnd + 3;
        continue;
      }
      TAG_NAME_AT_RE.lastIndex = i + 1;
      const m = TAG_NAME_AT_RE.exec(input);
      const scan = m
        ? scanTagEnd(input, i + 1 + m[1]!.length, "tag", true)
        : null;
      i = scan?.closed ? scan.end + 1 : i + 1;
    } else if (input[i] === "`") {
      const len = countTicks(input, i);
      const bodyStart = i + len;
      const found = failed.has(len)
        ? -1
        : findMatchingTicks(input, bodyStart, len);
      if (found !== -1) spans.push([i, found]);
      else failed.add(len);
      i = found !== -1 ? found : bodyStart;
    } else i += 1;
  }
  return spans;
}

const getCodeSpans = (input: string, mdMode: boolean): readonly CodeSpan[] =>
  mdMode && input.includes("`") ? findInlineCodeSpans(input) : [];

function stripUnclosedForbiddenTags(
  input: string,
  markdownMode: boolean,
  spans: readonly CodeSpan[],
): string {
  const re = new RegExp(FORBIDDEN_UNCLOSED_TAG_SRC, "gimu");
  let out = "";
  let copied = 0;
  for (let match = re.exec(input); match !== null; match = re.exec(input)) {
    const offset = match.index;
    const spanEnd = spanEndAt(spans, offset);
    if (spanEnd !== -1) {
      re.lastIndex = spanEnd;
      continue;
    }
    const tail = match[1] ?? "";
    let p = offset - 1;
    while (p >= 0 && (input[p] === " " || input[p] === "\t")) p -= 1;
    const prev = p >= 0 ? input[p] : undefined;
    const operandPrev = prev !== undefined && /[A-Za-z0-9_)\]]/u.test(prev);
    const tagCtx =
      prev === undefined || prev === "\n" || prev === "\r" || prev === ">";
    const end = offset + match[0].length;
    const rest = input.slice(end);
    const strip =
      STARTS_WITH_ATTR_RE.test(tail) ||
      (!operandPrev && ATTR_PREFIX_RE.test(tail)) ||
      (tagCtx &&
        tail.trim().length === 0 &&
        (rest.trim().length === 0 || (!markdownMode && !rest.includes(">"))));
    if (!strip) {
      re.lastIndex = offset + 1;
      continue;
    }
    out += input.slice(copied, offset);
    copied = end;
  }
  return copied === 0 ? input : out + input.slice(copied);
}

const FORBIDDEN_TEMPLATE_RE =
  /<(?:[a-z][a-z0-9_-]*:)?template(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>(?:(?!<(?:[a-z][a-z0-9_-]*:)?template\b)[\s\S])*?<\/(?:[a-z][a-z0-9_-]*:)?template\s*>/giu;
const FORBIDDEN_PAIRED_RE =
  /<(?:[a-z][a-z0-9_-]*:)?(script|noscript|iframe|object|embed|applet|frame|frameset|foreignobject|animate|animatecolor|animatemotion|animatetransform|set|mpath)(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/(?:[a-z][a-z0-9_-]*:)?\1\s*>/giu;

function stripHtmlWithRegexFallback(
  html: string,
  options: HtmlSanitizeOptions,
): string {
  let cleaned = html;
  const mdMode = Boolean(options.markdownMode);
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const previous = cleaned;
    for (let p = 0; p < MAX_SANITIZE_PASSES; p += 1) {
      const before = cleaned;
      cleaned = cleaned
        .replace(LINGER_PREVIEW_COMMENT_RE, "")
        .replace(LINGER_PREVIEW_STYLE_RE, "")
        .replace(FORBIDDEN_SELF_CLOSING_TAG_RE, "")
        .replace(FORBIDDEN_TEMPLATE_RE, "")
        .replace(FORBIDDEN_PAIRED_RE, "");
      if (cleaned === before) break;
    }
    const afterUnpaired = cleaned.replace(FORBIDDEN_UNPAIRED_TAG_RE, "");
    const spans = getCodeSpans(afterUnpaired, mdMode);
    const afterUnclosed = stripUnclosedForbiddenTags(
      afterUnpaired,
      mdMode,
      spans,
    );
    cleaned = sanitizeTagsAndStyles(
      afterUnclosed,
      options,
      afterUnclosed === afterUnpaired
        ? spans
        : getCodeSpans(afterUnclosed, mdMode),
    );
    if (cleaned === previous) break;
  }
  return cleaned;
}

/** Strips active elements, preview instrumentation, event handlers, and external URLs from HTML. */
export function stripLingerPreviewScriptsFromHtml(
  rawHtml: string,
  options?: { readonly stripExternalUrls?: boolean },
): string {
  const stripExternalUrls = options?.stripExternalUrls ?? true;
  if (!rawHtml) return "";
  const preCleaned = stripInvalidXmlChars(rawHtml).replace(
    LINGER_PREVIEW_COMMENT_RE,
    "",
  );
  if (typeof DOMParser !== "undefined") {
    try {
      const isFull = /<!doctype|<html\b|<head\b|<body\b/iu.test(preCleaned);
      const doc = new DOMParser().parseFromString(
        isFull ? preCleaned : `<body>${preCleaned}</body>`,
        "text/html",
      );
      sanitizeDomTree(doc, { stripExternalUrls });
      const serialized = isFull
        ? `<!doctype html>\n${doc.documentElement.outerHTML}`
        : doc.body.innerHTML;
      return stripHtmlWithRegexFallback(serialized, {
        stripExternalUrls,
      }).trim();
    } catch {
      // Fall through to pure-string sanitizer.
    }
  }
  return stripHtmlWithRegexFallback(preCleaned, { stripExternalUrls }).trim();
}

/** Sanitizes SVG markup for 100% offline export. */
export function sanitizeSvgForOfflineExport(rawSvg: string): string {
  if (!rawSvg) return "";
  const preCleaned = stripInvalidXmlChars(rawSvg);
  const svgOpts: HtmlSanitizeOptions = {
    strictSvg: true,
    stripExternalUrls: true,
  };
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(preCleaned, "image/svg+xml");
      if (!doc.querySelector("parsererror")) {
        sanitizeDomTree(doc, svgOpts);
        return stripHtmlWithRegexFallback(
          new XMLSerializer().serializeToString(doc.documentElement),
          svgOpts,
        ).trim();
      }
    } catch {
      // Fall through to pure-string sanitizer.
    }
  }
  return stripHtmlWithRegexFallback(preCleaned, svgOpts).trim();
}

function stripDangerousMarkdownLinks(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const isImage = line[i] === "!" && line[i + 1] === "[";
    const bracketStart = isImage ? i + 1 : line[i] === "[" ? i : -1;
    const bracketEnd =
      bracketStart !== -1 ? line.indexOf("]", bracketStart + 1) : -1;
    if (bracketEnd !== -1 && line[bracketEnd + 1] === "(") {
      let depth = 1;
      let j = bracketEnd + 2;
      while (j < line.length && depth > 0) {
        if (line[j] === "(") depth += 1;
        else if (line[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const target = line
          .slice(bracketEnd + 2, j - 1)
          .trim()
          .replace(/\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/u, "")
          .trim()
          .replace(/^<|>$/gu, "")
          .trim();
        const blocked =
          isBlockedUriValue(target, { stripExternalUrls: false }) ||
          (isImage && isBlockedUriValue(target, { stripExternalUrls: true }));
        out += blocked
          ? line.slice(bracketStart + 1, bracketEnd)
          : line.slice(i, j);
        i = j;
        continue;
      }
    }
    out += line[i]!;
    i += 1;
  }
  return out
    .replace(/<([^<>\s]+)>/gu, (full, inner: string) =>
      isBlockedUriValue(inner, { stripExternalUrls: false }) ? "" : full,
    )
    .replace(
      /^(\s*\[[^\]]+\]:\s*)<?([^\s>]+)>?.*$/gmu,
      (full, _prefix: string, target: string) =>
        isBlockedUriValue(target, { stripExternalUrls: false }) ? "" : full,
    );
}

/** Strips active HTML, dangerous Markdown URLs, external CSS URLs, and preview hooks outside fenced code blocks. */
export function stripLingerPreviewScriptsFromMarkdown(
  rawMarkdown: string,
): string {
  if (!rawMarkdown) return "";
  const lines = stripInvalidXmlChars(rawMarkdown)
    .replace(/\r\n?/gu, "\n")
    .split("\n");
  const segments: string[] = [];
  let prose: string[] = [];
  const flush = () => {
    if (prose.length === 0) return;
    const stripped = stripHtmlWithRegexFallback(prose.join("\n"), {
      markdownMode: true,
      stripExternalUrls: false,
    });
    prose = [];
    segments.push(
      stripped.split("\n").map(stripDangerousMarkdownLinks).join("\n"),
    );
  };
  for (let idx = 0; idx < lines.length; ) {
    const line = lines[idx]!;
    const fence = /^(`{3,}|~{3,})/u.exec(line.trim());
    if (fence) {
      flush();
      const closeRe = new RegExp(
        `^${fence[1]![0]!}{${fence[1]!.length},}\\s*$`,
        "u",
      );
      const codeLines: string[] = [line];
      for (idx += 1; idx < lines.length; idx += 1) {
        const candidate = lines[idx]!;
        codeLines.push(candidate);
        if (closeRe.test(candidate.trim())) {
          idx += 1;
          break;
        }
      }
      segments.push(codeLines.join("\n"));
    } else {
      prose.push(line);
      idx += 1;
    }
  }
  flush();
  return segments
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Converts sanitized HTML to readable Markdown without external network access. */
export function sanitizedHtmlToMarkdown(rawHtml: string): string {
  const cleanHtml = stripLingerPreviewScriptsFromHtml(rawHtml, {
    stripExternalUrls: true,
  });
  if (!cleanHtml) return "";
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(cleanHtml, "text/html");
      const chunks: string[] = [];
      const push = (s: string) => {
        if (s) chunks.push(s);
      };
      const renderInline = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE)
          return (node.textContent ?? "").replace(/\s+/gu, " ");
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        const el = node as Element;
        const tag = el.tagName.toLowerCase();
        const inner = [...el.childNodes].map(renderInline).join("");
        const t = inner.trim();
        if (tag === "strong" || tag === "b") return t ? `**${t}**` : "";
        if (tag === "em" || tag === "i") return t ? `*${t}*` : "";
        if (tag === "code") return t ? `\`${t}\`` : "";
        if (tag === "br") return "\n";
        if (tag === "a") {
          const href = (el.getAttribute("href") ?? "").trim();
          return href && !isBlockedUriValue(href, { stripExternalUrls: false })
            ? `[${t || href}](${href})`
            : inner;
        }
        return inner;
      };
      const walkBlock = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE)
          return push((node.textContent ?? "").trim());
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const el = node as Element;
        const tag = el.tagName.toLowerCase();
        const inline = () => renderInline(el).trim();
        if (/^h[1-6]$/u.test(tag)) {
          const t = inline();
          if (t) push(`${"#".repeat(Number(tag.slice(1)))} ${t}`);
        } else if (tag === "p") push(inline());
        else if (tag === "pre") {
          const c = (el.textContent ?? "").replace(/\n+$/u, "");
          if (c) push(`\`\`\`\n${c}\n\`\`\``);
        } else if (tag === "blockquote") {
          const t = inline();
          if (t)
            push(
              t
                .split("\n")
                .map((l) => `> ${l}`)
                .join("\n"),
            );
        } else if (tag === "ul" || tag === "ol") {
          const items = [...el.children].filter(
            (c) => c.tagName.toLowerCase() === "li",
          );
          if (items.length > 0)
            push(
              items
                .map((it, idx) =>
                  tag === "ol"
                    ? `${idx + 1}. ${renderInline(it).trim()}`
                    : `- ${renderInline(it).trim()}`,
                )
                .join("\n"),
            );
        } else if (tag === "table") {
          const rows = [...el.querySelectorAll("tr")].map((tr) =>
            [...tr.querySelectorAll("th,td")].map((c) =>
              renderInline(c).trim().replaceAll("|", "\\|"),
            ),
          );
          if (rows.length > 0) {
            const [header, ...body] = rows;
            push(
              [
                `| ${header!.join(" | ")} |`,
                `| ${header!.map(() => "---").join(" | ")} |`,
                ...body.map((r) => `| ${r.join(" | ")} |`),
              ].join("\n"),
            );
          }
        } else if (tag === "hr") push("---");
        else for (const child of el.childNodes) walkBlock(child);
      };
      for (const child of doc.body.childNodes) walkBlock(child);
      if (chunks.length > 0) return chunks.join("\n\n").trim();
    } catch {
      // Fall through to plain text extraction.
    }
  }
  return cleanHtml
    .replace(/<[^>]+>/gu, " ")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}
