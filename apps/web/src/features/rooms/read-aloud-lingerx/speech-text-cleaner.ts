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

const FENCE_MARKER = /^\s{0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const THEMATIC_BREAK = /^\s{0,3}([-*_=])(?:\s*\1){2,}\s*$/;
const REFERENCE_LINK_DEF = /^\s{0,3}\[[^\]]+\]:\s+\S+/;
const CITATION_MARKER = /\uE200cite\uE202[^\uE200\uE201]*\uE201/gu;
const CJK_IDEOGRAPH = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/gu;
const ASCII_LATIN = /[A-Za-z]/gu;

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

/**
 * Determines whether a reply should be spoken with Chinese or English voice
 * and spoken transitions, giving CJK ideographs word-equivalent weight so
 * Chinese prose containing technical English identifiers stays `"zh"`.
 */
export function detectPrimarySpeechLanguage(
  text: string,
  fallback: SpeechLanguage = "en",
): SpeechLanguage {
  const withoutUrls = text.replace(/https?:\/\/[^\s<>)\]]+/gi, " ");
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
 * - replaces fenced code blocks with a concise natural transition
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

function parseMarkdownSegments(markdown: string): ParsedSegment[] {
  const source = markdown.split(/\r?\n/);
  const segments: ParsedSegment[] = [];
  let fence = "";

  for (let index = 0; index < source.length; index += 1) {
    const line = source[index]!;
    const marker = FENCE_MARKER.exec(line)?.[1];

    if (fence) {
      if (marker?.startsWith(fence[0]!) && marker.length >= fence.length) {
        fence = "";
      }
      continue;
    }

    if (marker) {
      fence = marker;
      segments.push({ kind: "code_block" });
      continue;
    }

    if (REFERENCE_LINK_DEF.test(line)) {
      continue;
    }

    if (line.includes("|") && TABLE_DELIMITER.test(source[index + 1] ?? "")) {
      const headerCells = parseTableRowCells(line);
      index += 1; // Skip delimiter row.
      const bodyRows: string[][] = [];
      while (index + 1 < source.length) {
        const nextLine = source[index + 1]!;
        if (!nextLine.includes("|")) break;
        index += 1;
        if (TABLE_DELIMITER.test(nextLine)) continue;
        const rowCells = parseTableRowCells(nextLine);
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
      continue;
    }

    if (line.includes("|") && TABLE_DELIMITER.test(line)) {
      continue;
    }

    if (THEMATIC_BREAK.test(line)) {
      continue;
    }

    const trimmedLine = line.trim();
    if (!trimmedLine) continue;

    const isHeading = /^\s{0,3}#{1,6}(?:\s+|$)/.test(line);
    const strippedBlockPrefix = line
      .replace(/^(?:\s{0,3}>\s?)+/, "")
      .replace(/^\s{0,3}(?:#{1,6}(?:\s+|$)|#{2,6}(?=[^\s#]))/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^(\s*)[-*+]\s+/, "$1")
      .replace(/^(\s*)\d+[.)]\s+/, "$1")
      .replace(/^(\s*)\[[ xX]\](?:\s+|$)/, "$1");

    const plain = cleanInlineMarkdown(strippedBlockPrefix).trim();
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
  const trailing =
    /[.,!?;:'")\]}\u3002\uff0c\uff01\uff1f]+$/u.exec(raw)?.[0] ?? "";
  return trailing;
}

function cleanInlineMarkdown(text: string): string {
  // Split around inline code spans so backtick contents stay verbatim without
  // backtick characters while surrounding prose loses Markdown decorators.
  return text
    .split(/(`+)([^`]+?)\1/)
    .map((part, index) => {
      if (index % 3 === 1) return "";
      if (index % 3 === 2) return part;
      const escaped: string[] = [];
      let next = part
        .replace(
          /\\([!-/:-@[-`{-~])/g,
          (_, char: string) => `\uE000${escaped.push(char) - 1}\uE001`,
        )
        // Images: keep meaningful alt text only, never speak URLs.
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) =>
          cleanImageAlt(alt),
        )
        .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, (_, alt: string) =>
          cleanImageAlt(alt),
        )
        // Links: keep readable label text only, discard URL.
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
        // Autolinks & bare URLs: discard raw URL noise.
        .replace(/<(?:https?|mailto):[^>\s]+>/gi, " ")
        .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g, " ")
        .replace(/https?:\/\/[^\s<>)\]]+/gi, stripBareUrl);

      next = next
        .replace(/(\*\*\*|\*\*|~~)(\S(?:.*?\S)?)\1/g, "$2")
        .replace(/\*(\S(?:.*?\S)?)\*/g, "$1")
        .replace(
          /(^|[^\p{L}\p{N}_])(___|__|_)(\S(?:.*?\S)?)\2(?![\p{L}\p{N}_])/gu,
          "$1$3",
        )
        .replace(/\uE000(\d+)\uE001/g, (_, at: string) => escaped[Number(at)]!);

      return next;
    })
    .join("")
    .replace(/\s+/gu, " ");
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
