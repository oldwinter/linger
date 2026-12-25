/**
 * Pure structural Markdown analyzer for Simple Mode's Concise reply rhythm.
 *
 * Splits complex Agent replies into:
 * 1. A short-sentence bottom-line lead block,
 * 2. Dedicated preview cards for structured visual blocks (Mermaid diagrams,
 *    GFM tables, and multi-line fenced code blocks),
 * 3. Collapsible remaining details, and
 * 4. Clickable follow-up chips derived strictly from Markdown checklist /
 *    ordered-step syntax (never by matching natural-language prose keywords).
 */

export type ConciseVisualBlockKind = "diagram" | "table" | "code";

export interface ConciseVisualCard {
  readonly sourceStart: number;
  readonly id: string;
  readonly kind: ConciseVisualBlockKind;
  readonly language?: string;
  readonly lineCount: number;
  readonly markdown: string;
}

export interface ConciseActionChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export interface ConciseReplyStructure {
  readonly condensed: boolean;
  readonly leadMarkdown: string;
  readonly leadSourceStart?: number;
  readonly detailMarkdown: string;
  readonly detailSectionCount: number;
  readonly detailCharCount: number;
  readonly visualCards: readonly ConciseVisualCard[];
  readonly actionChips: readonly ConciseActionChip[];
}

interface ParsedBlock {
  readonly sourceStart?: number;
  readonly kind:
    | "paragraph"
    | "heading"
    | "list"
    | "table"
    | "code"
    | "diagram"
    | "quote";
  readonly language?: string;
  readonly lines: readonly string[];
  readonly markdown: string;
}

const SHORT_BODY_MAX_CHARS = 240;
const LEAD_TARGET_CHARS = 220;
const CODE_CARD_MIN_LINES = 5;
const MAX_VISUAL_CARDS = 4;
const MAX_ACTION_CHIPS = 3;
const MAX_CHIP_LABEL_CHARS = 64;

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^[ \t]{0,3}#{1,6}\s+\S/;
const LIST_ITEM_RE = /^[ \t]{0,3}(?:[-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^[ \t]{0,3}>/;
const TABLE_SEPARATOR_RE =
  /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;
const TASK_LIST_ITEM_RE = /^[ \t]{0,3}[-*+]\s+\[[ \t]\]\s+(.+)$/;
const ORDERED_STEP_ITEM_RE = /^[ \t]{0,3}\d+[.)]\s+(.+)$/;

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index];
  const sep = lines[index + 1];
  if (!header || !sep) return false;
  return header.includes("|") && TABLE_SEPARATOR_RE.test(sep);
}

function parseMarkdownBlocks(raw: string): ParsedBlock[] {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const starts = [0];
  for (const match of raw.matchAll(/\r\n?|\n/g)) {
    starts.push(match.index + match[0].length);
  }
  const lines = normalized.split("\n");
  const blocks: ParsedBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const sourceStart = starts[index]!;
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const fenceChar = marker[0]!;
      const fenceLen = marker.length;
      const info = (fenceMatch[2] ?? "").trim();
      const language = info.split(/\s+/)[0]?.toLowerCase() || undefined;
      const blockLines: string[] = [line];
      index += 1;
      while (index < lines.length) {
        const nextLine = lines[index] ?? "";
        blockLines.push(nextLine);
        index += 1;
        const trimmed = nextLine.trim();
        if (
          trimmed.length >= fenceLen &&
          trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          [...trimmed].every((ch) => ch === fenceChar)
        ) {
          break;
        }
      }
      blocks.push({
        kind: language === "mermaid" ? "diagram" : "code",
        sourceStart,
        language,
        lines: blockLines,
        markdown: blockLines.join("\n"),
      });
      continue;
    }

    if (isTableStart(lines, index)) {
      const blockLines: string[] = [lines[index]!, lines[index + 1]!];
      index += 2;
      while (index < lines.length) {
        const nextLine = lines[index] ?? "";
        if (!nextLine.trim() || !nextLine.includes("|")) break;
        blockLines.push(nextLine);
        index += 1;
      }
      blocks.push({
        kind: "table",
        sourceStart,
        lines: blockLines,
        markdown: blockLines.join("\n"),
      });
      continue;
    }

    if (HEADING_RE.test(line)) {
      blocks.push({
        kind: "heading",
        lines: [line],
        markdown: line,
      });
      index += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const blockLines: string[] = [];
      while (index < lines.length && QUOTE_RE.test(lines[index] ?? "")) {
        blockLines.push(lines[index]!);
        index += 1;
      }
      blocks.push({
        kind: "quote",
        lines: blockLines,
        markdown: blockLines.join("\n"),
      });
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const blockLines: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (!current.trim()) break;
        if (
          FENCE_OPEN_RE.test(current) ||
          HEADING_RE.test(current) ||
          isTableStart(lines, index)
        ) {
          break;
        }
        blockLines.push(current);
        index += 1;
      }
      blocks.push({
        kind: "list",
        lines: blockLines,
        markdown: blockLines.join("\n"),
      });
      continue;
    }

    const blockLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (
        !current.trim() ||
        FENCE_OPEN_RE.test(current) ||
        HEADING_RE.test(current) ||
        QUOTE_RE.test(current) ||
        LIST_ITEM_RE.test(current) ||
        isTableStart(lines, index)
      ) {
        break;
      }
      blockLines.push(current);
      index += 1;
    }
    blocks.push({
      kind: "paragraph",
      lines: blockLines,
      markdown: blockLines.join("\n"),
    });
  }

  return blocks;
}

/**
 * Splits a long single paragraph cleanly at a sentence boundary (., !, ?, or
 * CJK sentence punctuation) without breaking inline Markdown links or code.
 */
function splitLongParagraphLead(paragraph: string): {
  readonly lead: string;
  readonly rest: string;
} | null {
  if (paragraph.length <= LEAD_TARGET_CHARS) return null;
  let inCode = false;
  let bracketDepth = 0;
  let parenDepth = 0;
  let sentenceCount = 0;
  let splitIndex = -1;

  for (let i = 0; i < paragraph.length; i += 1) {
    const ch = paragraph[i]!;
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (bracketDepth > 0 || parenDepth > 0) continue;

    const isCjkEnd = ch === "。" || ch === "！" || ch === "？";
    const next = paragraph[i + 1];
    const isLatinEnd =
      (ch === "." || ch === "!" || ch === "?") &&
      (next === undefined || /\s/.test(next));
    if (isCjkEnd || isLatinEnd) {
      sentenceCount += 1;
      if (i + 1 >= 36 && (sentenceCount >= 2 || i + 1 >= 110)) {
        splitIndex = i + 1;
        break;
      }
      if (splitIndex === -1 && i + 1 >= 24) {
        splitIndex = i + 1;
      }
    }
  }

  if (splitIndex <= 0 || splitIndex >= paragraph.length - 16) return null;
  const lead = paragraph.slice(0, splitIndex).trim();
  const rest = paragraph.slice(splitIndex).trim();
  if (!lead || !rest) return null;
  return { lead, rest };
}

function cleanInlineLabel(text: string): string {
  const stripped = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length <= MAX_CHIP_LABEL_CHARS) return stripped;
  return `${stripped.slice(0, MAX_CHIP_LABEL_CHARS - 1).trimEnd()}…`;
}

function extractStructuralActionChips(
  blocks: readonly ParsedBlock[],
): ConciseActionChip[] {
  const chips: ConciseActionChip[] = [];
  const seen = new Set<string>();

  // Priority 1: Explicit Markdown task checkboxes (`- [ ] ...`).
  for (const block of blocks) {
    if (block.kind !== "list") continue;
    for (const line of block.lines) {
      const match = TASK_LIST_ITEM_RE.exec(line);
      if (!match) continue;
      const cleaned = cleanInlineLabel(match[1] ?? "");
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      chips.push({
        id: `task-${chips.length}`,
        label: cleaned,
        prompt: cleaned,
      });
      if (chips.length >= MAX_ACTION_CHIPS) return chips;
    }
  }

  // Priority 2: Ordered steps (`1. ...`) in the last list block when present.
  const lastList = [...blocks].reverse().find((block) => block.kind === "list");
  if (lastList && chips.length === 0) {
    for (const line of lastList.lines) {
      const match = ORDERED_STEP_ITEM_RE.exec(line);
      if (!match) continue;
      const cleaned = cleanInlineLabel(match[1] ?? "");
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      chips.push({
        id: `step-${chips.length}`,
        label: cleaned,
        prompt: cleaned,
      });
      if (chips.length >= MAX_ACTION_CHIPS) return chips;
    }
  }

  return chips;
}

export function analyzeConciseReply(body: string): ConciseReplyStructure {
  const trimmed = body.trim();
  if (!trimmed) {
    return {
      condensed: false,
      leadMarkdown: "",
      detailMarkdown: "",
      detailSectionCount: 0,
      detailCharCount: 0,
      visualCards: [],
      actionChips: [],
    };
  }

  const blocks = parseMarkdownBlocks(body);
  if (blocks.length === 0) {
    return {
      condensed: false,
      leadMarkdown: trimmed,
      detailMarkdown: "",
      detailSectionCount: 0,
      detailCharCount: 0,
      visualCards: [],
      actionChips: [],
    };
  }

  const visualCards: ConciseVisualCard[] = [];
  const visualIndices = new Set<number>();
  blocks.forEach((block, index) => {
    if (visualCards.length >= MAX_VISUAL_CARDS) return;
    if (block.kind === "diagram") {
      visualIndices.add(index);
      visualCards.push({
        id: `diagram-${index}`,
        sourceStart: block.sourceStart!,
        kind: "diagram",
        language: "mermaid",
        lineCount: Math.max(1, block.lines.length - 2),
        markdown: block.markdown,
      });
    } else if (block.kind === "table") {
      visualIndices.add(index);
      visualCards.push({
        id: `table-${index}`,
        sourceStart: block.sourceStart!,
        kind: "table",
        lineCount: Math.max(1, block.lines.length - 2),
        markdown: block.markdown,
      });
    } else if (
      block.kind === "code" &&
      block.lines.length - 2 >= CODE_CARD_MIN_LINES
    ) {
      visualIndices.add(index);
      visualCards.push({
        id: `code-${index}`,
        sourceStart: block.sourceStart!,
        kind: "code",
        language: block.language,
        lineCount: Math.max(1, block.lines.length - 2),
        markdown: block.markdown,
      });
    }
  });

  const nonVisualBlocks = blocks.filter(
    (_, index) => !visualIndices.has(index),
  );
  const actionChips = extractStructuralActionChips(blocks);

  // Short plain replies stay inline with zero extra chrome.
  const isComplex =
    visualCards.length > 0 ||
    blocks.length > 2 ||
    trimmed.length > SHORT_BODY_MAX_CHARS;

  if (!isComplex) {
    return {
      condensed: false,
      leadMarkdown: trimmed,
      detailMarkdown: "",
      detailSectionCount: 0,
      detailCharCount: 0,
      visualCards: [],
      actionChips,
    };
  }

  const leadParts: string[] = [];
  const detailParts: string[] = [];
  let leadChars = 0;

  for (let i = 0; i < nonVisualBlocks.length; i += 1) {
    const block = nonVisualBlocks[i]!;
    if (leadParts.length === 0) {
      if (block.kind === "heading") {
        leadParts.push(block.markdown);
        leadChars += block.markdown.length;
        continue;
      }
      if (block.kind === "paragraph") {
        const split = splitLongParagraphLead(block.markdown);
        if (split) {
          leadParts.push(split.lead);
          detailParts.push(split.rest);
          leadChars += split.lead.length;
          continue;
        }
      }
      leadParts.push(block.markdown);
      leadChars += block.markdown.length;
      continue;
    }

    // If the lead so far is only a heading, pull in the first short body block.
    if (
      leadParts.length === 1 &&
      nonVisualBlocks[0]?.kind === "heading" &&
      block.kind === "paragraph"
    ) {
      const split = splitLongParagraphLead(block.markdown);
      if (split) {
        leadParts.push(split.lead);
        detailParts.push(split.rest);
      } else {
        leadParts.push(block.markdown);
      }
      leadChars += block.markdown.length;
      continue;
    }

    // Only pull in a second short paragraph when the opening line is a brief
    // label (< 24 chars) and the follow-up sentence is also concise.
    if (
      detailParts.length === 0 &&
      block.kind === "paragraph" &&
      leadChars < 24 &&
      block.markdown.length <= 90
    ) {
      leadParts.push(block.markdown);
      leadChars += block.markdown.length;
      continue;
    }

    detailParts.push(block.markdown);
  }

  const lead = leadParts.join("\n\n");
  const leadMarkdown =
    (nonVisualBlocks[0]?.kind === "code" ? lead.trimEnd() : lead.trim()) ||
    (visualCards.length > 0 ? "" : trimmed);
  const detailMarkdown = detailParts.join("\n\n").trim();

  if (!detailMarkdown && visualCards.length === 0) {
    return {
      condensed: false,
      leadMarkdown: trimmed,
      detailMarkdown: "",
      detailSectionCount: 0,
      detailCharCount: 0,
      visualCards: [],
      actionChips,
    };
  }

  return {
    condensed: true,
    leadMarkdown,
    leadSourceStart: nonVisualBlocks[0]?.sourceStart,
    detailMarkdown,
    detailSectionCount: detailParts.length,
    detailCharCount: detailMarkdown.length,
    visualCards,
    actionChips,
  };
}
