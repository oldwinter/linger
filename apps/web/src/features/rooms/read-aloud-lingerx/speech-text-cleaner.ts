import { stripPointChatEnvelopeForPreview } from "@/features/teamhub/point-chat-envelope";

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

const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const THEMATIC_BREAK = /^\s{0,3}([-*_=])(?:\s*\1){2,}\s*$/;
const COMMONMARK_THEMATIC_BREAK = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ATX_HEADING_PREFIX = /^#{1,6}(?:[ \t]|$)/;
const REFERENCE_LINK_DEF = /^\s{0,3}\[[^\]]+\]:\s+\S+/;
const LIST_MARKER_PREFIX = /^([-*+]|\d{1,9}[.)])(?=[ \t]|$)/;
const CITATION_MARKER = /\uE200cite\uE202[^\uE200\uE201]*\uE201/gu;
const CJK_IDEOGRAPH = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/gu;
const ASCII_LATIN = /[A-Za-z]/gu;
// Stop bare URLs cleanly before whitespace, angle/closing brackets, quotes,
// CJK ideographs, and full-width/Chinese punctuation so trailing Chinese text
// is never swallowed.
const BARE_URL_RE =
  /https?:\/\/[^\s<>\]"'\u2018-\u201F\u2014\u2026\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/giu;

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

type BlockContainer =
  | { readonly kind: "blockquote" }
  | { readonly contentIndent: number; readonly kind: "list" };

interface OpenFence {
  readonly char: "`" | "~";
  readonly containerDepth: number;
  readonly length: number;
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
 * local or system speech playback:
 * - strips Markdown syntax (`#`, `**`, `*`, backticks, `>`, list markers, URLs)
 * - replaces fenced and indented code blocks (including inside nested
 *   blockquotes and nested lists per CommonMark container rules) with a
 *   concise natural transition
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

  const preprocessed = stripPointChatEnvelopeForPreview(markdown)
    .replace(CITATION_MARKER, "")
    .replace(/<!--[\s\S]*?-->/g, " ");

  const segments = parseMarkdownSegments(preprocessed);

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

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function peekIndent(line: string, startCol: number): number {
  let col = startCol;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") {
      col += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
    } else {
      break;
    }
  }
  return col - startCol;
}

function consumeIndent(
  line: string,
  startCol: number,
  maxColumns: number,
): {
  readonly consumed: number;
  readonly nextCol: number;
  readonly rest: string;
} {
  if (maxColumns <= 0) {
    return { consumed: 0, nextCol: startCol, rest: line };
  }
  let col = startCol;
  let consumed = 0;
  let i = 0;
  while (i < line.length && consumed < maxColumns) {
    const ch = line[i];
    if (ch === " ") {
      col += 1;
      consumed += 1;
      i += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      if (consumed + tabWidth <= maxColumns) {
        col += tabWidth;
        consumed += tabWidth;
        i += 1;
      } else {
        const needed = maxColumns - consumed;
        const leftoverSpaces = tabWidth - needed;
        return {
          consumed: maxColumns,
          nextCol: col + needed,
          rest: `${" ".repeat(leftoverSpaces)}${line.slice(i + 1)}`,
        };
      }
    } else {
      break;
    }
  }
  return { consumed, nextCol: col, rest: line.slice(i) };
}

function matchExistingContainers(
  line: string,
  containers: readonly BlockContainer[],
): {
  readonly col: number;
  readonly hitBlankInList: boolean;
  readonly matched: number;
  readonly rest: string;
} {
  let rest = line;
  let col = 0;
  let matched = 0;
  let hitBlankInList = false;

  for (; matched < containers.length; matched += 1) {
    const container = containers[matched]!;
    if (container.kind === "blockquote") {
      const indent = peekIndent(rest, col);
      if (indent <= 3) {
        const afterIndent = consumeIndent(rest, col, indent);
        if (afterIndent.rest.startsWith(">")) {
          rest = afterIndent.rest.slice(1);
          col = afterIndent.nextCol + 1;
          if (rest.startsWith(" ") || rest.startsWith("\t")) {
            const afterSpace = consumeIndent(rest, col, 1);
            rest = afterSpace.rest;
            col = afterSpace.nextCol;
          }
          continue;
        }
      }
      break;
    }

    if (isBlankLine(rest)) {
      hitBlankInList = true;
      break;
    }
    const indent = peekIndent(rest, col);
    if (indent >= container.contentIndent) {
      const stripped = consumeIndent(rest, col, container.contentIndent);
      rest = stripped.rest;
      col = stripped.nextCol;
      continue;
    }
    break;
  }

  return { col, hitBlankInList, matched, rest };
}

function matchOpeningFence(
  line: string,
  col: number,
): { readonly char: "`" | "~"; readonly length: number } | null {
  const indent = peekIndent(line, col);
  if (indent > 3) return null;
  const trimmed = consumeIndent(line, col, indent).rest;
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (marker[0] === "`" && info.includes("`")) return null;
  return {
    char: marker[0] as "`" | "~",
    length: marker.length,
  };
}

function isClosingFence(line: string, col: number, fence: OpenFence): boolean {
  const indent = peekIndent(line, col);
  if (indent > 3) return false;
  const trimmed = consumeIndent(line, col, indent).rest;
  // Closing fences must match the opening char, be at least as long, and
  // contain only optional trailing spaces/tabs (no language/info string).
  const match = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

/**
 * Returns true if an unmatched line starting at `col` begins a CommonMark
 * block construct that interrupts an open paragraph (preventing lazy
 * continuation across unmatched blockquote/list containers).
 *
 * Indented code blocks (`indent >= 4`) NEVER interrupt a paragraph.
 */
function startsInterruptingBlock(line: string, col: number): boolean {
  const indent = peekIndent(line, col);
  if (indent >= 4) return false;
  const afterIndent = consumeIndent(line, col, indent).rest;
  if (afterIndent.startsWith(">")) return true;
  if (matchOpeningFence(line, col) !== null) return true;
  if (COMMONMARK_THEMATIC_BREAK.test(afterIndent)) return true;
  if (ATX_HEADING_PREFIX.test(afterIndent)) return true;
  if (LIST_MARKER_PREFIX.test(afterIndent)) return true;
  return false;
}

/**
 * CommonMark block-container stack parser handling arbitrarily nested
 * blockquotes and ordered/unordered lists, first-line >=5-space list-item
 * indented code blocks (`-     echo hidden`), relative continuation indented
 * code blocks (`- List\n\n      code\n    Done`), and fenced code blocks at
 * any nesting depth (`- - ~~~js`, `> - ```ts`).
 */
function parseMarkdownSegments(markdown: string): ParsedSegment[] {
  const source = markdown.split(/\r?\n/);
  const segments: ParsedSegment[] = [];
  const containers: BlockContainer[] = [];
  let fence: OpenFence | null = null;
  let indentedCodeDepth: number | null = null;
  let inParagraph = false;

  for (let index = 0; index < source.length; index += 1) {
    const line = source[index]!;
    const step = matchExistingContainers(line, containers);
    let { col, rest } = step;
    const { hitBlankInList, matched } = step;

    // 1. Blank lines (either top-level or inside matched containers).
    if (hitBlankInList || isBlankLine(rest)) {
      if (!hitBlankInList && matched < containers.length) {
        containers.length = matched;
      }
      if (fence !== null) {
        if (fence.containerDepth <= containers.length) {
          continue;
        }
        fence = null;
      }
      indentedCodeDepth = null;
      inParagraph = false;
      continue;
    }

    // 2. Active fenced code block.
    if (fence !== null) {
      if (matched >= fence.containerDepth) {
        if (isClosingFence(rest, col, fence)) {
          fence = null;
          indentedCodeDepth = null;
          inParagraph = false;
        }
        continue;
      }
      // Enclosing container (blockquote or list item) closed -> close fence
      // and continue parsing this line at `matched` container depth.
      fence = null;
      indentedCodeDepth = null;
      inParagraph = false;
    }

    // 3. CommonMark lazy paragraph continuation across unmatched containers:
    //    when an open paragraph sees a non-interrupting text line (including
    //    indent >= 4, which cannot interrupt a paragraph), keep the enclosing
    //    blockquote/list container stack intact so subsequent indented fences
    //    and post-blank indented code blocks keep their list-relative indent.
    if (
      inParagraph &&
      matched < containers.length &&
      !startsInterruptingBlock(rest, col)
    ) {
      const plain = cleanInlineMarkdown(rest).trim();
      if (plain) {
        segments.push({ kind: "text", text: plain });
      }
      continue;
    }

    // 4. Close any unmatched containers.
    let closedList = false;
    if (matched < containers.length) {
      for (let i = matched; i < containers.length; i += 1) {
        if (containers[i]!.kind === "blockquote") {
          inParagraph = false;
        } else {
          closedList = true;
        }
      }
      containers.length = matched;
      indentedCodeDepth = null;
    }

    // 4. Continue or terminate an active indented code block at current depth.
    if (indentedCodeDepth === containers.length) {
      if (peekIndent(rest, col) >= 4) {
        continue;
      }
      indentedCodeDepth = null;
      inParagraph = false;
    } else if (indentedCodeDepth !== null) {
      indentedCodeDepth = null;
    }

    // 5. Peel new nested block containers (blockquotes / list items) and check
    //    indented or fenced code blocks at each opened container level.
    let handledAsLeafCode = false;
    while (true) {
      const indent = peekIndent(rest, col);
      if (!inParagraph && indent >= 4) {
        indentedCodeDepth = containers.length;
        inParagraph = false;
        segments.push({ kind: "code_block" });
        handledAsLeafCode = true;
        break;
      }
      if (indent > 3) {
        break;
      }

      const afterIndent = consumeIndent(rest, col, indent);
      const afterIndentText = afterIndent.rest;
      const afterIndentCol = afterIndent.nextCol;

      // Blockquote opener: `>`
      if (afterIndentText.startsWith(">")) {
        containers.push({ kind: "blockquote" });
        rest = afterIndentText.slice(1);
        col = afterIndentCol + 1;
        if (rest.startsWith(" ") || rest.startsWith("\t")) {
          const afterSpace = consumeIndent(rest, col, 1);
          rest = afterSpace.rest;
          col = afterSpace.nextCol;
        }
        inParagraph = false;
        if (isBlankLine(rest)) {
          handledAsLeafCode = true;
          break;
        }
        continue;
      }

      // Opening code fence at current container depth
      const openedFence = matchOpeningFence(rest, col);
      if (openedFence) {
        fence = {
          char: openedFence.char,
          containerDepth: containers.length,
          length: openedFence.length,
        };
        indentedCodeDepth = null;
        inParagraph = false;
        segments.push({ kind: "code_block" });
        handledAsLeafCode = true;
        break;
      }

      // Thematic break (checked before bullet list markers so `- - -` is not a list)
      if (THEMATIC_BREAK.test(afterIndentText)) {
        break;
      }

      // List item marker: `- `, `* `, `+ `, `1. `, `1) `
      const listMatch = LIST_MARKER_PREFIX.exec(afterIndentText);
      if (listMatch) {
        const marker = listMatch[1]!;
        const afterMarker = afterIndentText.slice(marker.length);
        const afterMarkerCol = afterIndentCol + marker.length;
        const wsWidth = peekIndent(afterMarker, afterMarkerCol);
        const afterWs = consumeIndent(
          afterMarker,
          afterMarkerCol,
          wsWidth,
        ).rest;
        const isOrdered = /^\d/.test(marker);

        // CommonMark: interrupting a non-list paragraph with a list requires
        // non-empty content, and for ordered lists the start number must be 1.
        // Sibling list items (when a previous list item just closed) may start
        // with any number.
        if (
          !inParagraph ||
          closedList ||
          (afterWs.length > 0 &&
            (!isOrdered || marker === "1." || marker === "1)"))
        ) {
          closedList = false;
          let contentIndent: number;
          if (afterWs.length === 0) {
            contentIndent = indent + marker.length + 1;
            rest = "";
            col = afterMarkerCol + 1;
          } else if (wsWidth >= 5) {
            // CommonMark §5.2: >=5 columns after list marker starts an
            // indented code block inside the list item (1 column separator).
            contentIndent = indent + marker.length + 1;
            const sep = consumeIndent(afterMarker, afterMarkerCol, 1);
            rest = sep.rest;
            col = sep.nextCol;
          } else {
            contentIndent = indent + marker.length + wsWidth;
            const sep = consumeIndent(afterMarker, afterMarkerCol, wsWidth);
            rest = sep.rest;
            col = sep.nextCol;
          }
          containers.push({ contentIndent, kind: "list" });
          inParagraph = false;
          if (isBlankLine(rest)) {
            handledAsLeafCode = true;
            break;
          }
          continue;
        }
      }

      break;
    }

    if (handledAsLeafCode) {
      continue;
    }

    const containerText = rest;

    if (REFERENCE_LINK_DEF.test(containerText)) {
      inParagraph = false;
      continue;
    }

    // Markdown table inside the exact same container stack.
    const nextStep =
      index + 1 < source.length
        ? matchExistingContainers(source[index + 1]!, containers)
        : null;
    if (
      containerText.includes("|") &&
      nextStep !== null &&
      nextStep.matched === containers.length &&
      !nextStep.hitBlankInList &&
      TABLE_DELIMITER.test(nextStep.rest)
    ) {
      const headerCells = parseTableRowCells(containerText);
      index += 1; // Skip delimiter row.
      const bodyRows: string[][] = [];
      while (index + 1 < source.length) {
        const candidate = matchExistingContainers(
          source[index + 1]!,
          containers,
        );
        if (
          candidate.matched !== containers.length ||
          candidate.hitBlankInList ||
          !candidate.rest.includes("|")
        ) {
          break;
        }
        index += 1;
        if (TABLE_DELIMITER.test(candidate.rest)) continue;
        const rowCells = parseTableRowCells(candidate.rest);
        if (rowCells.length > 0) {
          bodyRows.push(rowCells);
        }
      }
      if (headerCells.length > 0 || bodyRows.length > 0) {
        segments.push({
          bodyRows,
          headerCells,
          kind: "table",
        });
      }
      inParagraph = false;
      continue;
    }

    if (containerText.includes("|") && TABLE_DELIMITER.test(containerText)) {
      inParagraph = false;
      continue;
    }

    if (THEMATIC_BREAK.test(containerText)) {
      inParagraph = false;
      continue;
    }

    const isHeading = /^ {0,3}#{1,6}(?:\s+|$)/.test(containerText);
    const strippedBlockPrefix = containerText
      .replace(/^ {0,3}(?:#{1,6}(?:\s+|$)|#{2,6}(?=[^\s#]))/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^(\s*)\[[ xX]\](?:\s+|$)/, "$1");

    const plain = cleanInlineMarkdown(strippedBlockPrefix).trim();
    inParagraph = !isHeading;
    if (!plain) continue;

    if (isHeading && !/[.!?\u3002\uff01\uff1f:;\uff1a\uff1b]$/u.test(plain)) {
      const headingLang = detectPrimarySpeechLanguage(plain, "en");
      segments.push({
        kind: "text",
        text: `${plain}${SPOKEN_TRANSITIONS[headingLang].sentenceEnd}`,
      });
    } else {
      segments.push({ kind: "text", text: plain });
    }
  }

  return segments;
}

function parseTableRowCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cleanInlineMarkdown(cell.trim()).trim())
    .filter((cell) => cell.length > 0);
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

/**
 * Strictly O(n) CommonMark inline code-span protector. Pre-indexes all backtick
 * runs by length in one linear pass and advances a monotonic cursor per length
 * so unmatched runs of arbitrary distinct lengths never cause quadratic scans.
 */
function protectInlineCodeSpans(text: string): {
  readonly codeSpans: string[];
  readonly masked: string;
} {
  if (!text.includes("`")) {
    return { codeSpans: [], masked: text };
  }
  const n = text.length;
  const runLenAt = new Int32Array(n);
  const runsByLen = new Map<number, number[]>();

  let pos = 0;
  while (pos < n) {
    if (text[pos] !== "`") {
      pos += 1;
      continue;
    }
    let end = pos + 1;
    while (end < n && text[end] === "`") {
      end += 1;
    }
    const len = end - pos;
    runLenAt[pos] = len;
    let bucket = runsByLen.get(len);
    if (!bucket) {
      bucket = [];
      runsByLen.set(len, bucket);
    }
    bucket.push(pos);
    pos = end;
  }

  const cursorByLen = new Map<number, number>();
  const codeSpans: string[] = [];
  const outParts: string[] = [];
  let plainStart = 0;
  let i = 0;

  while (i < n) {
    const tickLen = runLenAt[i]!;
    if (tickLen === 0) {
      i += 1;
      continue;
    }

    const bucket = runsByLen.get(tickLen)!;
    let cursor = cursorByLen.get(tickLen) ?? 0;
    while (cursor < bucket.length && bucket[cursor]! <= i) {
      cursor += 1;
    }

    if (cursor < bucket.length) {
      const closeStart = bucket[cursor]!;
      cursorByLen.set(tickLen, cursor + 1);
      if (i > plainStart) {
        outParts.push(text.slice(plainStart, i));
      }
      let inner = text.slice(i + tickLen, closeStart);
      if (
        inner.length >= 2 &&
        inner.startsWith(" ") &&
        inner.endsWith(" ") &&
        /[^ ]/.test(inner)
      ) {
        inner = inner.slice(1, -1);
      }
      const id = codeSpans.push(inner) - 1;
      outParts.push(`\uE010${id}\uE011`);
      i = closeStart + tickLen;
      plainStart = i;
    } else {
      cursorByLen.set(tickLen, cursor);
      i += tickLen;
    }
  }

  if (plainStart < n) {
    outParts.push(text.slice(plainStart));
  }

  return { codeSpans, masked: outParts.join("") };
}

interface AltTextSummary {
  allFilenameChars: boolean;
  firstNonWs: string;
  hasInternalWs: boolean;
  lastNonWs: string;
  nonWsLen: number;
  trailingWs: boolean;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/i;
const FILENAME_CHAR_RE = /[A-Za-z0-9_./-]/;

function createEmptyAltSummary(): AltTextSummary {
  return {
    allFilenameChars: true,
    firstNonWs: "",
    hasInternalWs: false,
    lastNonWs: "",
    nonWsLen: 0,
    trailingWs: false,
  };
}

function appendRawTextToAltSummary(
  summary: AltTextSummary,
  chunk: string,
): void {
  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (summary.nonWsLen > 0) {
        summary.trailingWs = true;
      }
      continue;
    }
    if (summary.trailingWs) {
      summary.hasInternalWs = true;
      summary.trailingWs = false;
    }
    summary.nonWsLen += 1;
    if (summary.firstNonWs.length < 8) {
      summary.firstNonWs += ch;
    }
    summary.lastNonWs =
      summary.lastNonWs.length >= 8
        ? summary.lastNonWs.slice(1) + ch
        : summary.lastNonWs + ch;
    if (summary.allFilenameChars && !FILENAME_CHAR_RE.test(ch)) {
      summary.allFilenameChars = false;
    }
  }
}

function appendMaskedToAltSummary(
  summary: AltTextSummary,
  slice: string,
  codeSpans: readonly string[],
): void {
  if (!slice.includes("\uE010")) {
    appendRawTextToAltSummary(summary, slice);
    return;
  }
  let cursor = 0;
  while (cursor < slice.length) {
    const tokenStart = slice.indexOf("\uE010", cursor);
    if (tokenStart === -1) {
      appendRawTextToAltSummary(summary, slice.slice(cursor));
      break;
    }
    if (tokenStart > cursor) {
      appendRawTextToAltSummary(summary, slice.slice(cursor, tokenStart));
    }
    const tokenEnd = slice.indexOf("\uE011", tokenStart + 1);
    if (tokenEnd === -1) {
      appendRawTextToAltSummary(summary, slice.slice(tokenStart));
      break;
    }
    const id = Number(slice.slice(tokenStart + 1, tokenEnd));
    const expanded = codeSpans[id];
    if (expanded !== undefined) {
      appendRawTextToAltSummary(summary, expanded);
    }
    cursor = tokenEnd + 1;
  }
}

/** Merges a child frame's O(1) 8-char summary into its parent in O(1) time. */
function mergeAltSummary(parent: AltTextSummary, child: AltTextSummary): void {
  if (child.nonWsLen === 0) {
    if (parent.nonWsLen > 0 && child.trailingWs) {
      parent.trailingWs = true;
    }
    return;
  }
  if (parent.nonWsLen === 0) {
    parent.allFilenameChars = child.allFilenameChars;
    parent.firstNonWs = child.firstNonWs;
    parent.hasInternalWs = child.hasInternalWs;
    parent.lastNonWs = child.lastNonWs;
    parent.nonWsLen = child.nonWsLen;
    parent.trailingWs = child.trailingWs;
    return;
  }
  if (parent.trailingWs) {
    parent.hasInternalWs = true;
  }
  parent.hasInternalWs = parent.hasInternalWs || child.hasInternalWs;
  parent.allFilenameChars = parent.allFilenameChars && child.allFilenameChars;
  if (parent.firstNonWs.length < 8) {
    parent.firstNonWs = (parent.firstNonWs + child.firstNonWs).slice(0, 8);
  }
  const combinedLast = parent.lastNonWs + child.lastNonWs;
  parent.lastNonWs =
    combinedLast.length > 8 ? combinedLast.slice(-8) : combinedLast;
  parent.nonWsLen += child.nonWsLen;
  parent.trailingWs = child.trailingWs;
}

function shouldDiscardImageAlt(summary: AltTextSummary): boolean {
  if (summary.nonWsLen === 0) return true;
  if (/^https?:\/\//i.test(summary.firstNonWs)) return true;
  if (summary.allFilenameChars && !summary.hasInternalWs) {
    const ext = IMAGE_EXT_RE.exec(summary.lastNonWs);
    if (ext && summary.nonWsLen > ext[0].length) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly O(n) iterative Markdown link and image stripper using precomputed
 * bracket/paren match tables, a single flat output chunk buffer, and O(1)
 * bottom-up alt-text summary reduction. Never re-scans inner subtrees even
 * under hundreds of nested `![![...](a)](b)` wrappers.
 */
function stripMarkdownLinksAndImages(
  input: string,
  codeSpans: readonly string[],
): string {
  const n = input.length;
  if (!input.includes("[")) return input;

  const bracketClose = new Int32Array(n).fill(-1);
  const parenClose = new Int32Array(n).fill(-1);
  const nextGt = new Int32Array(n).fill(-1);
  const nextRparen = new Int32Array(n).fill(-1);
  const bracketStack: number[] = [];
  const parenStack: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const ch = input[i];
    if (ch === "[") {
      bracketStack.push(i);
    } else if (ch === "]") {
      if (bracketStack.length > 0) {
        bracketClose[bracketStack.pop()!] = i;
      }
    } else if (ch === "(") {
      parenStack.push(i);
    } else if (ch === ")") {
      if (parenStack.length > 0) {
        parenClose[parenStack.pop()!] = i;
      }
    }
  }

  let lastGt = -1;
  let lastRparen = -1;
  for (let i = n - 1; i >= 0; i -= 1) {
    if (input[i] === ">") lastGt = i;
    if (input[i] === ")") lastRparen = i;
    nextGt[i] = lastGt;
    nextRparen[i] = lastRparen;
  }

  const findDestinationEnd = (openParen: number, limit: number): number => {
    if (openParen + 2 < limit && input[openParen + 1] === "<") {
      const closeAngle = nextGt[openParen + 2]!;
      if (closeAngle !== -1 && closeAngle + 1 < limit) {
        const closeParen = nextRparen[closeAngle + 1]!;
        if (closeParen !== -1 && closeParen < limit) {
          return closeParen;
        }
      }
    }
    const matched = parenClose[openParen]!;
    return matched !== -1 && matched < limit ? matched : -1;
  };

  interface RenderFrame {
    readonly end: number;
    i: number;
    readonly isImage: boolean;
    readonly startPartIndex: number;
    readonly summary: AltTextSummary;
  }

  const outParts: string[] = [];
  const frames: RenderFrame[] = [
    {
      end: n,
      i: 0,
      isImage: false,
      startPartIndex: 0,
      summary: createEmptyAltSummary(),
    },
  ];

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.i >= frame.end) {
      frames.pop();
      if (frame.isImage && shouldDiscardImageAlt(frame.summary)) {
        outParts.length = frame.startPartIndex;
        continue;
      }
      if (frames.length > 0) {
        mergeAltSummary(frames[frames.length - 1]!.summary, frame.summary);
      }
      continue;
    }

    const i = frame.i;
    const isImage =
      input[i] === "!" && i + 1 < frame.end && input[i + 1] === "[";
    const openBracket = isImage ? i + 1 : input[i] === "[" ? i : -1;
    if (openBracket !== -1) {
      const closeBracket = bracketClose[openBracket]!;
      if (closeBracket !== -1 && closeBracket < frame.end) {
        const after = closeBracket + 1;
        if (after < frame.end && input[after] === "(") {
          const closeParen = findDestinationEnd(after, frame.end);
          if (closeParen !== -1) {
            frame.i = closeParen + 1;
            frames.push({
              end: closeBracket,
              i: openBracket + 1,
              isImage,
              startPartIndex: outParts.length,
              summary: createEmptyAltSummary(),
            });
            continue;
          }
        } else if (after < frame.end && input[after] === "[") {
          const closeRef = bracketClose[after]!;
          if (closeRef !== -1 && closeRef < frame.end) {
            frame.i = closeRef + 1;
            frames.push({
              end: closeBracket,
              i: openBracket + 1,
              isImage,
              startPartIndex: outParts.length,
              summary: createEmptyAltSummary(),
            });
            continue;
          }
        }
      }
    }

    // Copy a contiguous run of plain characters (until the next `[` or `!`)
    // in one slice to avoid per-character string allocations.
    let runEnd = i + 1;
    while (
      runEnd < frame.end &&
      input[runEnd] !== "[" &&
      input[runEnd] !== "!"
    ) {
      runEnd += 1;
    }
    const slice = input.slice(i, runEnd);
    outParts.push(slice);
    appendMaskedToAltSummary(frame.summary, slice, codeSpans);
    frame.i = runEnd;
  }

  return outParts.join("");
}

function cleanInlineMarkdown(text: string): string {
  // 1. Protect inline code spans first in strict O(n) time so links wrapping
  //    code (e.g. `[`code`](rel/path)`) parse cleanly while code stays verbatim.
  const { codeSpans, masked } = protectInlineCodeSpans(text);

  // 2. Protect backslash-escaped ASCII punctuation outside code spans.
  const escaped: string[] = [];
  let next = masked.replace(
    /\\([!-/:-@[-`{-~])/g,
    (_, char: string) => `\uE000${escaped.push(char) - 1}\uE001`,
  );

  // 3. Strip links and images (including deeply nested image links, code-in-link
  //    labels, and URLs containing balanced parentheses) in strict O(n) time.
  next = stripMarkdownLinksAndImages(next, codeSpans)
    // Autolinks, HTML tags, and bare URLs: discard raw URL/tag noise.
    .replace(/<(?:https?|mailto):[^>\s]+>/gi, " ")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g, " ")
    .replace(BARE_URL_RE, stripBareUrl);

  // 4. Strip emphasis / strikethrough markers outside protected spans.
  next = next
    .replace(/(\*\*\*|\*\*|~~)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/\*(\S(?:.*?\S)?)\*/g, "$1")
    .replace(
      /(^|[^\p{L}\p{N}_])(___|__|_)(\S(?:.*?\S)?)\2(?![\p{L}\p{N}_])/gu,
      "$1$3",
    );

  // 5. Restore escaped characters and verbatim inline code text.
  if (escaped.length > 0) {
    next = next.replace(
      /\uE000(\d+)\uE001/g,
      (_, at: string) => escaped[Number(at)]!,
    );
  }
  if (codeSpans.length > 0) {
    next = next.replace(
      /\uE010(\d+)\uE011/g,
      (_, at: string) => codeSpans[Number(at)]!,
    );
  }

  return next
    .replace(/\s+/gu, " ")
    .replace(/\s+([\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f])/gu, "$1");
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

  return packChunksByChars(pieces, maxChars);
}

function packChunksByChars(
  segments: readonly string[],
  maxChars: number,
): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const candidate = joinChunks(current, trimmed);
    if (candidate.length > maxChars) {
      if (current) chunks.push(current);
      if (trimmed.length > maxChars) {
        chunks.push(...sliceByCodePoints(trimmed, maxChars));
        current = "";
      } else {
        current = trimmed;
      }
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
