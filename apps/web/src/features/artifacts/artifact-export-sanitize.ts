import {
  EXTERNAL_URL_RE,
  decodeHtmlEntitiesForUriCheck,
  isBlockedUriValue,
  isSafeOfflineImageUrl,
  stripInvalidXmlChars,
  stripUnsafeCssUrls,
} from "./artifact-export-css-sanitize";
import {
  CSS_URL_ATTRS,
  FORBIDDEN_DOM_TAGS,
  FORBIDDEN_META_HTTP_EQUIV,
  type HtmlSanitizeOptions,
  LINGER_PREVIEW_CLASS_RE,
  UNSAFE_LINK_REL_RE,
  URI_ATTRS,
  isBooleanForbiddenAttr,
  isResourceUriAttr,
  isValuedForbiddenAttr,
  localNameOf,
  sanitizeMarkupLinear,
  stripUnclosedForbiddenTags,
} from "./artifact-export-html-markup";
import {
  MarkdownBlockTracker,
  collapseLeadingNewlinesLinear,
  collapseTrailingNewlinesLinear,
  isFenceClose,
  matchFenceOpen,
  trimOuterBlankLinesLinear,
} from "./artifact-export-markdown-blocks";
import {
  type CodeSpan,
  findInlineCodeSpans,
  stripDangerousMarkdownLinks,
  stripDangerousMarkdownLinksAcrossSegments,
} from "./artifact-export-markdown-spans";
import {
  findXmlProtectedSpans,
  isPreviewStyleElement,
  stripLingerPreviewComments,
  stripSvgMarkupMeta,
} from "./artifact-export-xml-spans";

export { isSafeOfflineImageUrl, stripInvalidXmlChars, stripUnsafeCssUrls };

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.split(" "));

const WINDOWS_RESERVED_BASENAMES = wordSet(
  "CON PRN AUX NUL COM0 COM1 COM2 COM3 COM4 COM5 COM6 COM7 COM8 COM9 COM\u00B9 COM\u00B2 COM\u00B3 LPT0 LPT1 LPT2 LPT3 LPT4 LPT5 LPT6 LPT7 LPT8 LPT9 LPT\u00B9 LPT\u00B2 LPT\u00B3",
);
const RESOURCE_TAG_NAMES = wordSet("img image use feimage");
const MAX_SANITIZE_PASSES = 5;
const PROCESSING_INSTRUCTION_NODE = 7;
const DOCUMENT_TYPE_NODE = 10;

const PREVIEW_CONTAINER_ATTRS =
  "data-linger-preview-overlay data-linger-preview-toolbar data-linger-preview-bridge data-linger-instrumentation".split(
    " ",
  );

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

function stripSvgDirectMetaNodes(root: ParentNode): void {
  for (const child of [...root.childNodes]) {
    if (
      child.nodeType === PROCESSING_INSTRUCTION_NODE ||
      child.nodeType === DOCUMENT_TYPE_NODE
    ) {
      child.parentNode?.removeChild(child);
    }
  }
}

function sanitizeDomTree(root: ParentNode, options: HtmlSanitizeOptions): void {
  if (options.strictSvg) {
    stripSvgDirectMetaNodes(root);
  }
  for (const element of [...root.querySelectorAll("*")]) {
    if (!element.parentNode) continue;
    if (options.strictSvg) {
      stripSvgDirectMetaNodes(element);
    }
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
      (tagLower === "style" && isPreviewStyleElement(element));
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

const getProtectedSpans = (
  input: string,
  options: HtmlSanitizeOptions,
): readonly CodeSpan[] => {
  if (options.markdownMode) return findInlineCodeSpans(input);
  if (options.strictSvg) return findXmlProtectedSpans(input);
  return [];
};

function stripHtmlWithRegexFallback(
  html: string,
  options: HtmlSanitizeOptions,
): string {
  let cleaned = html;
  const mdMode = Boolean(options.markdownMode);
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const previous = cleaned;
    const spans = getProtectedSpans(cleaned, options);
    const mdSpans = mdMode ? spans : [];
    const afterMarkup = sanitizeMarkupLinear(cleaned, options, mdSpans);
    const spansForUnclosed =
      afterMarkup === cleaned ? spans : getProtectedSpans(afterMarkup, options);
    cleaned = stripUnclosedForbiddenTags(
      afterMarkup,
      mdMode,
      spansForUnclosed,
      FORBIDDEN_DOM_TAGS,
    );
    if (mdMode && !options.deferMarkdownLinks) {
      const linkSpans =
        cleaned === afterMarkup
          ? spansForUnclosed
          : findInlineCodeSpans(cleaned);
      cleaned = stripDangerousMarkdownLinks(cleaned, linkSpans);
    }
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
  const preCleaned = stripLingerPreviewComments(stripInvalidXmlChars(rawHtml));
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
  const preCleaned = stripSvgMarkupMeta(stripInvalidXmlChars(rawSvg));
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

/** Strips active HTML, dangerous Markdown URLs, external CSS URLs, and preview hooks outside fenced code blocks. */
export function stripLingerPreviewScriptsFromMarkdown(
  rawMarkdown: string,
): string {
  if (!rawMarkdown) return "";
  const lines = stripInvalidXmlChars(rawMarkdown)
    .replace(/\r\n?/gu, "\n")
    .split("\n");
  const rawSegments: { readonly text: string; readonly isFence: boolean }[] =
    [];
  let prose: string[] = [];
  const flushRaw = () => {
    if (prose.length === 0) return;
    rawSegments.push({ isFence: false, text: prose.join("\n") });
    prose = [];
  };
  const tracker = new MarkdownBlockTracker();
  for (let idx = 0; idx < lines.length; ) {
    const line = lines[idx]!;
    const lineClass = tracker.advanceLine(line, 0, line.length);
    const fence =
      lineClass.kind === "fence" && lineClass.bq.depth === 0
        ? matchFenceOpen(line.slice(lineClass.ind.next))
        : null;
    if (fence !== null) {
      flushRaw();
      const codeLines: string[] = [line];
      for (idx += 1; idx < lines.length; idx += 1) {
        const candidate = lines[idx]!;
        codeLines.push(candidate);
        const closeClass = tracker.advanceLine(candidate, 0, candidate.length);
        if (
          closeClass.bq.depth === 0 &&
          closeClass.ind.cols <= 3 &&
          isFenceClose(candidate.slice(closeClass.ind.next), fence)
        ) {
          idx += 1;
          break;
        }
      }
      rawSegments.push({ isFence: true, text: codeLines.join("\n") });
    } else {
      prose.push(line);
      idx += 1;
    }
  }
  flushRaw();

  const mdHtmlOpts: HtmlSanitizeOptions = {
    deferMarkdownLinks: true,
    markdownMode: true,
    stripExternalUrls: false,
  };
  const afterHtml = rawSegments.map((seg) => {
    if (seg.isFence) {
      return {
        codeSpans: [] as readonly CodeSpan[],
        isFence: true,
        text: seg.text,
      };
    }
    const htmlCleaned = stripHtmlWithRegexFallback(seg.text, mdHtmlOpts);
    return {
      codeSpans: findInlineCodeSpans(htmlCleaned),
      isFence: false,
      text: htmlCleaned,
    };
  });

  const afterLinks = stripDangerousMarkdownLinksAcrossSegments(afterHtml);
  const finalSegments = afterLinks.map((text, idx) => {
    const orig = rawSegments[idx]!;
    if (orig.isFence) return text;
    let current = text;
    if (current !== afterHtml[idx]!.text && current.includes("<")) {
      current = stripHtmlWithRegexFallback(current, {
        markdownMode: true,
        stripExternalUrls: false,
      });
    }
    const edited = current !== orig.text;
    if (!edited) return current;
    let normalized = current.replace(/\n{3,}/gu, "\n\n");
    if (/^\n+$/u.test(normalized)) return "";
    if (idx > 0 && rawSegments[idx - 1]!.isFence) {
      normalized = collapseLeadingNewlinesLinear(normalized);
    }
    if (idx + 1 < rawSegments.length && rawSegments[idx + 1]!.isFence) {
      normalized = collapseTrailingNewlinesLinear(normalized);
    }
    return normalized;
  });

  const joined = trimOuterBlankLinesLinear(finalSegments.join("\n"));
  return /^(?: {4}|\t)/u.test(joined) ? joined.trimEnd() : joined.trim();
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
