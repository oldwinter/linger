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
  /^\s*(?:javascript|vbscript|livescript|data\s*:\s*text\/html)\s*:/iu;
const EXTERNAL_URL_RE = /^(?:https?:)?\/\//iu;

const LINGER_PREVIEW_COMMENT_RE =
  /<!--\s*(?:linger|lingerx)[a-z0-9_-]*[\s\S]*?-->/giu;

const LINGER_PREVIEW_STYLE_RE =
  /<style\b[^>]*(?:data-linger-[a-z0-9_-]+|id=["'][^"']*linger[^"']*preview[^"']*["'])[^>]*>[\s\S]*?<\/style>/giu;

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
  options: { readonly stripExternalUrls: boolean },
): void {
  // Remove ALL <script>, <noscript>, and internal LingerX preview wrapper nodes.
  const forbiddenElements = root.querySelectorAll(
    "script, noscript, iframe[data-linger-preview], iframe[data-linger-bridge], style[data-linger-preview], style[data-linger-bridge], meta[http-equiv='refresh'], [data-linger-preview-overlay], [data-linger-preview-toolbar], [data-linger-preview-bridge], [data-linger-instrumentation]",
  );
  for (const element of forbiddenElements) {
    element.remove();
  }

  // Strip all remaining <style> blocks that contain only LingerX office/preview chrome.
  for (const styleEl of root.querySelectorAll("style")) {
    const cssText = styleEl.textContent ?? "";
    if (
      /\.linger-(?:office-preview|preview-zoom|preview-bridge|preview-overlay)/iu.test(
        cssText,
      )
    ) {
      styleEl.remove();
    }
  }

  // Walk every surviving element to strip event handlers, data-linger-* attributes,
  // and unsafe or external URLs.
  const allElements = root.querySelectorAll("*");
  for (const element of allElements) {
    const attrNames = element.getAttributeNames();
    for (const attrName of attrNames) {
      const lower = attrName.toLowerCase();
      const value = element.getAttribute(attrName) ?? "";

      if (lower.startsWith("on") || lower.startsWith("data-linger-")) {
        element.removeAttribute(attrName);
        continue;
      }

      if (
        (lower === "href" ||
          lower === "src" ||
          lower === "xlink:href" ||
          lower === "action" ||
          lower === "formaction" ||
          lower === "poster") &&
        (DANGEROUS_URI_SCHEME_RE.test(value) ||
          (options.stripExternalUrls && EXTERNAL_URL_RE.test(value.trim())))
      ) {
        element.removeAttribute(attrName);
        continue;
      }

      if (lower === "srcdoc") {
        element.removeAttribute(attrName);
        continue;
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
    if (element.tagName.toLowerCase() === "link") {
      const rel = (element.getAttribute("rel") ?? "").toLowerCase();
      const href = (element.getAttribute("href") ?? "").trim();
      if (
        options.stripExternalUrls &&
        (EXTERNAL_URL_RE.test(href) ||
          rel.includes("preconnect") ||
          rel.includes("dns-prefetch"))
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
  let cleaned = html
    .replace(LINGER_PREVIEW_COMMENT_RE, "")
    .replace(LINGER_PREVIEW_STYLE_RE, "")
    // Strip all <script>...</script> and self-closing <script ... /> tags.
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<script\b[^>]*\/?>/giu, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu, "")
    // Strip inline event handlers (`onclick="..."`, `onload='...'`, `onerror=foo`).
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
    // Strip all `data-linger-*` attributes (with or without values).
    .replace(
      /\s+data-linger-[a-z0-9_-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/giu,
      "",
    )
    // Strip javascript:/vbscript: href/src attributes.
    .replace(
      /\s+(?:href|src|xlink:href|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|livescript):[^"]*"|'\s*(?:javascript|vbscript|livescript):[^']*')/giu,
      "",
    );

  if (options.stripExternalUrls) {
    cleaned = cleaned.replace(
      /<link\b[^>]*href\s*=\s*["']\s*(?:https?:)?\/\/[^"']*["'][^>]*\/?>/giu,
      "",
    );
  }
  return cleaned;
}

/**
 * Strips ALL LingerX preview bridge `<script>` tags, injected instrumentation
 * helpers, inline event handlers, and internal `data-linger-*` attributes from
 * HTML/document exports BEFORE generating `.md`, `.docx`, `.pptx`, `.pdf`, or
 * `.png`.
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
      // Second-pass regex guard guarantees zero surviving <script>, on*, or data-linger-* tokens.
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
 * Strips any injected LingerX preview scripts, bridge wrappers, or internal
 * `data-linger-*` HTML annotations from Markdown source before exporting `.md`.
 */
export function stripLingerPreviewScriptsFromMarkdown(
  rawMarkdown: string,
): string {
  if (!rawMarkdown) return "";
  return stripInvalidXmlChars(rawMarkdown)
    .replace(LINGER_PREVIEW_COMMENT_RE, "")
    .replace(LINGER_PREVIEW_STYLE_RE, "")
    .replace(
      /<script\b[^>]*(?:data-linger-[a-z0-9_-]+|linger-preview|lingerPreview|__linger)[^>]*>[\s\S]*?<\/script\s*>/giu,
      "",
    )
    .replace(
      /<script\b[^>]*>[\s\S]*?(?:linger-preview-zoom|lingerPreviewBridge|__linger)[\s\S]*?<\/script\s*>/giu,
      "",
    )
    .replace(
      /\s+data-linger-[a-z0-9_-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/giu,
      "",
    )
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
          return href && !DANGEROUS_URI_SCHEME_RE.test(href)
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
