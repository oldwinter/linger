import { writeClipboardText } from "@/lib/clipboard";

import { normalizeTableCellAlign } from "./table-cell-align";

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const HTML_ESCAPE_RE = /[&<>"']/g;
// eslint-disable-next-line no-control-regex -- Intentionally strip ASCII control chars before URL scheme checks.
const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]+/g;
const EXPLICIT_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;
const ALLOWED_HREF_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

const DROPPED_SUBTREE_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "svg",
  "math",
]);

const INLINE_ALLOWED_TAGS = new Set(["strong", "em", "del", "code"]);

const TABLE_INLINE_STYLE =
  "border-collapse:collapse;color:#1f2328;background-color:#ffffff;";
const TH_BASE_STYLE =
  "background-color:#f6f8fa;font-weight:600;border:1px solid #d0d7de;padding:6px 10px;";
const TD_BASE_STYLE = "border:1px solid #d0d7de;padding:6px 10px;";
const CODE_INLINE_STYLE =
  "font-family:monospace;color:#1f2328;background-color:#f6f8fa;padding:1px 4px;border-radius:3px;";
const LINK_INLINE_STYLE = "color:#0969da;text-decoration:underline;";

export interface SerializedTablePayload {
  readonly html: string;
  readonly tsv: string;
}

export interface TableClipboardResult extends SerializedTablePayload {
  readonly mode: "rich" | "plain";
}

/** Single-pass O(n) HTML entity escaper for text nodes and attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(HTML_ESCAPE_RE, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

/**
 * Strips ASCII control characters and whitespace before validating against the
 * strict protocol whitelist (`https:`, `http:`, `mailto:`). Rejects protocol-
 * relative URLs, relative paths, and dangerous schemes.
 */
export function sanitizeTableHref(
  rawHref: string | null | undefined,
): string | null {
  if (!rawHref) return null;
  const cleaned = rawHref.replace(ASCII_CONTROL_RE, "").trim();
  if (!cleaned || cleaned.startsWith("//")) return null;
  const match = EXPLICIT_SCHEME_RE.exec(cleaned);
  if (!match) return null;
  const protocol = `${match[1]!.toLowerCase()}:`;
  if (!ALLOWED_HREF_PROTOCOLS.has(protocol)) return null;
  try {
    const parsed = new URL(cleaned);
    if (!ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)) return null;
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.hostname
    ) {
      return null;
    }
    if (parsed.protocol === "mailto:" && !parsed.pathname.trim()) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function serializeInlineNodes(nodes: NodeListOf<ChildNode>): string {
  let out = "";
  for (const node of nodes) {
    if (node.nodeType === 3) {
      out += escapeHtml(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (DROPPED_SUBTREE_TAGS.has(tag)) continue;
    if (tag === "br") {
      out += "<br>";
      continue;
    }
    if (tag === "a") {
      const inner = serializeInlineNodes(el.childNodes);
      const safeHref = sanitizeTableHref(el.getAttribute("href"));
      if (safeHref) {
        out += `<a href="${escapeHtml(safeHref)}" style="${LINK_INLINE_STYLE}">${inner}</a>`;
      } else {
        out += inner;
      }
      continue;
    }
    if (INLINE_ALLOWED_TAGS.has(tag)) {
      const inner = serializeInlineNodes(el.childNodes);
      if (tag === "code") {
        out += `<code style="${CODE_INLINE_STYLE}">${inner}</code>`;
      } else {
        out += `<${tag}>${inner}</${tag}>`;
      }
      continue;
    }
    // Unwrap benign unknown wrapper tags (such as span, mark, button, div)
    // while keeping only their safe serialized descendants.
    out += serializeInlineNodes(el.childNodes);
  }
  return out;
}

function extractSafeCellPlainText(nodes: NodeListOf<ChildNode>): string {
  let out = "";
  for (const node of nodes) {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (DROPPED_SUBTREE_TAGS.has(tag)) continue;
    if (tag === "br") {
      out += " ";
      continue;
    }
    out += extractSafeCellPlainText(el.childNodes);
  }
  return out;
}

function normalizeTsvCell(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

function readCellAlign(cell: Element): "left" | "center" | "right" | undefined {
  const inlineAlign =
    "style" in cell && cell.style && typeof cell.style === "object"
      ? (cell as HTMLElement).style.textAlign
      : undefined;
  return (
    normalizeTableCellAlign(inlineAlign) ??
    normalizeTableCellAlign(cell.getAttribute("align"))
  );
}

function serializeRow(row: Element): { html: string; tsvCells: string[] } {
  let cellsHtml = "";
  const tsvCells: string[] = [];
  for (const child of row.children) {
    const tag = child.tagName.toLowerCase();
    if (tag !== "th" && tag !== "td") continue;
    const align = readCellAlign(child);
    const baseStyle = tag === "th" ? TH_BASE_STYLE : TD_BASE_STYLE;
    const style = align ? `${baseStyle}text-align:${align};` : baseStyle;
    const innerHtml = serializeInlineNodes(child.childNodes);
    cellsHtml += `<${tag} style="${style}">${innerHtml}</${tag}>`;
    tsvCells.push(normalizeTsvCell(extractSafeCellPlainText(child.childNodes)));
  }
  return {
    html: cellsHtml ? `<tr>${cellsHtml}</tr>` : "",
    tsvCells,
  };
}

function serializeSectionRows(section: Element): {
  html: string;
  tsvRows: string[];
} {
  let rowsHtml = "";
  const tsvRows: string[] = [];
  for (const child of section.children) {
    if (child.tagName.toLowerCase() !== "tr") continue;
    const serialized = serializeRow(child);
    if (serialized.html) {
      rowsHtml += serialized.html;
      tsvRows.push(serialized.tsvCells.join("\t"));
    }
  }
  return { html: rowsHtml, tsvRows };
}

/**
 * Walks a rendered `<table>` DOM tree (never reading `innerHTML`) and produces
 * document-safe light-mode HTML plus a clean TSV plain-text representation.
 */
export function serializeTableElement(
  table: HTMLTableElement,
): SerializedTablePayload {
  let sectionsHtml = "";
  const tsvRows: string[] = [];
  let looseRowsHtml = "";

  for (const child of table.children) {
    const tag = child.tagName.toLowerCase();
    if (tag === "thead" || tag === "tbody") {
      const section = serializeSectionRows(child);
      if (section.html) {
        sectionsHtml += `<${tag}>${section.html}</${tag}>`;
        tsvRows.push(...section.tsvRows);
      }
      continue;
    }
    if (tag === "tr") {
      const row = serializeRow(child);
      if (row.html) {
        looseRowsHtml += row.html;
        tsvRows.push(row.tsvCells.join("\t"));
      }
    }
  }

  if (looseRowsHtml) {
    sectionsHtml += `<tbody>${looseRowsHtml}</tbody>`;
  }

  return {
    html: `<table style="${TABLE_INLINE_STYLE}">${sectionsHtml}</table>`,
    tsv: tsvRows.join("\n"),
  };
}

/**
 * Copies a rendered chat table as both rich HTML (`text/html`) and TSV
 * (`text/plain`), gracefully falling back to plain-text TSV when `ClipboardItem`
 * or `navigator.clipboard.write` is unavailable or fails.
 */
export async function copyTableElementToClipboard(
  table: HTMLTableElement,
): Promise<TableClipboardResult> {
  const { html, tsv } = serializeTableElement(table);
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  ) {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([tsv], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      return { html, mode: "rich", tsv };
    } catch {
      // Fall back to plain-text TSV when rich clipboard writes are blocked.
    }
  }
  await writeClipboardText(tsv);
  return { html, mode: "plain", tsv };
}
