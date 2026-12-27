const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const DANGEROUS_URI_SCHEME_RE =
  /^(?:javascript|vbscript|livescript|file|ftp):/iu;
const DATA_URI_SCHEME_RE = /^data:/iu;
const EXTERNAL_URL_RE = /^(?:https?:|\/\/)/iu;
const SAFE_OFFLINE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/iu;

const HTML_NAMED_URI_ENTITIES: Readonly<Record<string, string>> = {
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

const LINGER_PREVIEW_COMMENT_RE =
  /<!--\s*(?:linger|lingerx)[a-z0-9_-]*[\s\S]*?-->/giu;

const LINGER_PREVIEW_STYLE_RE =
  /<style\b[^>]*(?:data-linger-[a-z0-9_-]+|id=["'][^"']*linger[^"']*preview[^"']*["'])[^>]*>[\s\S]*?<\/style>/giu;

const CSS_UNSAFE_URL_RE =
  /url\s*\(\s*(?:["']?\s*(?!(?:#|data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,))[^)"']*(?:["']?))\s*\)/giu;
const CSS_IMPORT_RE = /@import\b[^;]*(?:;|$)/giu;
const CSS_EXPRESSION_RE = /expression\s*\([^)]*\)/giu;

const MAX_SANITIZE_PASSES = 5;

function isValidXml10CodePoint(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

/** Strips characters forbidden in XML 1.0 documents (OOXML .docx / .pptx). */
export function stripInvalidXmlChars(input: string): string {
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isValidXml10CodePoint(cp)) {
      out += ch;
    }
  }
  return out;
}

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
 * Returns true only for strictly local, offline-safe image URLs (`blob:` or
 * base64-encoded raster `data:image/*`). Rejects `http:`, `https:`, `//`,
 * `file:`, `ftp:`, `javascript:`, `vbscript:`, `data:text/html`, and raw SVG
 * data URIs.
 */
export function isSafeOfflineImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^blob:/iu.test(trimmed)) return true;
  return SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmed);
}

/** Strips external or unsafe `url(...)`, `@import`, and `expression(...)` from CSS text. */
export function stripUnsafeCssUrls(cssText: string): string {
  return cssText
    .replace(CSS_IMPORT_RE, "")
    .replace(CSS_EXPRESSION_RE, "")
    .replace(CSS_UNSAFE_URL_RE, "none");
}

function stripAsciiControlAndWhitespace(input: string): string {
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp <= 0x20 || cp === 0x7f) continue;
    if (/\s/u.test(ch)) continue;
    out += ch;
  }
  return out;
}

/**
 * Bounded HTML entity decoder for URI scheme validation: decodes numeric
 * decimal (`&#9;`), numeric hex (`&#x09;`), and common named entities
 * (`&colon;`, `&tab;`, `&newline;`, etc.) up to a safe fixpoint, then strips
 * ASCII control and whitespace characters (`0x00-0x20`, `0x7f`) so obfuscated
 * schemes like `java&#x09;script:` or `javascript&colon;` cannot bypass checks.
 */
function decodeHtmlEntitiesForUriCheck(rawValue: string): string {
  let decoded = rawValue;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);?/giu, (_match, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
        if (cp <= 0x20 || cp === 0x7f) return "";
        return String.fromCodePoint(cp);
      })
      .replace(/&#(\d+);?/gu, (_match, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
        if (cp <= 0x20 || cp === 0x7f) return "";
        return String.fromCodePoint(cp);
      })
      .replace(/&([a-z]+);/giu, (full, name: string) => {
        const mapped = HTML_NAMED_URI_ENTITIES[name.toLowerCase()];
        return mapped ?? full;
      });
    if (next === decoded) break;
    decoded = next;
  }
  return stripAsciiControlAndWhitespace(stripInvalidXmlChars(decoded));
}

function isBlockedUriValue(
  rawValue: string,
  options: {
    readonly stripExternalUrls: boolean;
    readonly allowHashOnly?: boolean;
  },
): boolean {
  const normalized = decodeHtmlEntitiesForUriCheck(rawValue);
  if (!normalized) return false;
  if (normalized.startsWith("#")) return false;
  if (DANGEROUS_URI_SCHEME_RE.test(normalized)) return true;
  if (DATA_URI_SCHEME_RE.test(normalized)) {
    const trimmedRaw = rawValue.trim();
    const isSafeRasterDataUri =
      SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmedRaw) &&
      SAFE_OFFLINE_DATA_IMAGE_RE.test(normalized);
    return !isSafeRasterDataUri;
  }
  if (options.stripExternalUrls && EXTERNAL_URL_RE.test(normalized)) {
    return true;
  }
  if (
    options.allowHashOnly &&
    !SAFE_OFFLINE_DATA_IMAGE_RE.test(rawValue.trim()) &&
    !/^blob:/iu.test(normalized)
  ) {
    return true;
  }
  return false;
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
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replaceAll(/[<>:"/\\|?*]/gu, "_")
    .replace(/^[ .]+|[ .]+$/gu, "")
    .replaceAll(/\.{2,}/gu, "_")
    .replace(/^[ .]+|[ .]+$/gu, "")
    .slice(0, 120);

  const safeStem =
    !cleaned || cleaned === "." || cleaned === ".."
      ? "artifact"
      : WINDOWS_RESERVED_BASENAMES.has(cleaned.toUpperCase())
        ? `_${cleaned}`
        : cleaned;

  return `${safeStem}${normalizedExt}`;
}

function sanitizeDomTree(
  root: ParentNode,
  options: {
    readonly stripExternalUrls: boolean;
    readonly strictSvg?: boolean;
  },
): void {
  // Remove ALL active/embedded/preview elements unconditionally.
  const forbiddenElements = root.querySelectorAll(
    "script, noscript, iframe, object, embed, applet, frame, frameset, base, meta[http-equiv='refresh'], style[data-linger-preview], style[data-linger-bridge], [data-linger-preview-overlay], [data-linger-preview-toolbar], [data-linger-preview-bridge], [data-linger-instrumentation]",
  );
  for (const element of forbiddenElements) {
    element.remove();
  }

  // Strip LingerX preview chrome stylesheets and sanitize CSS URLs in surviving <style>.
  for (const styleEl of root.querySelectorAll("style")) {
    const cssText = styleEl.textContent ?? "";
    if (
      /\.linger-(?:office-preview|preview-zoom|preview-bridge|preview-overlay)/iu.test(
        cssText,
      )
    ) {
      styleEl.remove();
      continue;
    }
    if (options.stripExternalUrls) {
      styleEl.textContent = stripUnsafeCssUrls(cssText);
    }
  }

  // Walk every surviving element to strip event handlers, data-linger-* attributes,
  // unsafe CSS url(), and unsafe or external URLs.
  const allElements = root.querySelectorAll("*");
  for (const element of allElements) {
    const tagLower = element.tagName.toLowerCase();
    const attrNames = element.getAttributeNames();
    for (const attrName of attrNames) {
      const lower = attrName.toLowerCase();
      const value = element.getAttribute(attrName) ?? "";

      if (lower.startsWith("on") || lower.startsWith("data-linger-")) {
        element.removeAttribute(attrName);
        continue;
      }

      if (lower === "srcdoc" || lower === "srcset") {
        element.removeAttribute(attrName);
        continue;
      }

      if (lower === "style") {
        const cleanedStyle = stripUnsafeCssUrls(value).trim();
        if (!cleanedStyle) {
          element.removeAttribute("style");
        } else if (cleanedStyle !== value) {
          element.setAttribute("style", cleanedStyle);
        }
        continue;
      }

      if (
        lower === "href" ||
        lower === "src" ||
        lower === "xlink:href" ||
        lower === "action" ||
        lower === "formaction" ||
        lower === "poster"
      ) {
        const isImageOrResourceRef =
          lower === "src" ||
          lower === "poster" ||
          lower === "xlink:href" ||
          (options.strictSvg && lower === "href") ||
          tagLower === "img" ||
          tagLower === "image" ||
          tagLower === "use" ||
          tagLower === "feimage";
        if (
          isBlockedUriValue(value, {
            allowHashOnly: Boolean(options.strictSvg && isImageOrResourceRef),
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
    if (tagLower === "link") {
      const rel = (element.getAttribute("rel") ?? "").toLowerCase();
      const href = (element.getAttribute("href") ?? "").trim();
      if (
        options.stripExternalUrls &&
        (EXTERNAL_URL_RE.test(href) ||
          rel.includes("preconnect") ||
          rel.includes("dns-prefetch") ||
          rel.includes("stylesheet"))
      ) {
        element.remove();
      }
    }
  }
}

function stripHtmlWithRegexFallback(
  html: string,
  options: { readonly stripExternalUrls: boolean },
): string {
  let cleaned = html;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const previous = cleaned;
    // Strip paired active elements to a fixpoint BEFORE stripping unpaired tags
    // so nested obfuscations like `<scr<script></script>ipt>x()</scr<script></script>ipt>`
    // collapse into `<script>x()</script>` and are removed together with their body.
    for (
      let pairedPass = 0;
      pairedPass < MAX_SANITIZE_PASSES;
      pairedPass += 1
    ) {
      const beforePaired = cleaned;
      cleaned = cleaned
        .replace(LINGER_PREVIEW_COMMENT_RE, "")
        .replace(LINGER_PREVIEW_STYLE_RE, "")
        // Strip paired <iframe>/<object>/<embed>/<frameset> first so nested
        // `<script>` inside `srcdoc="..."` is removed atomically with zero residue.
        .replace(
          /<(?:iframe|object|embed|applet|frame|frameset)\b[\s\S]*?<\/(?:iframe|object|embed|applet|frame|frameset)\s*>/giu,
          "",
        )
        .replace(
          /<(?:script|noscript)\b[\s\S]*?<\/(?:script|noscript)\s*>/giu,
          "",
        );
      if (cleaned === beforePaired) break;
    }

    cleaned = cleaned
      .replace(
        /<\/?(?:script|noscript|iframe|object|embed|applet|frame|frameset)(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>/giu,
        "",
      )
      // Strip malformed unclosed `<script ...` or `<iframe ...` tags on any line.
      .replace(
        /<\/?(?:script|noscript|iframe|object|embed|applet|frame|frameset)\b(?:[^>\n"']|"[^"\n]*"|'[^'\n]*')*$/gmu,
        "",
      )
      // Strip inline event handlers including slash-separated `<svg/onload=...>`.
      .replace(/(?:[\s/]+)on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
      // Strip srcdoc and srcset attributes.
      .replace(
        /(?:[\s/]+)(?:srcdoc|srcset)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu,
        "",
      )
      // Strip all `data-linger-*` attributes (with or without values).
      .replace(
        /(?:[\s/]+)data-linger-[a-z0-9_-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/giu,
        "",
      )
      // Enforce the unified entity-decoding unsafe-URI validator on BOTH quoted and
      // unquoted URI attributes (blocking entity-obfuscated `javascript:`/`vbscript:`
      // and all unsafe `data:` MIMEs including unquoted `data:image/svg+xml`).
      .replace(
        /(?:[\s/]+)(href|src|xlink:href|action|formaction|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu,
        (
          full,
          attrName: string,
          dqVal: string | undefined,
          sqVal: string | undefined,
          uqVal: string | undefined,
        ) => {
          const rawVal = dqVal ?? sqVal ?? uqVal ?? "";
          const lowerAttr = attrName.toLowerCase();
          const isResourceAttr =
            lowerAttr === "src" ||
            lowerAttr === "xlink:href" ||
            lowerAttr === "poster";
          if (
            isBlockedUriValue(rawVal, {
              stripExternalUrls: options.stripExternalUrls && isResourceAttr,
            })
          ) {
            return "";
          }
          return full;
        },
      );

    if (options.stripExternalUrls) {
      cleaned = cleaned
        .replace(
          /<link\b[^>]*href\s*=\s*(?:"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*'|(?:\s*(?:https?:)?\/\/[^\s>]*))[^>]*\/?>/giu,
          "",
        )
        .replace(CSS_IMPORT_RE, "")
        .replace(CSS_EXPRESSION_RE, "")
        .replace(CSS_UNSAFE_URL_RE, "none");
    }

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
          stripExternalUrls: true,
        }).trim();
      }
    } catch {
      // Fall through to HTML/regex sanitizer.
    }
  }
  return stripHtmlWithRegexFallback(preCleaned, {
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
