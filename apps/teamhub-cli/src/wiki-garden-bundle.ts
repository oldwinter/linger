import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import {
  parseVaultMarkdown,
  scanTextForPotentialSecrets,
  type LocalSecretFinding,
} from "./wiki-vault.js";

export type GardenBundleFormat = "markdown" | "static-html" | "quartz";

export interface GardenBundlePageInput {
  readonly document_id: string;
  readonly page_key: string;
  readonly slug: string;
  readonly title: string;
  readonly collection: string;
  readonly updated_at: string;
  readonly sanitized_markdown: string;
}

export interface GardenBundleFile {
  readonly relativePath: string;
  readonly content: string;
}

export interface GardenGraphNode {
  readonly slug: string;
  readonly title: string;
  readonly collection: string;
}

export interface GardenGraphEdge {
  readonly source: string;
  readonly target: string;
}

export interface GardenSearchIndexEntry {
  readonly slug: string;
  readonly title: string;
  readonly collection: string;
  readonly excerpt: string;
  readonly headings: readonly string[];
  readonly body_text: string;
  readonly updated_at: string;
}

export interface BuiltGardenBundle {
  readonly bundle: GardenBundleFormat;
  readonly files: readonly GardenBundleFile[];
  readonly pageSlugs: readonly string[];
  readonly searchIndex: readonly GardenSearchIndexEntry[];
  readonly graph: {
    readonly nodes: readonly GardenGraphNode[];
    readonly edges: readonly GardenGraphEdge[];
  };
}

// Localized boundary notice: "Public Snapshot Only" + zh-CN "\u4ec5\u57fa\u4e8e\u516c\u5f00\u5feb\u7167".
const PUBLIC_SNAPSHOT_BANNER_ZH = "\u4ec5\u57fa\u4e8e\u516c\u5f00\u5feb\u7167";
const PUBLIC_GARDEN_TITLE_ZH = "\u516c\u5f00\u77e5\u8bc6\u82b1\u56ed";

export const STATIC_HTML_CSP =
  "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' https:; base-uri 'none'; form-action 'none'; object-src 'none'";

const PRIVATE_COLLECTIONS = new Set([
  "contacts",
  "clients",
  "sessions",
  "timeline",
  "daily",
  "private",
]);

const RAW_DANGEROUS_BLOCK_RE =
  /<(script|iframe|svg|math|object|embed|style|form|template|noscript|textarea|title)\b[^>]*>[\s\S]*?<\/\1>/giu;
const RAW_DANGEROUS_SELF_CLOSING_RE =
  /<\/?(script|iframe|svg|math|object|embed|style|form|meta|link|base|template|noscript|textarea|title)\b[^>]*\/?>/giu;
const RAW_DANGEROUS_OPEN_TAG_RE =
  /<(script|iframe|svg|math|object|embed|style|form|template|noscript|textarea|title)\b[^>]*>/iu;
const RAW_EVENT_ATTR_RE = /\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu;
const RAW_HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:[\s/][^>\r\n]*)?\/?>/giu;
const MD_AUTOLINK_RE = /<((?:https?|mailto):[^<>\s]+)>/giu;
const RAW_HTML_TAG_OPENER_RE = /<(?=[a-z/!?])/giu;

const MD_LINK_INLINE_RE =
  /(!?)\[([^\]]*)\]\([ \t]*(?:<([^>\r\n]+)>|((?:[^()\s]+|\([^()\s]*\))+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/gu;
const MD_REF_LINK_DEF_RE =
  /^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s\r\n]+))([ \t]+.*)?$/u;
const OBSIDIAN_LINK_INLINE_RE =
  /\[\[([^\]|#\r\n]+)(#[^\]|\r\n]+)?(?:\|([^\]\r\n]+))?\]\]/gu;

export function sanitizeGardenSlugSegment(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

export function allocateUniqueGardenSlugs(
  pages: readonly GardenBundlePageInput[],
): Map<string, string> {
  const seen = new Set<string>();
  const result = new Map<string, string>();
  for (const page of pages) {
    const base = (
      sanitizeGardenSlugSegment(page.slug) ||
      sanitizeGardenSlugSegment(page.page_key.replace(/\.md$/iu, "")) ||
      "wiki-page"
    ).slice(0, 148);
    const col = sanitizeGardenSlugSegment(page.collection).slice(0, 48);
    let candidate = base;
    if (seen.has(candidate)) {
      const stem =
        col && !base.startsWith(`${col}-`)
          ? `${col}-${base}`.slice(0, 148)
          : base;
      candidate = stem;
      let suffix = 2;
      while (seen.has(candidate)) {
        candidate = `${stem}-${suffix}`;
        suffix += 1;
      }
    }
    seen.add(candidate);
    result.set(page.page_key, candidate);
  }
  return result;
}

export function isPrivateCollectionPath(target: string): boolean {
  const norm = target
    .trim()
    .replace(/^[./]+/u, "")
    .toLowerCase();
  if (
    norm === "index.md" ||
    norm === "index" ||
    norm.endsWith("/index.md") ||
    norm.endsWith("/index")
  ) {
    return true;
  }
  const segments = norm.split("/").filter(Boolean);
  if (segments.length > 0 && PRIVATE_COLLECTIONS.has(segments[0]!)) {
    return true;
  }
  return segments.includes("private");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function yamlQuote(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return `"${out}"`;
}

function stripLeadingFrontmatter(markdown: string): string {
  const parsed = parseVaultMarkdown(markdown);
  return parsed.hasFrontmatter
    ? parsed.body
    : markdown.replaceAll("\r\n", "\n");
}

function resolveApprovedHrefSlug(
  rawHref: string,
  approvedSlugs: ReadonlySet<string>,
): { readonly slug: string; readonly anchor: string } | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|vbscript|data|file|teamhub):/iu.test(trimmed)) {
    return null;
  }
  if (/^https?:\/\//iu.test(trimmed) || /^mailto:/iu.test(trimmed)) {
    return null;
  }
  let href = trimmed;
  let anchor = "";
  const hashIdx = href.indexOf("#");
  if (hashIdx >= 0) {
    anchor = href.slice(hashIdx);
    href = href.slice(0, hashIdx);
  }
  if (!href || isPrivateCollectionPath(href)) {
    return null;
  }
  const stem = path.posix
    .basename(href)
    .replace(/\.(?:md|html)$/iu, "")
    .toLowerCase();
  if (approvedSlugs.has(stem)) {
    return { slug: stem, anchor };
  }
  return null;
}

function sanitizeSafeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  // Strip embedded control chars/whitespace used to smuggle schemes like "java\nscript:".
  let collapsed = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) {
      collapsed += trimmed[i]!;
    }
  }
  if (
    /^https?:\/\//iu.test(collapsed) ||
    /^mailto:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/iu.test(collapsed)
  ) {
    return collapsed;
  }
  if (collapsed.startsWith("#")) {
    return `#${sanitizeGardenSlugSegment(collapsed.slice(1))}`;
  }
  return null;
}

function stripDangerousHtmlRaw(text: string): string {
  return text
    .replace(RAW_DANGEROUS_BLOCK_RE, "")
    .replace(RAW_DANGEROUS_SELF_CLOSING_RE, "")
    .replace(RAW_EVENT_ATTR_RE, "");
}

function renderInlineMarkdownToSafeHtml(
  rawLine: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  const cleaned = stripDangerousHtmlRaw(rawLine);
  // Split around inline code spans so code content stays literal escaped text.
  const parts = cleaned.split(/(`[^`]+`)/gu);
  return parts
    .map((segment) => {
      if (
        segment.length >= 2 &&
        segment.startsWith("`") &&
        segment.endsWith("`")
      ) {
        return `<code>${escapeHtml(segment.slice(1, -1))}</code>`;
      }

      const placeholders: string[] = [];
      const stash = (html: string): string => {
        const idx = placeholders.length;
        placeholders.push(html);
        return `@@GARDEN_PH_${idx}@@`;
      };

      let work = segment.replace(
        OBSIDIAN_LINK_INLINE_RE,
        (
          _m,
          rawTarget: string,
          anchor: string | undefined,
          alias: string | undefined,
        ) => {
          const resolved = resolveApprovedHrefSlug(
            `${rawTarget}${anchor ?? ""}`,
            approvedSlugs,
          );
          if (!resolved) {
            return "[redacted-internal-link]";
          }
          const label =
            alias?.trim() ||
            path.posix.basename(rawTarget.trim()).replace(/\.md$/iu, "");
          const safeAnchor = resolved.anchor
            ? `#${sanitizeGardenSlugSegment(resolved.anchor.slice(1))}`
            : "";
          return stash(
            `<a href="./${escapeHtml(resolved.slug)}.html${escapeHtml(safeAnchor)}">${escapeHtml(label)}</a>`,
          );
        },
      );

      work = work.replace(
        MD_LINK_INLINE_RE,
        (
          _m,
          bang: string,
          label: string,
          angleHref: string | undefined,
          bareHref: string | undefined,
        ) => {
          const rawHref = (angleHref ?? bareHref ?? "").trim();
          if (bang === "!") {
            if (/\.md(?:#.*)?$/iu.test(rawHref)) {
              const approvedEmbed = resolveApprovedHrefSlug(
                rawHref,
                approvedSlugs,
              );
              if (!approvedEmbed) {
                return "[redacted-internal-link]";
              }
              const safeAnchor = approvedEmbed.anchor
                ? `#${sanitizeGardenSlugSegment(approvedEmbed.anchor.slice(1))}`
                : "";
              return stash(
                `<a href="./${escapeHtml(approvedEmbed.slug)}.html${escapeHtml(safeAnchor)}">${escapeHtml(label || approvedEmbed.slug)}</a>`,
              );
            }
            const safeImg = sanitizeSafeExternalUrl(rawHref);
            if (!safeImg || !safeImg.startsWith("https://")) {
              return escapeHtml(label);
            }
            return stash(
              `<img src="${escapeHtml(safeImg)}" alt="${escapeHtml(label)}" loading="lazy" />`,
            );
          }
          const approved = resolveApprovedHrefSlug(rawHref, approvedSlugs);
          if (approved) {
            const safeAnchor = approved.anchor
              ? `#${sanitizeGardenSlugSegment(approved.anchor.slice(1))}`
              : "";
            return stash(
              `<a href="./${escapeHtml(approved.slug)}.html${escapeHtml(safeAnchor)}">${escapeHtml(label)}</a>`,
            );
          }
          if (/\.md(?:#.*)?$/iu.test(rawHref)) {
            return "[redacted-internal-link]";
          }
          const safeUrl = sanitizeSafeExternalUrl(rawHref);
          if (!safeUrl) {
            return escapeHtml(label);
          }
          const externalAttrs = safeUrl.startsWith("http")
            ? ' target="_blank" rel="noopener noreferrer"'
            : "";
          return stash(
            `<a href="${escapeHtml(safeUrl)}"${externalAttrs}>${escapeHtml(label)}</a>`,
          );
        },
      );

      let escaped = escapeHtml(work);
      escaped = escaped.replace(/\*\*([^*]+)\*\*/gu, "<strong>$1</strong>");
      escaped = escaped.replace(/(^|[^*])\*([^*]+)\*/gu, "$1<em>$2</em>");
      escaped = escaped.replace(/~~([^~]+)~~/gu, "<del>$1</del>");

      return escaped.replace(
        /@@GARDEN_PH_(\d+)@@/gu,
        (_m, idx: string) => placeholders[Number(idx)] ?? "",
      );
    })
    .join("");
}

function parseMarkdownTableCells(rawLine: string): string[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed.includes("|")) return null;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  const cells: string[] = [];
  let buf = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length && inner[i + 1] === "|") {
      buf += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells.length > 0 ? cells : null;
}

function isMarkdownTableSeparator(
  rawLine: string,
  expectedCols: number,
): boolean {
  const cells = parseMarkdownTableCells(rawLine);
  if (!cells || cells.length !== expectedCols) return false;
  return cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

/**
 * Renders sanitized Markdown into XSS-safe HTML with raw HTML/script/iframe/on*
 * stripping and strict link URI validation.
 */
export function renderSafeGardenMarkdownHtml(
  markdown: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  const body = stripDangerousHtmlRaw(stripLeadingFrontmatter(markdown));
  const lines = body.split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeFence = "";
  let codeLang = "";
  let codeLines: string[] = [];
  let listMode: "ul" | "ol" | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.join(" ").trim();
    paragraphLines = [];
    if (text) {
      out.push(`<p>${renderInlineMarkdownToSafeHtml(text, approvedSlugs)}</p>`);
    }
  };
  const closeList = () => {
    if (listMode) {
      out.push(`</${listMode}>`);
      listMode = null;
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx]!;
    const trimmed = rawLine.trim();
    if (inCode) {
      if (trimmed.startsWith(codeFence)) {
        const cls = codeLang
          ? ` class="language-${escapeHtml(sanitizeGardenSlugSegment(codeLang))}"`
          : "";
        out.push(
          `<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`,
        );
        inCode = false;
        codeFence = "";
        codeLang = "";
        codeLines = [];
      } else {
        codeLines.push(rawLine);
      }
      continue;
    }

    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      flushParagraph();
      closeList();
      inCode = true;
      codeFence = trimmed.slice(0, 3);
      codeLang = trimmed.slice(3).trim();
      codeLines = [];
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
      closeList();
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/u.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      closeList();
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!;
      const id = sanitizeGardenSlugSegment(headingText) || `section-${level}`;
      out.push(
        `<h${level} id="${escapeHtml(id)}">${renderInlineMarkdownToSafeHtml(headingText, approvedSlugs)}</h${level}>`,
      );
      continue;
    }

    if (/^(?:---|\*\*\*|___)$/u.test(trimmed)) {
      flushParagraph();
      closeList();
      out.push("<hr />");
      continue;
    }

    if (trimmed.startsWith("> ")) {
      flushParagraph();
      closeList();
      out.push(
        `<blockquote><p>${renderInlineMarkdownToSafeHtml(trimmed.slice(2), approvedSlugs)}</p></blockquote>`,
      );
      continue;
    }

    const headerCells =
      lineIdx + 1 < lines.length ? parseMarkdownTableCells(trimmed) : null;
    if (
      headerCells &&
      isMarkdownTableSeparator(lines[lineIdx + 1]!, headerCells.length)
    ) {
      flushParagraph();
      closeList();
      const headRow = headerCells
        .map(
          (cell) =>
            `<th>${renderInlineMarkdownToSafeHtml(cell, approvedSlugs)}</th>`,
        )
        .join("");
      const bodyRows: string[] = [];
      lineIdx += 2;
      while (lineIdx < lines.length) {
        const candidate = lines[lineIdx]!.trim();
        if (!candidate || !candidate.includes("|")) {
          lineIdx -= 1;
          break;
        }
        const cells = parseMarkdownTableCells(candidate);
        if (!cells) {
          lineIdx -= 1;
          break;
        }
        const rowHtml = Array.from({ length: headerCells.length }, (_, col) => {
          const val = cells[col] ?? "";
          return `<td>${renderInlineMarkdownToSafeHtml(val, approvedSlugs)}</td>`;
        }).join("");
        bodyRows.push(`<tr>${rowHtml}</tr>`);
        lineIdx += 1;
      }
      out.push(
        `<div class="garden-table-wrap"><table><thead><tr>${headRow}</tr></thead><tbody>${bodyRows.join("")}</tbody></table></div>`,
      );
      continue;
    }

    const ulMatch = /^[-*+]\s+(.+)$/u.exec(trimmed);
    if (ulMatch) {
      flushParagraph();
      if (listMode !== "ul") {
        closeList();
        listMode = "ul";
        out.push("<ul>");
      }
      out.push(
        `<li>${renderInlineMarkdownToSafeHtml(ulMatch[1]!, approvedSlugs)}</li>`,
      );
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/u.exec(trimmed);
    if (olMatch) {
      flushParagraph();
      if (listMode !== "ol") {
        closeList();
        listMode = "ol";
        out.push("<ol>");
      }
      out.push(
        `<li>${renderInlineMarkdownToSafeHtml(olMatch[1]!, approvedSlugs)}</li>`,
      );
      continue;
    }

    closeList();
    paragraphLines.push(trimmed);
  }

  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  flushParagraph();
  closeList();
  return out.join("\n");
}

function extractOutboundApprovedSlugs(
  markdown: string,
  approvedSlugs: ReadonlySet<string>,
): string[] {
  const body = stripLeadingFrontmatter(markdown);
  const targets = new Set<string>();
  let inCode = false;
  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    for (const m of rawLine.matchAll(MD_LINK_INLINE_RE)) {
      if (m[1] === "!") continue;
      const resolved = resolveApprovedHrefSlug(
        m[3] ?? m[4] ?? "",
        approvedSlugs,
      );
      if (resolved) targets.add(resolved.slug);
    }
    for (const m of rawLine.matchAll(OBSIDIAN_LINK_INLINE_RE)) {
      const resolved = resolveApprovedHrefSlug(m[1] ?? "", approvedSlugs);
      if (resolved) targets.add(resolved.slug);
    }
  }
  return [...targets].sort();
}

function buildSearchEntry(
  slug: string,
  page: GardenBundlePageInput,
  approvedSlugs: ReadonlySet<string>,
): GardenSearchIndexEntry {
  const body = stripLeadingFrontmatter(page.sanitized_markdown);
  const headings: string[] = [];
  const plainLines: string[] = [];
  let inCode = false;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inCode = !inCode;
      continue;
    }
    if (!line || inCode) continue;
    if (line.startsWith("#")) {
      const h = line.replace(/^#+\s*/u, "").trim();
      if (h && headings.length < 16) headings.push(h);
      continue;
    }
    // Strip markdown link syntax cleanly while preventing any unpublished target slug from appearing.
    const cleanedLine = line
      .replace(OBSIDIAN_LINK_INLINE_RE, (_m, target: string, _a, alias) => {
        const ok = resolveApprovedHrefSlug(target, approvedSlugs);
        if (!ok) return "";
        return String(alias ?? target).trim();
      })
      .replace(
        MD_LINK_INLINE_RE,
        (
          _m,
          _b,
          label: string,
          angleHref: string | undefined,
          bareHref: string | undefined,
        ) => {
          const href = (angleHref ?? bareHref ?? "").trim();
          if (/\.md(?:#.*)?$/iu.test(href)) {
            return resolveApprovedHrefSlug(href, approvedSlugs) ? label : "";
          }
          return label;
        },
      )
      .replace(/[*_`~]/gu, "")
      .trim();
    if (cleanedLine) plainLines.push(cleanedLine);
  }
  const bodyText = plainLines.join(" ").slice(0, 4000);
  const excerpt = bodyText.slice(0, 220);
  return {
    slug,
    title: page.title || slug,
    collection: page.collection || "general",
    excerpt,
    headings,
    body_text: bodyText,
    updated_at: page.updated_at,
  };
}

function buildStaticStylesheet(): string {
  return `:root {
  color-scheme: light;
  --garden-bg: #faf8f4;
  --garden-surface: #ffffff;
  --garden-surface-soft: #f2eee7;
  --garden-ink: #1f1c18;
  --garden-muted: #665f55;
  --garden-border: #e3dcd0;
  --garden-accent: #8b4a2b;
  --garden-banner-bg: #f3ece2;
  --garden-banner-ink: #5a3c22;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --garden-bg: #151412;
    --garden-surface: #1d1b18;
    --garden-surface-soft: #26231f;
    --garden-ink: #f0ece4;
    --garden-muted: #aba294;
    --garden-border: #353029;
    --garden-accent: #e09a6c;
    --garden-banner-bg: #27211a;
    --garden-banner-ink: #e5c39f;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --garden-bg: #151412;
  --garden-surface: #1d1b18;
  --garden-surface-soft: #26231f;
  --garden-ink: #f0ece4;
  --garden-muted: #aba294;
  --garden-border: #353029;
  --garden-accent: #e09a6c;
  --garden-banner-bg: #27211a;
  --garden-banner-ink: #e5c39f;
}
* { box-sizing: border-box; }
a:focus-visible, button:focus-visible, input:focus-visible {
  outline: 2px solid var(--garden-accent);
  outline-offset: 2px;
}
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Noto Sans SC", sans-serif;
  background: var(--garden-bg);
  color: var(--garden-ink);
  line-height: 1.65;
}
.garden-banner {
  background: var(--garden-banner-bg);
  color: var(--garden-banner-ink);
  border-bottom: 1px solid var(--garden-border);
  padding: 0.55rem 1.25rem;
  font-size: 0.8rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.garden-theme-btn {
  border: 1px solid var(--garden-border);
  background: var(--garden-surface);
  color: var(--garden-ink);
  border-radius: 999px;
  padding: 0.25rem 0.7rem;
  font-size: 0.75rem;
  cursor: pointer;
}
.garden-shell {
  max-width: 1120px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 1.5rem;
  padding: 1.5rem 1.25rem 3rem;
}
@media (max-width: 820px) {
  .garden-shell { grid-template-columns: 1fr; }
}
.garden-nav {
  background: var(--garden-surface);
  border: 1px solid var(--garden-border);
  border-radius: 12px;
  padding: 1rem;
  align-self: start;
}
.garden-brand {
  display: block;
  margin-bottom: 0.75rem;
  color: var(--garden-ink);
  text-decoration: none;
  font-weight: 600;
}
.garden-brand:hover {
  text-decoration: underline;
}
.garden-search {
  width: 100%;
  border: 1px solid var(--garden-border);
  background: var(--garden-bg);
  color: var(--garden-ink);
  border-radius: 8px;
  padding: 0.45rem 0.65rem;
  font-size: 0.875rem;
  margin-bottom: 0.75rem;
}
.garden-nav-list { list-style: none; padding: 0; margin: 0; }
.garden-nav-list li { margin: 0.2rem 0; }
.garden-nav-list a {
  display: block;
  padding: 0.35rem 0.5rem;
  border-radius: 6px;
  color: var(--garden-ink);
  text-decoration: none;
  font-size: 0.875rem;
}
.garden-nav-list a:hover, .garden-nav-list a[aria-current="page"] {
  background: var(--garden-surface-soft);
  color: var(--garden-accent);
}
.garden-nav-empty {
  margin: 0.35rem 0 0;
  padding: 0.45rem 0.5rem;
  font-size: 0.82rem;
  color: var(--garden-muted);
}
@media (max-width: 768px), (pointer: coarse) {
  .garden-theme-btn,
  .garden-brand,
  .garden-search,
  .garden-nav-list a {
    min-height: 44px;
    display: flex;
    align-items: center;
    padding-top: 0.5rem;
    padding-bottom: 0.5rem;
  }
  .garden-theme-btn {
    padding-left: 0.85rem;
    padding-right: 0.85rem;
  }
}
.garden-main {
  background: var(--garden-surface);
  border: 1px solid var(--garden-border);
  border-radius: 12px;
  padding: 1.75rem 2rem;
  min-width: 0;
}
.garden-main a { color: var(--garden-accent); }
.garden-main pre {
  background: var(--garden-surface-soft);
  border: 1px solid var(--garden-border);
  border-radius: 8px;
  padding: 0.85rem 1rem;
  overflow-x: auto;
}
.garden-main code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.88em;
}
.garden-main blockquote {
  margin: 1rem 0;
  padding: 0.25rem 1rem;
  border-left: 3px solid var(--garden-accent);
  color: var(--garden-muted);
}
.garden-table-wrap {
  margin: 1rem 0;
  overflow-x: auto;
  border: 1px solid var(--garden-border);
  border-radius: 8px;
}
.garden-main table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
.garden-main th, .garden-main td {
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--garden-border);
  text-align: left;
}
.garden-main th {
  background: var(--garden-surface-soft);
  font-weight: 600;
}
.garden-main tbody tr:last-child td {
  border-bottom: none;
}
.garden-meta { font-size: 0.8rem; color: var(--garden-muted); margin-bottom: 1rem; }
.garden-backlinks {
  margin-top: 2rem;
  padding-top: 1rem;
  border-top: 1px solid var(--garden-border);
}
.garden-backlinks h2 { font-size: 0.95rem; margin: 0 0 0.5rem; }
.garden-backlinks ul { margin: 0; padding-left: 1.2rem; }
.garden-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 0.9rem;
  margin-top: 1rem;
}
.garden-card {
  display: block;
  border: 1px solid var(--garden-border);
  background: var(--garden-surface-soft);
  border-radius: 10px;
  padding: 0.9rem;
  text-decoration: none;
  color: var(--garden-ink);
}
.garden-card strong { display: block; margin-bottom: 0.25rem; }
.garden-card p { margin: 0; font-size: 0.82rem; color: var(--garden-muted); }
`;
}

function buildStaticClientScript(): string {
  return `(function () {
  var root = document.documentElement;
  var storageKey = "lingerx-public-garden-theme";
  try {
    var saved = window.localStorage.getItem(storageKey);
    if (saved === "dark" || saved === "light") {
      root.setAttribute("data-theme", saved);
    }
  } catch (_) {}

  var toggle = document.getElementById("garden-theme-toggle");
  if (toggle) {
    toggle.addEventListener("click", function () {
      var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      var current = root.getAttribute("data-theme") || (prefersDark ? "dark" : "light");
      var next = current === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { window.localStorage.setItem(storageKey, next); } catch (_) {}
    });
  }

  var searchInput = document.getElementById("garden-search-input");
  var navList = document.getElementById("garden-nav-list");
  var emptyNode = document.getElementById("garden-search-empty");
  var dataNode = document.getElementById("garden-search-data");
  if (!searchInput || !navList || !dataNode) return;

  var entries = [];
  try {
    entries = JSON.parse(dataNode.textContent || "[]");
  } catch (_) {
    entries = [];
  }

  searchInput.addEventListener("input", function () {
    var q = String(searchInput.value || "").trim().toLowerCase();
    var items = navList.querySelectorAll("li[data-slug]");
    var matched = new Set();
    for (var i = 0; i < entries.length; i += 1) {
      var e = entries[i];
      var hay = [e.title || "", e.collection || "", e.excerpt || "", e.body_text || ""].join(" ").toLowerCase();
      if (!q || hay.indexOf(q) !== -1) {
        matched.add(e.slug);
      }
    }
    var visibleCount = 0;
    for (var j = 0; j < items.length; j += 1) {
      var li = items[j];
      var slug = li.getAttribute("data-slug") || "";
      var visible = !q || matched.has(slug);
      li.style.display = visible ? "" : "none";
      if (visible) visibleCount += 1;
    }
    if (emptyNode) {
      emptyNode.hidden = !(q && visibleCount === 0);
    }
  });
})();
`;
}

function renderStaticHtmlShell(opts: {
  readonly title: string;
  readonly activeSlug: string | null;
  readonly navPages: readonly {
    readonly slug: string;
    readonly title: string;
    readonly collection: string;
  }[];
  readonly searchIndex: readonly GardenSearchIndexEntry[];
  readonly mainHtml: string;
}): string {
  const navItemsHtml = opts.navPages
    .map((p) => {
      const current = p.slug === opts.activeSlug ? ' aria-current="page"' : "";
      return `<li data-slug="${escapeHtml(p.slug)}"><a href="./${escapeHtml(p.slug)}.html"${current}>${escapeHtml(p.title)}</a></li>`;
    })
    .join("\n          ");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta http-equiv="Content-Security-Policy" content="${STATIC_HTML_CSP}" />
  <title>${escapeHtml(opts.title)} · Public Garden</title>
  <link rel="stylesheet" href="./assets/style.css" />
</head>
<body>
  <header class="garden-banner" role="banner">
    <span>Public Snapshot Only · ${PUBLIC_SNAPSHOT_BANNER_ZH}</span>
    <button id="garden-theme-toggle" class="garden-theme-btn" type="button">Light / Dark</button>
  </header>
  <div class="garden-shell">
    <aside class="garden-nav" aria-label="Public Garden navigation">
      <a class="garden-brand" href="./index.html"><strong>Public Garden · ${PUBLIC_GARDEN_TITLE_ZH}</strong></a>
      <input id="garden-search-input" class="garden-search" type="search" placeholder="Filter published pages\u2026" aria-label="Filter published pages" />
      <ul id="garden-nav-list" class="garden-nav-list">
          ${navItemsHtml}
      </ul>
      <p id="garden-search-empty" class="garden-nav-empty" hidden>No matching published pages · \u65e0\u5339\u914d\u7684\u5df2\u516c\u5f00\u9875\u9762</p>
    </aside>
    <main class="garden-main">
      ${opts.mainHtml}
    </main>
  </div>
  <script type="application/json" id="garden-search-data">${safeJsonForScriptTag(opts.searchIndex)}</script>
  <script src="./assets/garden.js" defer></script>
</body>
</html>
`;
}

function sanitizeQuartzInlineOutsideCode(
  segment: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  let work = stripDangerousHtmlRaw(segment);
  work = work.replace(
    OBSIDIAN_LINK_INLINE_RE,
    (
      _m,
      rawTarget: string,
      anchor: string | undefined,
      alias: string | undefined,
    ) => {
      const resolved = resolveApprovedHrefSlug(
        `${rawTarget}${anchor ?? ""}`,
        approvedSlugs,
      );
      if (!resolved) return "[redacted-internal-link]";
      const safeAlias = alias?.trim();
      return safeAlias
        ? `[[${resolved.slug}${resolved.anchor}|${safeAlias}]]`
        : `[[${resolved.slug}${resolved.anchor}]]`;
    },
  );
  work = work.replace(
    MD_LINK_INLINE_RE,
    (
      _match,
      bang: string,
      label: string,
      angleHref: string | undefined,
      bareHref: string | undefined,
    ) => {
      const rawHref = (angleHref ?? bareHref ?? "").trim();
      const safeLabel = escapeHtml(label);
      if (/\.md(?:#.*)?$/iu.test(rawHref)) {
        const resolved = resolveApprovedHrefSlug(rawHref, approvedSlugs);
        if (!resolved) return "[redacted-internal-link]";
        return `[[${resolved.slug}${resolved.anchor}|${label || resolved.slug}]]`;
      }
      if (bang === "!") {
        const safeImg = sanitizeSafeExternalUrl(rawHref);
        if (!safeImg || !safeImg.startsWith("https://")) {
          return safeLabel;
        }
        return `![${safeLabel}](${safeImg})`;
      }
      const safeUrl = sanitizeSafeExternalUrl(rawHref);
      if (!safeUrl) {
        return safeLabel;
      }
      return `[${safeLabel}](${safeUrl})`;
    },
  );
  // Preserve safe Markdown autolinks (<https://...>, <mailto:...>) as standard
  // Markdown links so zero raw HTML tag openers survive outside code spans.
  work = work.replace(MD_AUTOLINK_RE, (_m, rawUrl: string) => {
    const safeUrl = sanitizeSafeExternalUrl(rawUrl);
    return safeUrl ? `[${safeUrl}](${safeUrl})` : "";
  });
  // Fail-closed: escape any remaining raw HTML tags, comments, declarations,
  // slash-attribute tags (<a/href=...>), and newline-split tag openers
  // (<img ...\n=...>, <iframe\nsrcdoc=...>) without breaking `a < b` or `1 < 2`.
  work = work.replace(RAW_HTML_TAG_RE, (tag) => escapeHtml(tag));
  work = work.replace(RAW_HTML_TAG_OPENER_RE, "&lt;");
  work = work.replace(RAW_EVENT_ATTR_RE, "");
  return work;
}

function sanitizeQuartzMarkdown(
  page: GardenBundlePageInput,
  slug: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  const rawBody = stripLeadingFrontmatter(page.sanitized_markdown);
  // Strip any links pointing outside approvedSlugs and sanitize raw HTML/XSS
  // outside fenced code blocks and inline code spans.
  const prunedLines: string[] = [];
  let inCode = false;
  let codeFenceChar = "";
  let dangerousTagCloseRe: RegExp | null = null;
  for (const rawLine of rawBody.split("\n")) {
    const trimmed = rawLine.trim();
    if (!inCode && (trimmed.startsWith("```") || trimmed.startsWith("~~~"))) {
      inCode = true;
      codeFenceChar = trimmed[0]!;
      prunedLines.push(rawLine);
      continue;
    }
    if (inCode) {
      if (
        (codeFenceChar === "`" && trimmed.startsWith("```")) ||
        (codeFenceChar === "~" && trimmed.startsWith("~~~"))
      ) {
        inCode = false;
        codeFenceChar = "";
      }
      prunedLines.push(rawLine);
      continue;
    }

    if (dangerousTagCloseRe) {
      const closeMatch = dangerousTagCloseRe.exec(rawLine);
      if (!closeMatch) {
        continue;
      }
      const remainder = rawLine.slice(closeMatch.index + closeMatch[0].length);
      dangerousTagCloseRe = null;
      if (!remainder.trim()) {
        continue;
      }
      const cleanedRemainder = remainder
        .split(/(`[^`]+`)/gu)
        .map((part) =>
          part.length >= 2 && part.startsWith("`") && part.endsWith("`")
            ? part
            : sanitizeQuartzInlineOutsideCode(part, approvedSlugs),
        )
        .join("");
      if (cleanedRemainder.trim()) {
        prunedLines.push(cleanedRemainder);
      }
      continue;
    }

    // Check reference-style link definitions for private/unpublished or unsafe URI targets.
    const refMatch = MD_REF_LINK_DEF_RE.exec(rawLine);
    if (refMatch) {
      const refLabel = refMatch[1]!.replace(RAW_HTML_TAG_OPENER_RE, "&lt;");
      const refHref = (refMatch[2] ?? refMatch[3] ?? "").trim();
      if (/\.md(?:#.*)?$/iu.test(refHref)) {
        const resolved = resolveApprovedHrefSlug(refHref, approvedSlugs);
        if (!resolved) {
          continue;
        }
        prunedLines.push(
          `[${refLabel}]: ./${resolved.slug}.md${resolved.anchor}`,
        );
        continue;
      }
      const safeRefUrl = sanitizeSafeExternalUrl(refHref);
      if (!safeRefUrl) {
        continue;
      }
      prunedLines.push(`[${refLabel}]: ${safeRefUrl}`);
      continue;
    }

    // Split around inline code spans so legitimate inline code examples stay intact.
    const segments = rawLine.split(/(`[^`]+`)/gu);
    const outSegments: string[] = [];
    for (const part of segments) {
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
        outSegments.push(part);
        continue;
      }
      const strippedBlocks = part.replace(RAW_DANGEROUS_BLOCK_RE, "");
      const openMatch = RAW_DANGEROUS_OPEN_TAG_RE.exec(strippedBlocks);
      if (openMatch && openMatch[1] && !/\/\s*>$/u.test(openMatch[0])) {
        const before = strippedBlocks.slice(0, openMatch.index);
        if (before) {
          outSegments.push(
            sanitizeQuartzInlineOutsideCode(before, approvedSlugs),
          );
        }
        dangerousTagCloseRe = new RegExp(`</${openMatch[1]}\\s*>`, "iu");
        break;
      }
      outSegments.push(
        sanitizeQuartzInlineOutsideCode(strippedBlocks, approvedSlugs),
      );
    }
    prunedLines.push(outSegments.join(""));
  }

  const safeCollection =
    sanitizeGardenSlugSegment(page.collection) || "general";
  const fmLines = [
    "---",
    `title: ${yamlQuote(page.title || slug)}`,
    `slug: ${yamlQuote(slug)}`,
    `tags: [${yamlQuote(safeCollection)}]`,
    "draft: false",
  ];
  if (page.updated_at) {
    fmLines.push(`lastmod: ${yamlQuote(page.updated_at)}`);
  }
  fmLines.push("---");
  const body = prunedLines.join("\n").trimStart();
  const suffix = body.endsWith("\n") ? "" : "\n";
  return `${fmLines.join("\n")}\n\n${body}${suffix}`;
}

export function buildGardenBundle(
  bundle: GardenBundleFormat,
  pages: readonly GardenBundlePageInput[],
): BuiltGardenBundle {
  const slugByPageKey = allocateUniqueGardenSlugs(pages);
  const approvedSlugs = new Set<string>(slugByPageKey.values());
  const normalizedPages = pages.map((p) => ({
    ...p,
    resolvedSlug: slugByPageKey.get(p.page_key) ?? "wiki-page",
    safeCollection: sanitizeGardenSlugSegment(p.collection) || "general",
  }));

  const nodes: GardenGraphNode[] = normalizedPages.map((p) => ({
    slug: p.resolvedSlug,
    title: p.title || p.resolvedSlug,
    collection: p.safeCollection,
  }));
  const edges: GardenGraphEdge[] = [];
  const backlinksBySlug = new Map<string, GardenGraphNode[]>();
  const nodeBySlug = new Map(nodes.map((n) => [n.slug, n]));

  for (const p of normalizedPages) {
    const targets = extractOutboundApprovedSlugs(
      p.sanitized_markdown,
      approvedSlugs,
    );
    for (const target of targets) {
      if (target === p.resolvedSlug) continue;
      edges.push({ source: p.resolvedSlug, target });
      const list = backlinksBySlug.get(target) ?? [];
      const srcNode = nodeBySlug.get(p.resolvedSlug);
      if (srcNode && !list.some((item) => item.slug === srcNode.slug)) {
        list.push(srcNode);
        backlinksBySlug.set(target, list);
      }
    }
  }

  const searchIndex = normalizedPages.map((p) =>
    buildSearchEntry(p.resolvedSlug, p, approvedSlugs),
  );
  const graph = { nodes, edges };

  if (bundle === "static-html") {
    const files: GardenBundleFile[] = [
      { relativePath: "assets/style.css", content: buildStaticStylesheet() },
      { relativePath: "assets/garden.js", content: buildStaticClientScript() },
      {
        relativePath: "search-index.json",
        content: `${JSON.stringify(searchIndex, null, 2)}\n`,
      },
      {
        relativePath: "graph.json",
        content: `${JSON.stringify(graph, null, 2)}\n`,
      },
    ];

    const cardsHtml = searchIndex
      .map(
        (entry) =>
          `<a class="garden-card" href="./${escapeHtml(entry.slug)}.html"><strong>${escapeHtml(entry.title)}</strong><p>${escapeHtml(entry.excerpt || entry.collection)}</p></a>`,
      )
      .join("\n        ");

    const indexMainHtml = `<h1>Public Garden</h1>
      <p class="garden-meta">${normalizedPages.length} published page(s) in this frozen offline snapshot.</p>
      <div class="garden-card-grid">
        ${cardsHtml}
      </div>`;

    files.push({
      relativePath: "index.html",
      content: renderStaticHtmlShell({
        title: "Home",
        activeSlug: null,
        navPages: nodes,
        searchIndex,
        mainHtml: indexMainHtml,
      }),
    });

    for (const p of normalizedPages) {
      const bodyHtml = renderSafeGardenMarkdownHtml(
        p.sanitized_markdown,
        approvedSlugs,
      );
      const backlinks = backlinksBySlug.get(p.resolvedSlug) ?? [];
      const backlinksHtml =
        backlinks.length > 0
          ? `<section class="garden-backlinks"><h2>Backlinks</h2><ul>${backlinks
              .map(
                (b) =>
                  `<li><a href="./${escapeHtml(b.slug)}.html">${escapeHtml(b.title)}</a></li>`,
              )
              .join("")}</ul></section>`
          : "";

      const pageMainHtml = `<article>
        <div class="garden-meta">${escapeHtml(p.safeCollection)}${p.updated_at ? ` · ${escapeHtml(p.updated_at)}` : ""}</div>
        ${bodyHtml}
        ${backlinksHtml}
      </article>`;

      files.push({
        relativePath: `${p.resolvedSlug}.html`,
        content: renderStaticHtmlShell({
          title: p.title || p.resolvedSlug,
          activeSlug: p.resolvedSlug,
          navPages: nodes,
          searchIndex,
          mainHtml: pageMainHtml,
        }),
      });
    }

    return {
      bundle,
      files,
      pageSlugs: [...approvedSlugs],
      searchIndex,
      graph,
    };
  }

  if (bundle === "quartz") {
    const files: GardenBundleFile[] = [];
    const indexBullets = normalizedPages
      .map(
        (p) =>
          `- [[${p.safeCollection}/${p.resolvedSlug}|${p.title || p.resolvedSlug}]]`,
      )
      .join("\n");
    const indexMd = [
      "---",
      'title: "Public Garden"',
      "draft: false",
      "---",
      "",
      "# Public Garden",
      "",
      `> Public Snapshot Only (${PUBLIC_SNAPSHOT_BANNER_ZH})`,
      "",
      indexBullets,
      "",
    ].join("\n");
    files.push({ relativePath: "content/index.md", content: indexMd });

    for (const p of normalizedPages) {
      files.push({
        relativePath: `content/${p.safeCollection}/${p.resolvedSlug}.md`,
        content: sanitizeQuartzMarkdown(p, p.resolvedSlug, approvedSlugs),
      });
    }

    return {
      bundle,
      files,
      pageSlugs: [...approvedSlugs],
      searchIndex,
      graph,
    };
  }

  // Standard "markdown" bundle.
  const files: GardenBundleFile[] = normalizedPages.map((p) => ({
    relativePath: `${p.resolvedSlug}.md`,
    content: p.sanitized_markdown,
  }));
  return {
    bundle,
    files,
    pageSlugs: [...approvedSlugs],
    searchIndex,
    graph,
  };
}

/**
 * Runs secondary client-side secret scanning across every generated bundle file
 * before touching disk (fail-closed: zero files written on any finding).
 */
export function scanGardenBundleForSecrets(
  bundle: BuiltGardenBundle,
): readonly LocalSecretFinding[] {
  const findings: LocalSecretFinding[] = [];
  for (const file of bundle.files) {
    findings.push(
      ...scanTextForPotentialSecrets(file.relativePath, file.content),
    );
  }
  return findings;
}

export function resolveSafeBundleFilePath(
  outputDir: string,
  relativePath: string,
): string {
  if (
    !relativePath ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    relativePath.includes("\0")
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing unsafe Knowledge Garden output path: ${relativePath}.`,
    );
  }
  const segments = relativePath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new CliError(
        "invalid_input",
        `Refusing path traversal in Knowledge Garden output path: ${relativePath}.`,
      );
    }
  }
  const resolvedRoot = path.resolve(outputDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write Knowledge Garden output outside destination directory: ${resolvedTarget}.`,
    );
  }
  return resolvedTarget;
}

async function ensureSafeRootDirectory(resolvedRoot: string): Promise<string> {
  // Walk upward to find the nearest existing ancestor of resolvedRoot so we
  // reject symlinks at resolvedRoot itself or any newly-traversed parent before
  // creating missing directories (without tripping over OS-level system links
  // like macOS /var -> /private/var above already-existing temp roots).
  const missingSegments: string[] = [];
  let probe = resolvedRoot;
  while (true) {
    try {
      const info = await lstat(probe);
      if (info.isSymbolicLink()) {
        throw new CliError(
          "invalid_input",
          `Refusing to write through symbolic link directory: ${probe}.`,
        );
      }
      if (!info.isDirectory()) {
        throw new CliError(
          "invalid_input",
          `Expected directory along destination path: ${probe}.`,
        );
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new CliError(
          "invalid_input",
          `Destination root directory does not exist: ${resolvedRoot}.`,
        );
      }
      missingSegments.unshift(path.basename(probe));
      probe = parent;
    }
  }

  let cursor = probe;
  for (const seg of missingSegments) {
    cursor = path.join(cursor, seg);
    try {
      await mkdir(cursor, { recursive: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
        throw error;
      }
    }
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${cursor}.`,
      );
    }
    if (!info.isDirectory()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${cursor}.`,
      );
    }
  }
  return realpath(resolvedRoot);
}

async function assertNoSymlinkAncestors(
  rootDir: string,
  targetPath: string,
): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = await ensureSafeRootDirectory(resolvedRoot);

  const targetDir = path.dirname(path.resolve(targetPath));
  const rel = path.relative(resolvedRoot, targetDir);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new CliError(
      "invalid_input",
      `Refusing to write Knowledge Garden output outside destination directory: ${targetPath}.`,
    );
  }

  if (rel && rel !== ".") {
    let cursor = resolvedRoot;
    for (const seg of rel.split(path.sep)) {
      cursor = path.join(cursor, seg);
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink()) {
          throw new CliError(
            "invalid_input",
            `Refusing to traverse symbolic link directory: ${cursor}.`,
          );
        }
        if (!info.isDirectory()) {
          throw new CliError(
            "invalid_input",
            `Expected directory along destination path: ${cursor}.`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          await mkdir(cursor, { recursive: false });
          const created = await lstat(cursor);
          if (created.isSymbolicLink() || !created.isDirectory()) {
            throw new CliError(
              "invalid_input",
              `Refusing to traverse symbolic link directory: ${cursor}.`,
            );
          }
        } else {
          throw error;
        }
      }
    }
  }

  // Final realpath boundary check ensures targetDir stays strictly inside realRoot.
  const realTargetDir = await realpath(targetDir);
  const realRel = path.relative(realRoot, realTargetDir);
  if (
    realRel === ".." ||
    realRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRel)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write Knowledge Garden output outside destination directory: ${targetPath}.`,
    );
  }
}

/**
 * Writes one file strictly inside rootDir using O_NOFOLLOW and unconditional
 * symlink ancestor + realpath boundary verification, respecting --force.
 */
export async function writeGardenFileNoFollow(
  rootDir: string,
  targetPath: string,
  content: string,
  force: boolean,
): Promise<void> {
  await assertNoSymlinkAncestors(rootDir, targetPath);

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    (force ? fsConstants.O_TRUNC : fsConstants.O_EXCL) |
    (fsConstants.O_NOFOLLOW ?? 0);

  let handle;
  try {
    handle = await open(targetPath, openFlags, 0o644);
    await handle.writeFile(content, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      throw new CliError(
        "invalid_input",
        `Destination file already exists: ${targetPath}. Pass --force to overwrite.`,
      );
    }
    if (code === "ELOOP") {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link: ${targetPath}.`,
      );
    }
    throw new CliError(
      "invalid_input",
      `Could not write Public Garden file to ${targetPath}.`,
    );
  } finally {
    await handle?.close();
  }
}
