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

const WINDOWS_RESERVED_BASENAMES = new Set(
  "CON PRN AUX NUL COM0 COM1 COM2 COM3 COM4 COM5 COM6 COM7 COM8 COM9 COM\u00B9 COM\u00B2 COM\u00B3 LPT0 LPT1 LPT2 LPT3 LPT4 LPT5 LPT6 LPT7 LPT8 LPT9 LPT\u00B9 LPT\u00B2 LPT\u00B3".split(
    " ",
  ),
);

const FORBIDDEN_DOM_TAGS = new Set(
  "script noscript iframe object embed applet frame frameset base template foreignobject animate animatecolor animatemotion animatetransform set mpath".split(
    " ",
  ),
);

const FORBIDDEN_META_HTTP_EQUIV = new Set([
  "refresh",
  "location",
  "set-cookie",
]);

const UNCONDITIONALLY_STRIPPED_ATTRS = new Set(
  "srcdoc srcset imagesrcset ping attributionsrc browsingtopics xml:base manifest archive codebase dynsrc lowsrc".split(
    " ",
  ),
);

const URI_ATTRS = new Set(
  "href src xlink:href action formaction poster background data cite longdesc".split(
    " ",
  ),
);

const CSS_URL_ATTRS = new Set(
  "fill stroke filter clip-path mask marker-start marker-mid marker-end cursor shape-outside".split(
    " ",
  ),
);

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

/**
 * Produces a safe, cross-platform download filename with the requested
 * extension, blocking path traversal, control chars, and Windows reserved names.
 */
export function sanitizeExportFilename(
  rawTitle: string,
  extension: string,
): string {
  const normalizedExt = extension.startsWith(".")
    ? extension.toLowerCase()
    : `.${extension.toLowerCase()}`;
  const leaf = rawTitle.replaceAll("\\", "/").split("/").pop()?.trim() ?? "";

  // Strip an existing common artifact extension so `report.md` -> `report.docx`.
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

    if (tagLower === "meta") {
      const httpEquiv = decodeHtmlEntitiesForUriCheck(
        element.getAttribute("http-equiv") ?? "",
      ).toLowerCase();
      if (FORBIDDEN_META_HTTP_EQUIV.has(httpEquiv)) {
        element.remove();
        continue;
      }
    }

    if (
      PREVIEW_CONTAINER_ATTRS.some((attr) => element.hasAttribute(attr)) ||
      (tagLower === "style" &&
        (element.hasAttribute("data-linger-preview") ||
          element.hasAttribute("data-linger-bridge")))
    ) {
      element.remove();
      continue;
    }

    if (tagLower === "style") {
      const cssText = element.textContent ?? "";
      if (LINGER_PREVIEW_CLASS_RE.test(cssText)) {
        element.remove();
        continue;
      }
      if (options.stripExternalUrls) {
        element.textContent = stripUnsafeCssUrls(cssText);
      }
    }

    for (const attrName of element.getAttributeNames()) {
      const lower = attrName.toLowerCase();
      const localAttr = localNameOf(lower);
      const value = element.getAttribute(attrName) ?? "";

      if (
        lower.startsWith("on") ||
        lower.startsWith("data-linger-") ||
        lower.startsWith("shadowroot") ||
        UNCONDITIONALLY_STRIPPED_ATTRS.has(lower) ||
        UNCONDITIONALLY_STRIPPED_ATTRS.has(localAttr)
      ) {
        element.removeAttribute(attrName);
        continue;
      }

      if (
        lower === "style" ||
        (options.stripExternalUrls && CSS_URL_ATTRS.has(lower))
      ) {
        const cleanedCss = stripUnsafeCssUrls(value).trim();
        if (!cleanedCss) element.removeAttribute(attrName);
        else if (cleanedCss !== value)
          element.setAttribute(attrName, cleanedCss);
        continue;
      }

      if (URI_ATTRS.has(lower) || localAttr === "href") {
        const isResourceRef =
          isResourceUriAttr(lower, localAttr) ||
          tagLower === "img" ||
          tagLower === "image" ||
          tagLower === "use" ||
          tagLower === "feimage";
        if (
          isBlockedUriValue(value, {
            allowHashOnly: Boolean(options.strictSvg && isResourceRef),
            stripExternalUrls: options.stripExternalUrls,
          })
        ) {
          element.removeAttribute(attrName);
          continue;
        }
      }

      if (lower === "class") {
        const keptClasses = value
          .split(/\s+/u)
          .filter(
            (token) =>
              token.length > 0 &&
              !/^linger-(?:preview|office-preview|bridge|instrumentation)/iu.test(
                token,
              ),
          );
        if (keptClasses.length === 0) {
          element.removeAttribute("class");
        } else if (keptClasses.join(" ") !== value.trim()) {
          element.setAttribute("class", keptClasses.join(" "));
        }
      }
    }

    // Remove remote stylesheets/preload links to guarantee 100% offline export.
    if (tagLower === "link" && options.stripExternalUrls) {
      const rel = element.getAttribute("rel") ?? "";
      const href = (element.getAttribute("href") ?? "").trim();
      if (EXTERNAL_URL_RE.test(href) || UNSAFE_LINK_REL_RE.test(rel)) {
        element.remove();
      }
    }
  }
}

const UNSAFE_LINK_REL_RE =
  /(?:preconnect|dns-prefetch|stylesheet|preload|prefetch|modulepreload)/iu;

function readTagAttrValue(tagText: string, attrName: string): string {
  const re = new RegExp(
    `(?:[\\s/]+)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+?)(?=\\s|\\/?>|$))`,
    "iu",
  );
  const match = re.exec(tagText);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function isForbiddenMetaTag(tagText: string): boolean {
  const raw = readTagAttrValue(tagText, "http-equiv");
  return (
    raw.length > 0 &&
    FORBIDDEN_META_HTTP_EQUIV.has(
      decodeHtmlEntitiesForUriCheck(raw).toLowerCase(),
    )
  );
}

function isUnsafeLinkTag(tagText: string): boolean {
  const href = decodeHtmlEntitiesForUriCheck(readTagAttrValue(tagText, "href"));
  return (
    EXTERNAL_URL_RE.test(href) ||
    UNSAFE_LINK_REL_RE.test(readTagAttrValue(tagText, "rel"))
  );
}

const escapeXmlStyleText = (cssText: string): string =>
  cssText
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

function skipWs(input: string, start: number): number {
  let i = start;
  while (i < input.length && isAsciiWhitespace(input[i]!)) i += 1;
  return i;
}

function findStartTagEnd(input: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function sanitizeStyleBody(cssBody: string, strictSvg: boolean): string | null {
  if (!strictSvg) {
    return LINGER_PREVIEW_CLASS_RE.test(cssBody)
      ? null
      : stripUnsafeCssUrls(cssBody);
  }
  const cdataMatch = /^(\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*)$/u.exec(cssBody);
  if (cdataMatch) {
    const inner = cdataMatch[2]!;
    if (LINGER_PREVIEW_CLASS_RE.test(inner)) return null;
    return `${cdataMatch[1]!}${stripUnsafeCssUrls(inner).replaceAll("]]>", "")}${cdataMatch[3]!}`;
  }
  const decoded = decodeHtmlEntitiesBounded(cssBody, {
    preserveWhitespace: true,
  });
  if (LINGER_PREVIEW_CLASS_RE.test(decoded)) return null;
  return escapeXmlStyleText(stripUnsafeCssUrls(decoded));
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
    if (!rest) return out;
    return out + (isAsciiWhitespace(rest[0]!) ? rest : ` ${rest}`);
  }
  if (
    out.length > 0 &&
    !isAsciiWhitespace(out[out.length - 1]!) &&
    !isAsciiWhitespace(span[0]!)
  ) {
    return `${out} ${span}`;
  }
  return out + span;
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

    let j = skipWs(attrSlice, i);
    let hasValue = false;
    let rawValue = "";
    let attrEnd = i;
    if (j < attrSlice.length && attrSlice[j] === "=") {
      hasValue = true;
      j = skipWs(attrSlice, j + 1);
      const ch = attrSlice[j];
      if (ch === '"' || ch === "'") {
        const closeQuote = attrSlice.indexOf(ch, j + 1);
        rawValue =
          closeQuote === -1
            ? attrSlice.slice(j + 1)
            : attrSlice.slice(j + 1, closeQuote);
        attrEnd = closeQuote === -1 ? attrSlice.length : closeQuote + 1;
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
    const isForbiddenAttr =
      UNCONDITIONALLY_STRIPPED_ATTRS.has(lower) ||
      UNCONDITIONALLY_STRIPPED_ATTRS.has(localAttr);
    let replacement: string | null | undefined;

    if (
      ((lower.startsWith("on") || isForbiddenAttr) && (isClosed || hasValue)) ||
      lower.startsWith("data-linger-") ||
      lower.startsWith("shadowroot")
    ) {
      replacement = null;
    } else if (hasValue && (URI_ATTRS.has(lower) || localAttr === "href")) {
      if (
        isBlockedUriValue(rawValue, {
          allowHashOnly: Boolean(
            options.strictSvg && isResourceUriAttr(lower, localAttr),
          ),
          stripExternalUrls: options.stripExternalUrls,
        })
      ) {
        replacement = null;
      }
    } else if (
      hasValue &&
      (lower === "style" ||
        (options.stripExternalUrls && CSS_URL_ATTRS.has(lower)))
    ) {
      const decoded = decodeHtmlEntitiesBounded(rawValue, {
        preserveWhitespace: true,
      });
      const cleanedCss = stripUnsafeCssUrls(decoded).trim();
      if (!cleanedCss) {
        replacement = null;
      } else if (cleanedCss !== decoded || decoded !== rawValue) {
        replacement = `${name}="${escapeXmlStyleText(cleanedCss).replaceAll('"', "&quot;")}"`;
      }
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

function sanitizeTagsAndStyles(
  html: string,
  options: HtmlSanitizeOptions,
): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    // Preserve HTML comments, CDATA, processing instructions, DOCTYPE, and closing tags.
    const nextChar = html[lt + 1];
    if (html.startsWith("<!--", lt) || html.startsWith("<![CDATA[", lt)) {
      const isComment = html.startsWith("<!--", lt);
      const end = html.indexOf(
        isComment ? "-->" : "]]>",
        lt + (isComment ? 4 : 9),
      );
      const next = end === -1 ? html.length : end + 3;
      out += html.slice(lt, next);
      i = next;
      continue;
    }
    if (nextChar === "!" || nextChar === "?" || nextChar === "/") {
      const end = findStartTagEnd(html, lt + 2);
      const next = end === -1 ? html.length : end + 1;
      out += html.slice(lt, next);
      i = next;
      continue;
    }

    // Require valid HTML or QName tag syntax so autolinks like `<https://...>` are not treated as tags.
    const nameMatch = /^([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)/iu.exec(
      html.slice(lt + 1),
    );
    if (!nameMatch) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[1]!;
    const afterName = lt + 1 + tagName.length;
    const boundaryChar = html[afterName];
    if (
      boundaryChar !== undefined &&
      boundaryChar !== ">" &&
      boundaryChar !== "/" &&
      !isAsciiWhitespace(boundaryChar)
    ) {
      out += "<";
      i = lt + 1;
      continue;
    }

    const tagEnd = findStartTagEnd(html, afterName);
    const isClosed = tagEnd !== -1;
    const rawTag = isClosed ? html.slice(lt, tagEnd + 1) : html.slice(lt);
    const localTag = localNameOf(tagName.toLowerCase());

    if (
      (localTag === "meta" && isForbiddenMetaTag(rawTag)) ||
      (options.stripExternalUrls &&
        localTag === "link" &&
        isUnsafeLinkTag(rawTag))
    ) {
      i = isClosed ? tagEnd + 1 : html.length;
      continue;
    }

    const prevBeforeClose = isClosed ? html[tagEnd - 1] : undefined;
    const beforeSlash = isClosed && tagEnd >= 2 ? html[tagEnd - 2] : undefined;
    const isSelfClosing =
      isClosed &&
      prevBeforeClose === "/" &&
      (Boolean(options.strictSvg) ||
        tagEnd - 1 === afterName ||
        beforeSlash === '"' ||
        beforeSlash === "'" ||
        (beforeSlash !== undefined && isAsciiWhitespace(beforeSlash)));

    const attrEnd = isClosed
      ? isSelfClosing
        ? tagEnd - 1
        : tagEnd
      : html.length;
    const cleanedAttrs = sanitizeStartTagAttributes(
      html.slice(afterName, attrEnd),
      options,
      isClosed,
    );
    const rebuiltOpen = isClosed
      ? `<${tagName}${cleanedAttrs}${isSelfClosing ? "/>" : ">"}`
      : `<${tagName}${cleanedAttrs}`;

    if (localTag === "style" && isClosed && !isSelfClosing) {
      const bodyStart = tagEnd + 1;
      const closeRe = new RegExp(`</${tagName}\\s*>`, "giu");
      closeRe.lastIndex = bodyStart;
      const closeMatch = closeRe.exec(html);
      const body = html.slice(bodyStart, closeMatch?.index ?? html.length);
      const nextBody = options.stripExternalUrls
        ? sanitizeStyleBody(body, Boolean(options.strictSvg))
        : body;
      if (nextBody !== null) {
        out += `${rebuiltOpen}${nextBody}${closeMatch ? closeMatch[0] : ""}`;
      }
      i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }

    out += rebuiltOpen;
    i = isClosed ? tagEnd + 1 : html.length;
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
const FORBIDDEN_UNCLOSED_TAG_RE = new RegExp(
  `<\\/?(?:[a-z][a-z0-9_-]*:)?(?:${FORBIDDEN_TAG_NAMES_SRC})\\b(?:[^>\\n"']|"[^"\\n]*"|'[^'\\n]*')*$`,
  "gmu",
);

function stripHtmlWithRegexFallback(
  html: string,
  options: HtmlSanitizeOptions,
): string {
  let cleaned = html;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const previous = cleaned;
    // Strip self-closing forbidden tags before paired tags so `<mpath/>...<mpath></mpath>`
    // cannot consume sibling markup, then strip paired active elements to a fixpoint.
    for (
      let pairedPass = 0;
      pairedPass < MAX_SANITIZE_PASSES;
      pairedPass += 1
    ) {
      const beforePaired = cleaned;
      cleaned = cleaned
        .replace(LINGER_PREVIEW_COMMENT_RE, "")
        .replace(LINGER_PREVIEW_STYLE_RE, "")
        .replace(FORBIDDEN_SELF_CLOSING_TAG_RE, "")
        .replace(
          /<(?:[a-z][a-z0-9_-]*:)?template(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>(?:(?!<(?:[a-z][a-z0-9_-]*:)?template\b)[\s\S])*?<\/(?:[a-z][a-z0-9_-]*:)?template\s*>/giu,
          "",
        )
        .replace(
          /<(?:[a-z][a-z0-9_-]*:)?(iframe|object|embed|applet|frame|frameset|foreignobject)(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/(?:[a-z][a-z0-9_-]*:)?\1\s*>/giu,
          "",
        )
        .replace(
          /<(?:[a-z][a-z0-9_-]*:)?(script|noscript|animate|animatecolor|animatemotion|animatetransform|set|mpath)(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/(?:[a-z][a-z0-9_-]*:)?\1\s*>/giu,
          "",
        );
      if (cleaned === beforePaired) break;
    }

    cleaned = sanitizeTagsAndStyles(
      cleaned
        .replace(FORBIDDEN_UNPAIRED_TAG_RE, "")
        .replace(FORBIDDEN_UNCLOSED_TAG_RE, ""),
      options,
    );

    if (cleaned === previous) break;
  }
  return cleaned;
}

/**
 * Strips ALL LingerX preview bridge `<script>` tags, generic `<script>`/`<iframe>`
 * tags, injected instrumentation helpers, inline event handlers, external CSS
 * `url(...)`, and internal `data-linger-*` attributes from HTML/document exports
 * BEFORE generating `.md`, `.docx`, `.pptx`, `.pdf`, or `.png`.
 */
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
      const isFullDocument = /<!doctype|<html\b|<head\b|<body\b/iu.test(
        preCleaned,
      );
      const parser = new DOMParser();
      const doc = parser.parseFromString(
        isFullDocument ? preCleaned : `<body>${preCleaned}</body>`,
        "text/html",
      );
      sanitizeDomTree(doc, { stripExternalUrls });
      const serialized = isFullDocument
        ? `<!doctype html>\n${doc.documentElement.outerHTML}`
        : doc.body.innerHTML;
      // Second-pass regex guard guarantees zero surviving <script>, <iframe>, on*, or data-linger-* tokens.
      return stripHtmlWithRegexFallback(serialized, {
        stripExternalUrls,
      }).trim();
    } catch {
      // Fall through to pure-string sanitizer.
    }
  }

  return stripHtmlWithRegexFallback(preCleaned, { stripExternalUrls }).trim();
}

/**
 * Sanitizes SVG markup for 100% offline raster/PNG export: strips all scripts,
 * event handlers, `data-linger-*` attributes, external image/use/href URLs, and
 * external CSS `url(...)` references.
 */
export function sanitizeSvgForOfflineExport(rawSvg: string): string {
  if (!rawSvg) return "";
  const preCleaned = stripInvalidXmlChars(rawSvg);
  if (typeof DOMParser !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(preCleaned, "image/svg+xml");
      if (!doc.querySelector("parsererror")) {
        sanitizeDomTree(doc, { strictSvg: true, stripExternalUrls: true });
        const serialized = new XMLSerializer().serializeToString(
          doc.documentElement,
        );
        return stripHtmlWithRegexFallback(serialized, {
          strictSvg: true,
          stripExternalUrls: true,
        }).trim();
      }
    } catch {
      // Fall through to HTML/regex sanitizer.
    }
  }
  return stripHtmlWithRegexFallback(preCleaned, {
    strictSvg: true,
    stripExternalUrls: true,
  }).trim();
}

function stripDangerousMarkdownLinks(line: string): string {
  // Neutralize `[label](javascript:alert(1))`, `![alt](vbscript:...)`,
  // `[label](<data:text/html,...>)`, and reference definitions `[id]: ...`
  // with balanced parenthesis matching so nested calls leave zero residue.
  let out = "";
  let i = 0;
  while (i < line.length) {
    const isImage = line[i] === "!" && line[i + 1] === "[";
    const bracketStart = isImage ? i + 1 : line[i] === "[" ? i : -1;
    if (bracketStart !== -1) {
      const bracketEnd = line.indexOf("]", bracketStart + 1);
      if (bracketEnd !== -1 && line[bracketEnd + 1] === "(") {
        const label = line.slice(bracketStart + 1, bracketEnd);
        let depth = 1;
        let j = bracketEnd + 2;
        while (j < line.length && depth > 0) {
          const ch = line[j];
          if (ch === "(") depth += 1;
          else if (ch === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const rawTarget = line
            .slice(bracketEnd + 2, j - 1)
            .trim()
            .replace(/\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/u, "")
            .trim()
            .replace(/^<|>$/gu, "")
            .trim();
          const target = rawTarget;
          if (
            isBlockedUriValue(target, { stripExternalUrls: false }) ||
            (isImage && isBlockedUriValue(target, { stripExternalUrls: true }))
          ) {
            out += label;
          } else {
            out += line.slice(i, j);
          }
          i = j;
          continue;
        }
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

/**
 * Strips ALL `<script>`, `<iframe>`, `srcdoc`, inline `on*` event handlers,
 * `javascript:`/`vbscript:`/`data:text/html` HTML and Markdown URLs, external
 * CSS `url(...)`, and internal `data-linger-*` annotations from Markdown source
 * outside fenced code blocks before exporting `.md` or Markdown-derived formats.
 */
export function stripLingerPreviewScriptsFromMarkdown(
  rawMarkdown: string,
): string {
  if (!rawMarkdown) return "";
  const normalized = stripInvalidXmlChars(rawMarkdown)
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n");
  const lines = normalized.split("\n");
  const outputSegments: string[] = [];
  let proseBuffer: string[] = [];

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    const rawProse = proseBuffer.join("\n");
    proseBuffer = [];
    const strippedHtml = stripHtmlWithRegexFallback(rawProse, {
      stripExternalUrls: false,
    });
    const cleanedProse = strippedHtml
      .split("\n")
      .map(stripDangerousMarkdownLinks)
      .join("\n");
    outputSegments.push(cleanedProse);
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fenceMatch) {
      flushProse();
      const marker = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^${marker}{${fenceLen},}\\s*$`, "u");
      const codeBlockLines: string[] = [line];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index]!;
        codeBlockLines.push(candidate);
        index += 1;
        if (closeRe.test(candidate.trim())) {
          break;
        }
      }
      outputSegments.push(codeBlockLines.join("\n"));
      continue;
    }
    proseBuffer.push(line);
    index += 1;
  }
  flushProse();

  return outputSegments
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Converts sanitized HTML to clean, readable Markdown for `.md` export of HTML
 * artifacts without external network access.
 */
export function sanitizedHtmlToMarkdown(rawHtml: string): string {
  const cleanHtml = stripLingerPreviewScriptsFromHtml(rawHtml, {
    stripExternalUrls: true,
  });
  if (!cleanHtml) return "";

  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(cleanHtml, "text/html");
      const chunks: string[] = [];

      const renderInline = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) {
          return (node.textContent ?? "").replace(/\s+/gu, " ");
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
          return "";
        }
        const el = node as Element;
        const tag = el.tagName.toLowerCase();
        const inner = [...el.childNodes].map(renderInline).join("");
        if (tag === "strong" || tag === "b")
          return inner.trim() ? `**${inner.trim()}**` : "";
        if (tag === "em" || tag === "i")
          return inner.trim() ? `*${inner.trim()}*` : "";
        if (tag === "code") return inner.trim() ? `\`${inner.trim()}\`` : "";
        if (tag === "br") return "\n";
        if (tag === "a") {
          const href = (el.getAttribute("href") ?? "").trim();
          return href && !isBlockedUriValue(href, { stripExternalUrls: false })
            ? `[${inner.trim() || href}](${href})`
            : inner;
        }
        return inner;
      };

      const walkBlock = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = (node.textContent ?? "").trim();
          if (text) chunks.push(text);
          return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const el = node as Element;
        const tag = el.tagName.toLowerCase();
        if (/^h[1-6]$/u.test(tag)) {
          const level = Number(tag.slice(1));
          const text = renderInline(el).trim();
          if (text) chunks.push(`${"#".repeat(level)} ${text}`);
          return;
        }
        if (tag === "p") {
          const text = renderInline(el).trim();
          if (text) chunks.push(text);
          return;
        }
        if (tag === "pre") {
          const code = (el.textContent ?? "").replace(/\n+$/u, "");
          if (code) chunks.push(`\`\`\`\n${code}\n\`\`\``);
          return;
        }
        if (tag === "blockquote") {
          const text = renderInline(el).trim();
          if (text) {
            chunks.push(
              text
                .split("\n")
                .map((line) => `> ${line}`)
                .join("\n"),
            );
          }
          return;
        }
        if (tag === "ul" || tag === "ol") {
          const items = [...el.children].filter(
            (child) => child.tagName.toLowerCase() === "li",
          );
          if (items.length > 0) {
            chunks.push(
              items
                .map((item, idx) =>
                  tag === "ol"
                    ? `${idx + 1}. ${renderInline(item).trim()}`
                    : `- ${renderInline(item).trim()}`,
                )
                .join("\n"),
            );
          }
          return;
        }
        if (tag === "table") {
          const rows = [...el.querySelectorAll("tr")].map((tr) =>
            [...tr.querySelectorAll("th,td")].map((cell) =>
              renderInline(cell).trim().replaceAll("|", "\\|"),
            ),
          );
          if (rows.length > 0) {
            const header = rows[0]!;
            const separator = header.map(() => "---");
            const body = rows.slice(1);
            chunks.push(
              [
                `| ${header.join(" | ")} |`,
                `| ${separator.join(" | ")} |`,
                ...body.map((row) => `| ${row.join(" | ")} |`),
              ].join("\n"),
            );
          }
          return;
        }
        if (tag === "hr") {
          chunks.push("---");
          return;
        }
        for (const child of el.childNodes) {
          walkBlock(child);
        }
      };

      for (const child of doc.body.childNodes) {
        walkBlock(child);
      }

      const combined = chunks.join("\n\n").trim();
      if (combined) return combined;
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
