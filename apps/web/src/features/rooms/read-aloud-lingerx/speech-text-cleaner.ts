import type { ComponentProps } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";

import { stripPointChatEnvelopeForPreview } from "@/features/teamhub/point-chat-envelope";

import { normalizeAgentReplyMarkdown } from "../markdown/normalize-agent-reply-markdown";
import { remarkAutolinkCjkBoundary } from "../markdown/remark-autolink-cjk-boundary";

export type SpeechLanguage = "zh" | "en";

export interface CleanMarkdownForReadAloudOptions {
  readonly fallbackLanguage?: SpeechLanguage;
}

export interface CleanedReadAloudText {
  readonly hasCodeBlock: boolean;
  readonly hasLongTable: boolean;
  readonly language: SpeechLanguage;
  readonly onlyOmittedContent: boolean;
  readonly text: string;
}

const CITATION_MARKER = /\uE200cite\uE202[^\uE200\uE201]*\uE201/gu;
const CJK_IDEOGRAPH = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/gu;
const ASCII_LATIN = /[A-Za-z]/gu;
// Stop bare URLs cleanly before whitespace, angle/closing brackets, quotes,
// CJK ideographs, and full-width/Chinese punctuation so trailing Chinese text
// is never swallowed.
const BARE_URL_RE =
  /https?:\/\/[^\s<>\]"'\u2018-\u201F\u2014\u2026\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/giu;
const IMAGE_FILENAME_ALT_RE =
  /^[A-Za-z0-9_./-]+\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/i;

const CODE_BLOCK_SENTINEL = "\uE301CODE_BLOCK\uE302";
const MAX_SHORT_TABLE_BODY_ROWS = 3;
const MAX_SHORT_TABLE_COLUMNS = 4;
const MAX_SHORT_TABLE_CHARS = 220;
const MAX_TABLE_HEADER_CHARS = 120;

export const MAX_SYSTEM_SPEECH_CHUNK_CHARS = 200;

// Localized spoken transitions expressed via Unicode escapes to comply with
// the repository's English-only source invariant.
const SPOKEN_TRANSITIONS: Readonly<
  Record<
    SpeechLanguage,
    {
      readonly codeBlockOmitted: string;
      readonly longTableOmitted: string;
      readonly tableColumnsPrefix: string;
      readonly cellSeparator: string;
      readonly sentenceEnd: string;
    }
  >
> = {
  en: {
    cellSeparator: ", ",
    codeBlockOmitted: "Code block omitted.",
    longTableOmitted: "Long table omitted.",
    sentenceEnd: ".",
    tableColumnsPrefix: "Table columns: ",
  },
  zh: {
    cellSeparator: "\u3001",
    codeBlockOmitted:
      "\u6b64\u5904\u5305\u542b\u4e00\u6bb5\u4ee3\u7801\uff0c\u5df2\u7565\u8fc7\u3002",
    longTableOmitted:
      "\u6b64\u5904\u8868\u683c\u8f83\u957f\uff0c\u5df2\u7565\u8fc7\u8be6\u7ec6\u5185\u5bb9\u3002",
    sentenceEnd: "\u3002",
    tableColumnsPrefix: "\u8868\u683c\u6807\u9898\uff1a",
  },
};

interface TableSegment {
  readonly kind: "table";
  readonly headerCells: readonly string[];
  readonly bodyRows: readonly (readonly string[])[];
}

interface TextSegment {
  readonly kind: "text";
  readonly text: string;
}

interface CodeBlockSegment {
  readonly kind: "code_block";
}

type ParsedSegment = CodeBlockSegment | TableSegment | TextSegment;

interface MdastNode {
  readonly alt?: string | null;
  readonly children?: readonly MdastNode[];
  readonly identifier?: string | null;
  readonly type: string;
  readonly url?: string | null;
  readonly value?: string | null;
}

type RemarkPluginList = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;

// Exact same CommonMark + GFM + CJK + line-break + CJK autolink boundary
// remark plugin pipeline used by `MessageMarkdown` for assistant replies.
const BASE_REMARK_PLUGINS: RemarkPluginList = [
  remarkBreaks,
  remarkCjkFriendly,
  [remarkGfm, { singleTilde: false }],
  remarkAutolinkCjkBoundary,
];

function parseMarkdownToMdast(markdown: string): MdastNode | null {
  let captured: MdastNode | null = null;
  const capturePlugin = () => (tree: MdastNode) => {
    captured = tree;
    // Short-circuit remark-rehype & JSX conversion by returning an empty root.
    return { children: [], type: "root" };
  };
  ReactMarkdown({
    children: markdown,
    remarkPlugins: [...BASE_REMARK_PLUGINS, capturePlugin],
  });
  return captured;
}

function stripBareUrl(raw: string): string {
  // Preserve sentence-ending punctuation and unmatched closing parens after a
  // bare URL, while discarding balanced parens that belong to the URL itself.
  let end = raw.length;
  let openParens = 0;
  let closeParens = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "(") openParens += 1;
    else if (raw[i] === ")") closeParens += 1;
  }
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (ch === ")") {
      if (closeParens > openParens) {
        closeParens -= 1;
        end -= 1;
        continue;
      }
      break;
    }
    if (/[.,!?;:'"\]}]/u.test(ch)) {
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(end);
}

function shouldDiscardImageAlt(alt: string): boolean {
  const trimmed = alt.trim();
  if (!trimmed) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return IMAGE_FILENAME_ALT_RE.test(trimmed);
}

function isRawMailtoAutolink(node: MdastNode): boolean {
  if (node.type !== "link" || typeof node.url !== "string") return false;
  if (!/^mailto:/i.test(node.url)) return false;
  if (!node.children || node.children.length !== 1) return false;
  const child = node.children[0];
  if (child?.type !== "text" || typeof child.value !== "string") return false;
  const normalizedUrl = node.url.toLowerCase();
  const normalizedText = child.value.toLowerCase();
  return (
    normalizedText === normalizedUrl ||
    `mailto:${normalizedText}` === normalizedUrl
  );
}

function normalizeFootnoteId(identifier: string | null | undefined): string {
  // Match `mdast-util-to-hast`'s `String(node.identifier).toUpperCase()` key
  // normalization verbatim (without `.trim()`, because JS `.trim()` strips
  // Unicode whitespace like U+3000 / U+00A0 that CommonMark preserves as
  // distinct footnote identifier characters).
  return typeof identifier === "string" && identifier.length > 0
    ? identifier.toUpperCase()
    : "";
}

/**
 * Extracts readable spoken prose from an inline mdast subtree using an explicit
 * iterative stack (zero JS recursion depth, safe for arbitrary nesting).
 * Records any `footnoteReference` identifiers in document encounter order.
 */
function extractInlineText(
  container: MdastNode,
  onFootnoteReference?: (identifier: string) => void,
): string {
  const parts: string[] = [];
  const stack: MdastNode[] = [];
  if (container.children) {
    for (let i = container.children.length - 1; i >= 0; i -= 1) {
      stack.push(container.children[i]!);
    }
  }

  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case "text": {
        if (typeof node.value === "string" && node.value.length > 0) {
          parts.push(node.value.replace(BARE_URL_RE, stripBareUrl));
        }
        break;
      }
      case "inlineCode": {
        if (typeof node.value === "string" && node.value.length > 0) {
          parts.push(node.value);
        }
        break;
      }
      case "break": {
        parts.push(" ");
        break;
      }
      case "image": {
        const alt = typeof node.alt === "string" ? node.alt : "";
        if (alt && !shouldDiscardImageAlt(alt)) {
          parts.push(alt.replace(BARE_URL_RE, stripBareUrl));
        }
        break;
      }
      case "footnoteReference": {
        const id = normalizeFootnoteId(node.identifier);
        if (id) onFootnoteReference?.(id);
        break;
      }
      case "html": {
        break;
      }
      case "link": {
        if (isRawMailtoAutolink(node)) break;
        if (node.children) {
          for (let i = node.children.length - 1; i >= 0; i -= 1) {
            stack.push(node.children[i]!);
          }
        }
        break;
      }
      default: {
        if (node.children) {
          for (let i = node.children.length - 1; i >= 0; i -= 1) {
            stack.push(node.children[i]!);
          }
        }
        break;
      }
    }
  }

  return parts
    .join("")
    .replace(/\s+/gu, " ")
    .replace(/\s+([\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f])/gu, "$1")
    .trim();
}

/**
 * Walks the parsed `mdast` tree iteratively (zero recursion depth) so every
 * CommonMark + GFM construct — nested blockquotes, nested lists, lazy
 * continuations, indented/fenced code blocks, tables, links, images, and
 * referenced-only footnotes — matches `MessageMarkdown`'s rendered output 1:1.
 */
function extractSegmentsFromMdast(root: MdastNode | null): ParsedSegment[] {
  if (!root) return [];
  const segments: ParsedSegment[] = [];
  const footnoteDefinitions = new Map<string, MdastNode>();
  const referencedFootnoteIds: string[] = [];
  const seenFootnoteIds = new Set<string>();

  // Pass 1: iterative pre-order scan of the ENTIRE mdast tree (including
  // descending into nested footnoteDefinition subtrees) so nested definitions
  // like `[^x]: unused\n\n    [^a]: Visible\n\n[^a]: Hidden` are indexed in
  // exact document order with first-definition-wins semantics.
  const indexStack: MdastNode[] = [root];
  while (indexStack.length > 0) {
    const node = indexStack.pop()!;
    if (node.type === "footnoteDefinition") {
      const id = normalizeFootnoteId(node.identifier);
      if (id && !footnoteDefinitions.has(id)) {
        footnoteDefinitions.set(id, node);
      }
    }
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        indexStack.push(node.children[i]!);
      }
    }
  }

  const recordFootnoteReference = (id: string) => {
    if (seenFootnoteIds.has(id)) return;
    seenFootnoteIds.add(id);
    referencedFootnoteIds.push(id);
  };

  const walkBlockSubtree = (entry: MdastNode) => {
    const stack: MdastNode[] = [entry];
    while (stack.length > 0) {
      const node = stack.pop()!;
      switch (node.type) {
        case "code": {
          segments.push({ kind: "code_block" });
          break;
        }
        case "footnoteDefinition": {
          // Never read footnote definitions inline (including nested ones);
          // only definitions referenced via `footnoteReference` are expanded
          // in Pass 3 below.
          break;
        }
        case "thematicBreak":
        case "definition":
        case "html": {
          break;
        }
        case "table": {
          const rows = node.children ?? [];
          if (rows.length === 0) break;
          const parsedRows: string[][] = [];
          for (const row of rows) {
            if (row.type !== "tableRow" || !row.children) continue;
            const cells = row.children
              .map((cell) => extractInlineText(cell, recordFootnoteReference))
              .filter((cell) => cell.length > 0);
            parsedRows.push(cells);
          }
          const headerCells = parsedRows[0] ?? [];
          const bodyRows = parsedRows.slice(1).filter((row) => row.length > 0);
          if (headerCells.length > 0 || bodyRows.length > 0) {
            segments.push({
              bodyRows,
              headerCells,
              kind: "table",
            });
          }
          break;
        }
        case "heading": {
          const plain = extractInlineText(node, recordFootnoteReference);
          if (!plain) break;
          if (!/[.!?\u3002\uff01\uff1f:;\uff1a\uff1b]$/u.test(plain)) {
            const headingLang = detectPrimarySpeechLanguage(plain, "en");
            segments.push({
              kind: "text",
              text: `${plain}${SPOKEN_TRANSITIONS[headingLang].sentenceEnd}`,
            });
          } else {
            segments.push({ kind: "text", text: plain });
          }
          break;
        }
        case "paragraph": {
          const plain = extractInlineText(node, recordFootnoteReference);
          if (plain) {
            segments.push({ kind: "text", text: plain });
          }
          break;
        }
        default: {
          if (node.children) {
            for (let i = node.children.length - 1; i >= 0; i -= 1) {
              stack.push(node.children[i]!);
            }
          }
          break;
        }
      }
    }
  };

  walkBlockSubtree(root);

  // Append only footnotes actually referenced in the rendered document (including
  // transitive footnote-to-footnote references, deduplicated against cycles).
  for (let i = 0; i < referencedFootnoteIds.length; i += 1) {
    const def = footnoteDefinitions.get(referencedFootnoteIds[i]!);
    if (!def?.children) continue;
    for (const child of def.children) {
      walkBlockSubtree(child);
    }
  }

  return segments;
}

/**
 * Determines whether a reply should be spoken with Chinese or English voice
 * and spoken transitions, giving CJK ideographs word-equivalent weight so
 * Chinese prose containing technical English identifiers stays `"zh"`.
 */
export function detectPrimarySpeechLanguage(
  text: string,
  fallback: SpeechLanguage = "en",
): SpeechLanguage {
  const withoutUrls = text.replace(BARE_URL_RE, " ");
  const cjkCount = withoutUrls.match(CJK_IDEOGRAPH)?.length ?? 0;
  const latinCount = withoutUrls.match(ASCII_LATIN)?.length ?? 0;
  if (cjkCount === 0 && latinCount === 0) return fallback;
  if (cjkCount > 0 && cjkCount * 3 >= latinCount) return "zh";
  return "en";
}

/**
 * Cleans an Assistant Markdown reply into natural, listenable prose before
 * local or system speech playback using the exact same `ReactMarkdown` +
 * `remarkGfm` + `remarkBreaks` + `remarkCjkFriendly` AST parser that renders
 * Room Chat messages:
 * - strips Markdown syntax (`#`, `**`, `*`, backticks, `>`, list markers, URLs)
 * - replaces fenced and indented code blocks (at any container/lazy-continuation
 *   depth) with a concise natural transition
 * - summarizes long Markdown tables to their column headers or an omission note
 * - safely handles empty, punctuation-only, image-only, and code-only replies
 */
export function cleanMarkdownForReadAloud(
  markdown: string | null | undefined,
  options?: CleanMarkdownForReadAloudOptions,
): CleanedReadAloudText {
  const fallbackLanguage = options?.fallbackLanguage ?? "en";
  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    return {
      hasCodeBlock: false,
      hasLongTable: false,
      language: fallbackLanguage,
      onlyOmittedContent: false,
      text: "",
    };
  }

  const preprocessed = normalizeAgentReplyMarkdown(
    stripPointChatEnvelopeForPreview(markdown).replace(CITATION_MARKER, ""),
  );

  const segments = extractSegmentsFromMdast(parseMarkdownToMdast(preprocessed));

  let hasCodeBlock = false;
  let hasLongTable = false;
  const proseSamples: string[] = [];

  for (const segment of segments) {
    if (segment.kind === "code_block") {
      hasCodeBlock = true;
    } else if (segment.kind === "text") {
      proseSamples.push(segment.text);
    } else if (segment.kind === "table") {
      proseSamples.push(segment.headerCells.join(" "));
      for (const row of segment.bodyRows) {
        proseSamples.push(row.join(" "));
      }
    }
  }

  const language = detectPrimarySpeechLanguage(
    proseSamples.join(" "),
    fallbackLanguage,
  );
  const transitions = SPOKEN_TRANSITIONS[language];

  const outputParts: string[] = [];
  let hasProse = false;
  let lastWasCodeBlock = false;

  for (const segment of segments) {
    if (segment.kind === "code_block") {
      if (!lastWasCodeBlock) {
        outputParts.push(CODE_BLOCK_SENTINEL);
        lastWasCodeBlock = true;
      }
      continue;
    }
    lastWasCodeBlock = false;

    if (segment.kind === "text") {
      const normalized = segment.text.trim();
      if (normalized) {
        hasProse = true;
        outputParts.push(normalized);
      }
      continue;
    }

    const totalChars =
      segment.headerCells.join(" ").length +
      segment.bodyRows.reduce((sum, row) => sum + row.join(" ").length, 0);
    const isLongTable =
      segment.bodyRows.length > MAX_SHORT_TABLE_BODY_ROWS ||
      segment.headerCells.length > MAX_SHORT_TABLE_COLUMNS ||
      totalChars > MAX_SHORT_TABLE_CHARS;

    if (isLongTable) {
      hasLongTable = true;
      const headerLine = segment.headerCells
        .filter(Boolean)
        .join(transitions.cellSeparator);
      if (headerLine && headerLine.length <= MAX_TABLE_HEADER_CHARS) {
        hasProse = true;
        outputParts.push(
          `${transitions.tableColumnsPrefix}${ensureSentenceEnd(headerLine, transitions.sentenceEnd)}`,
        );
      }
      outputParts.push(transitions.longTableOmitted);
    } else {
      const rowsToSpeak = [segment.headerCells, ...segment.bodyRows].map(
        (cells) => cells.filter(Boolean).join(transitions.cellSeparator),
      );
      for (const rowText of rowsToSpeak) {
        if (!rowText) continue;
        hasProse = true;
        outputParts.push(ensureSentenceEnd(rowText, transitions.sentenceEnd));
      }
    }
  }

  const joined = outputParts
    .map((part) =>
      part === CODE_BLOCK_SENTINEL ? transitions.codeBlockOmitted : part,
    )
    .join(" ")
    .replace(/\s+/gu, " ")
    .replace(/\s+([\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f])/gu, "$1")
    .trim();

  return {
    hasCodeBlock,
    hasLongTable,
    language,
    onlyOmittedContent: !hasProse && joined.length > 0,
    text: joined,
  };
}

/**
 * Splits cleaned text into bounded short-sentence chunks (default <= 200 chars)
 * on sentence and clause boundaries so `window.speechSynthesis` on Chromium and
 * macOS never stalls on long utterances.
 */
export function splitSystemSpeechChunks(
  text: string,
  maxChars: number = MAX_SYSTEM_SPEECH_CHUNK_CHARS,
): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const sentences = normalized
    .split(/(?<=[.!?\u3002\uff01\uff1f\n])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const bounded: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= limit) {
      bounded.push(sentence);
    } else {
      bounded.push(...splitLongSentence(sentence, limit));
    }
  }

  return packChunksByChars(bounded, limit);
}

function ensureSentenceEnd(text: string, ending: string): string {
  if (!text) return "";
  if (/[.!?\u3002\uff01\uff1f;:\uff1b\uff1a]$/u.test(text)) return text;
  return `${text}${ending}`;
}

function joinChunks(left: string, right: string): string {
  if (!left) return right;
  const lastCode = left.codePointAt(left.length - 1) ?? 0;
  return lastCode > 0x7f ? `${left}${right}` : `${left} ${right}`;
}

function sliceByCodePoints(text: string, maxChars: number): string[] {
  const result: string[] = [];
  let buffer = "";
  for (const ch of text) {
    if (buffer.length > 0 && buffer.length + ch.length > maxChars) {
      const trimmed = buffer.trim();
      if (trimmed) result.push(trimmed);
      buffer = ch;
    } else {
      buffer += ch;
    }
  }
  const tail = buffer.trim();
  if (tail) result.push(tail);
  return result;
}

function splitLongSentence(sentence: string, maxChars: number): string[] {
  const clauses = sentence
    .split(/(?<=[,;:\u3001\uff0c\uff1b\uff1a\u2014])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const pieces: string[] = [];
  for (const clause of clauses) {
    if (clause.length <= maxChars) {
      pieces.push(clause);
      continue;
    }
    const words = clause.split(/\s+/u).filter((part) => part.length > 0);
    if (words.length > 1) {
      let current = "";
      for (const word of words) {
        if (word.length > maxChars) {
          if (current) {
            pieces.push(current);
            current = "";
          }
          pieces.push(...sliceByCodePoints(word, maxChars));
          continue;
        }
        const candidate = current ? `${current} ${word}` : word;
        if (candidate.length > maxChars) {
          if (current) pieces.push(current);
          current = word;
        } else {
          current = candidate;
        }
      }
      if (current) pieces.push(current);
    } else {
      pieces.push(...sliceByCodePoints(clause, maxChars));
    }
  }
  return pieces;
}

function packChunksByChars(parts: readonly string[], limit: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const candidate = joinChunks(current, trimmed);
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = trimmed;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
