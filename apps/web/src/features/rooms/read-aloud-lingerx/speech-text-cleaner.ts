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
const REFERENCE_LINK_DEF = /^\s{0,3}\[[^\]]+\]:\s+\S+/;
const INDENTED_CODE_LINE = /^(?: {4}|\t| {0,3}\t)/;
const LIST_ITEM_MARKER = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))( {1,4}|\t|$)/;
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

interface OpenFence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly minContentIndent: number;
  readonly quoteDepth: number;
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
 * - replaces fenced (including inside blockquotes) and 4-space/tab indented
 *   code blocks with a concise natural transition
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

function stripBlockquotePrefix(
  line: string,
  maxDepth: number = Number.POSITIVE_INFINITY,
): { readonly depth: number; readonly rest: string } {
  let rest = line;
  let depth = 0;
  while (depth < maxDepth) {
    const match = /^ {0,3}> ?/.exec(rest);
    if (!match) break;
    rest = rest.slice(match[0].length);
    depth += 1;
  }
  return { depth, rest };
}

function matchOpeningFence(
  line: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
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

function isClosingFence(line: string, fence: OpenFence): boolean {
  // Closing fences must match the opening char, be at least as long, and
  // contain only optional trailing spaces/tabs (no language/info string).
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

function stripLeadingIndent(line: string, maxColumns: number): string {
  if (maxColumns <= 0) return line;
  let width = 0;
  let i = 0;
  while (i < line.length && width < maxColumns) {
    const ch = line[i];
    if (ch === " ") {
      width += 1;
      i += 1;
    } else if (ch === "\t") {
      const step = 4 - (width % 4);
      if (width + step > maxColumns) break;
      width += step;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function stripListItemMarker(line: string): {
  readonly contentIndent: number;
  readonly matched: boolean;
  readonly rest: string;
} {
  const match = LIST_ITEM_MARKER.exec(line);
  if (!match) {
    return { contentIndent: 0, matched: false, rest: line };
  }
  const markerPart = match[1]!;
  const sepPart = match[2] ?? "";
  const rest = line.slice(match[0].length);
  const contentIndent =
    leadingIndentWidth(markerPart) +
    markerPart.trimStart().length +
    (sepPart === "\t" ? 4 : Math.max(1, sepPart.length));
  return { contentIndent, matched: true, rest };
}

function parseMarkdownSegments(markdown: string): ParsedSegment[] {
  const source = markdown.split(/\r?\n/);
  const segments: ParsedSegment[] = [];
  let fence: OpenFence | null = null;
  let inIndentedCode = false;
  let canStartIndentedCode = true;
  let listContentIndent = 0;

  for (let index = 0; index < source.length; index += 1) {
    const line = source[index]!;

    if (fence) {
      const stripped = stripBlockquotePrefix(line, fence.quoteDepth);
      if (stripped.depth < fence.quoteDepth) {
        // Exited the enclosing blockquote: close the fence and process this line.
        fence = null;
        inIndentedCode = false;
        canStartIndentedCode = true;
        listContentIndent = 0;
      } else {
        const afterListIndent =
          fence.minContentIndent > 0
            ? stripLeadingIndent(stripped.rest, fence.minContentIndent)
            : stripped.rest;
        if (isClosingFence(afterListIndent, fence)) {
          fence = null;
          inIndentedCode = false;
          canStartIndentedCode = true;
          continue;
        }
        // In CommonMark, a non-blank line at shallower indent than a list
        // container exits the list item (and any unclosed fence inside it).
        if (
          fence.minContentIndent > 0 &&
          stripped.rest.trim().length > 0 &&
          leadingIndentWidth(stripped.rest) < fence.minContentIndent
        ) {
          fence = null;
          inIndentedCode = false;
          canStartIndentedCode = true;
          listContentIndent = 0;
        } else {
          continue;
        }
      }
    }

    const { depth: quoteDepth, rest } = stripBlockquotePrefix(line);
    const trimmedRest = rest.trim();

    if (!trimmedRest) {
      inIndentedCode = false;
      canStartIndentedCode = true;
      continue;
    }

    // Handle active list-item continuation indentation before top-level
    // indented code checks so indented fences and nested lists inside a list
    // container follow CommonMark container semantics.
    let containerText = rest;
    let currentListIndent = listContentIndent;
    if (
      !inIndentedCode &&
      listContentIndent > 0 &&
      leadingIndentWidth(rest) >= listContentIndent
    ) {
      containerText = stripLeadingIndent(rest, listContentIndent);
    } else if (!INDENTED_CODE_LINE.test(rest)) {
      currentListIndent = 0;
    }

    // Inside a non-list context, any >=4-space/tab indented block after a
    // block boundary is an indented code block even if its text starts with
    // `- `, `* `, or `1. `.
    const isIndentedCodeCandidate =
      inIndentedCode ||
      (canStartIndentedCode && INDENTED_CODE_LINE.test(containerText));
    if (isIndentedCodeCandidate && INDENTED_CODE_LINE.test(containerText)) {
      if (!inIndentedCode) {
        inIndentedCode = true;
        segments.push({ kind: "code_block" });
      }
      continue;
    }
    inIndentedCode = false;

    const opened = matchOpeningFence(containerText);
    if (opened) {
      fence = {
        char: opened.char,
        length: opened.length,
        minContentIndent: currentListIndent,
        quoteDepth,
      };
      canStartIndentedCode = true;
      listContentIndent = currentListIndent;
      segments.push({ kind: "code_block" });
      continue;
    }

    // Unwrap list item marker(s) (e.g. `- ~~~js` or `1. ```ts`) and check for
    // an immediate fenced code block inside the list item.
    const listItem = stripListItemMarker(containerText);
    if (listItem.matched) {
      const nextListIndent = currentListIndent + listItem.contentIndent;
      const openedInList = matchOpeningFence(listItem.rest);
      if (openedInList) {
        fence = {
          char: openedInList.char,
          length: openedInList.length,
          minContentIndent: nextListIndent,
          quoteDepth,
        };
        listContentIndent = nextListIndent;
        canStartIndentedCode = true;
        segments.push({ kind: "code_block" });
        continue;
      }
      listContentIndent = nextListIndent;
      containerText = listItem.rest;
    } else {
      listContentIndent = currentListIndent;
    }

    if (REFERENCE_LINK_DEF.test(containerText)) {
      canStartIndentedCode = true;
      continue;
    }

    const nextStripped =
      index + 1 < source.length
        ? stripBlockquotePrefix(source[index + 1]!)
        : null;
    if (
      containerText.includes("|") &&
      nextStripped !== null &&
      nextStripped.depth === quoteDepth &&
      TABLE_DELIMITER.test(nextStripped.rest)
    ) {
      const headerCells = parseTableRowCells(containerText);
      index += 1; // Skip delimiter row.
      const bodyRows: string[][] = [];
      while (index + 1 < source.length) {
        const candidate = stripBlockquotePrefix(source[index + 1]!);
        if (candidate.depth !== quoteDepth || !candidate.rest.includes("|")) {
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
      canStartIndentedCode = true;
      continue;
    }

    if (containerText.includes("|") && TABLE_DELIMITER.test(containerText)) {
      canStartIndentedCode = true;
      continue;
    }

    if (THEMATIC_BREAK.test(containerText)) {
      canStartIndentedCode = true;
      continue;
    }

    const isHeading = /^ {0,3}#{1,6}(?:\s+|$)/.test(containerText);
    const strippedBlockPrefix = containerText
      .replace(/^ {0,3}(?:#{1,6}(?:\s+|$)|#{2,6}(?=[^\s#]))/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^(\s*)\[[ xX]\](?:\s+|$)/, "$1");

    const plain = cleanInlineMarkdown(strippedBlockPrefix).trim();
    canStartIndentedCode = isHeading;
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

function cleanImageAlt(alt: string): string {
  const trimmed = alt.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return "";
  if (/^[\w./-]+\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(trimmed)) {
    return "";
  }
  return trimmed;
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
 * Linear-time (O(n)) CommonMark inline code-span protector. Replaces matched
 * backtick runs with sentinel placeholders before link/emphasis parsing so
 * links whose labels contain code (e.g. `` [`code`](rel/path) ``) strip the
 * link destination cleanly while keeping code text verbatim.
 */
function protectInlineCodeSpans(text: string): {
  readonly codeSpans: string[];
  readonly masked: string;
} {
  if (!text.includes("`")) {
    return { codeSpans: [], masked: text };
  }
  const n = text.length;
  const codeSpans: string[] = [];
  const unmatchedLengths = new Set<number>();
  let masked = "";
  let i = 0;

  while (i < n) {
    if (text[i] !== "`") {
      masked += text[i]!;
      i += 1;
      continue;
    }
    let openEnd = i;
    while (openEnd < n && text[openEnd] === "`") {
      openEnd += 1;
    }
    const tickLen = openEnd - i;

    if (unmatchedLengths.has(tickLen)) {
      masked += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }

    let cursor = openEnd;
    let foundStart = -1;
    while (cursor < n) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let runEnd = cursor;
      while (runEnd < n && text[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - cursor === tickLen) {
        foundStart = cursor;
        break;
      }
      cursor = runEnd;
    }

    if (foundStart === -1) {
      unmatchedLengths.add(tickLen);
      masked += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }

    let inner = text.slice(openEnd, foundStart);
    if (
      inner.length >= 2 &&
      inner.startsWith(" ") &&
      inner.endsWith(" ") &&
      /[^ ]/.test(inner)
    ) {
      inner = inner.slice(1, -1);
    }
    const id = codeSpans.push(inner) - 1;
    masked += `\uE010${id}\uE011`;
    i = foundStart + tickLen;
  }

  return { codeSpans, masked };
}

/**
 * Strictly O(n) iterative Markdown link and image stripper using precomputed
 * match tables and an explicit frame stack (zero regex backtracking and zero
 * call-stack overflow risk). Supports nested image links (`[![alt](img)](url)`),
 * inline code inside link labels, angle-bracketed destinations, and balanced
 * parentheses inside URLs (`[text](https://example.com/a_(b))`).
 */
function stripMarkdownLinksAndImages(
  input: string,
  restoreCode: (value: string) => string,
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
    out: string;
  }

  const frames: RenderFrame[] = [{ end: n, i: 0, isImage: false, out: "" }];

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.i >= frame.end) {
      frames.pop();
      const finished = frame.isImage
        ? cleanImageAlt(restoreCode(frame.out))
        : frame.out;
      if (frames.length === 0) {
        return finished;
      }
      frames[frames.length - 1]!.out += finished;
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
              out: "",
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
              out: "",
            });
            continue;
          }
        }
      }
    }
    frame.out += input[i]!;
    frame.i += 1;
  }

  return "";
}

function cleanInlineMarkdown(text: string): string {
  // 1. Protect inline code spans first so links wrapping code (e.g.
  //    `[`code`](rel/path)`) parse as complete Markdown links while code text
  //    remains verbatim without backticks or emphasis corruption.
  const { codeSpans, masked } = protectInlineCodeSpans(text);
  const restoreCode = (value: string) =>
    codeSpans.length > 0
      ? value.replace(
          /\uE010(\d+)\uE011/g,
          (_, at: string) => codeSpans[Number(at)]!,
        )
      : value;

  // 2. Protect backslash-escaped ASCII punctuation outside code spans.
  const escaped: string[] = [];
  let next = masked.replace(
    /\\([!-/:-@[-`{-~])/g,
    (_, char: string) => `\uE000${escaped.push(char) - 1}\uE001`,
  );

  // 3. Strip links and images (including nested image links, code-in-link
  //    labels, and URLs containing balanced parentheses).
  next = stripMarkdownLinksAndImages(next, restoreCode)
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
  next = restoreCode(next);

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
