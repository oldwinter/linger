const HTML_BLOCK_TYPE1_OPEN_RE =
  /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/iu;
const HTML_BLOCK_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/iu;
const HTML_BLOCK_TYPE4_OPEN_RE = /^<![A-Z]/u;
const HTML_BLOCK_TYPE6_OPEN_RE =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|$|\/?>)/iu;
const HTML_BLOCK_TYPE7_EXCLUDED = new Set([
  "pre",
  "script",
  "style",
  "textarea",
]);

export function isAsciiPunctuation(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

export function skipHorizontalWs(input: string, start: number): number {
  let i = start;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  return i;
}

export function lineEndAt(input: string, start: number): number {
  const nl = input.indexOf("\n", start);
  return nl === -1 ? input.length : nl;
}

export interface BlockquotePrefix {
  readonly next: number;
  readonly depth: number;
  readonly col: number;
}

/**
 * Consumes up to `maxDepth` CommonMark blockquote markers (`>`), enforcing
 * the CommonMark <= 3 column leading indentation rule (4+ spaces or a tab
 * starts an indented code block, not a blockquote or reference definition).
 */
export function consumeBlockquotePrefix(
  input: string,
  pos: number,
  maxDepth: number,
): BlockquotePrefix {
  let i = pos;
  let depth = 0;
  let col = 0;
  while (depth < maxDepth && i < input.length) {
    let j = i;
    let indent = 0;
    let c = col;
    while (j < input.length && (input[j] === " " || input[j] === "\t")) {
      const step = input[j] === "\t" ? 4 - (c % 4) : 1;
      indent += step;
      c += step;
      if (indent > 3) break;
      j += 1;
    }
    if (indent > 3 || j >= input.length || input[j] !== ">") break;
    j += 1;
    c += 1;
    if (j < input.length && input[j] === " ") {
      j += 1;
      c += 1;
    } else if (j < input.length && input[j] === "\t") {
      j += 1;
      c += 4 - (c % 4);
    }
    i = j;
    col = c;
    depth += 1;
  }
  return { col, depth, next: i };
}

export interface LineIndentInfo {
  readonly cols: number;
  readonly next: number;
  readonly blank: boolean;
}

export function measureLineIndent(
  input: string,
  start: number,
  lineEnd: number,
  startCol: number,
): LineIndentInfo {
  let i = start;
  let cols = 0;
  let c = startCol;
  while (i < lineEnd && (input[i] === " " || input[i] === "\t")) {
    const step = input[i] === "\t" ? 4 - (c % 4) : 1;
    cols += step;
    c += step;
    i += 1;
  }
  return { blank: i >= lineEnd || input[i] === "\r", cols, next: i };
}

/**
 * CommonMark §4.7 Unicode full case folding (`CaseFolding.txt` C+F): folds
 * `ß`/`ẞ`/`SS` -> `ss`, `ς`/`σ`/`Σ` -> `σ`, `ﬁ`/`FI` -> `fi`, `İ` -> `i\u0307`,
 * while strictly preserving Turkish dotless lowercase `ı` (U+0131) distinct
 * from regular `i`/`I` (U+0069/U+0049).
 */
export function unicodeCaseFold(input: string): string {
  if (!input.includes("\u0131")) {
    return input.toLowerCase().toUpperCase().toLowerCase();
  }
  return input
    .split("\u0131")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join("\u0131");
}

/**
 * Unwraps at most `quoteDepth` blockquote markers on continuation lines, trims
 * and collapses Unicode whitespace, and applies CommonMark §4.7 Unicode case fold.
 */
export function normalizeRefLabel(
  rawLabel: string,
  quoteDepth: number,
): string {
  let unwrapped = rawLabel;
  if (quoteDepth > 0 && rawLabel.includes("\n")) {
    const lines = rawLabel.split("\n");
    for (let idx = 1; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      const bq = consumeBlockquotePrefix(line, 0, quoteDepth);
      lines[idx] = line.slice(bq.next);
    }
    unwrapped = lines.join("\n");
  }
  return unicodeCaseFold(unwrapped.trim().replace(/\s+/gu, " "));
}

const isAsciiLetter = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

const isTagNameChar = (code: number): boolean =>
  isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d;

const isAttrNameStart = (code: number): boolean =>
  isAsciiLetter(code) || code === 0x5f || code === 0x3a;

const isAttrNameChar = (code: number): boolean =>
  isAttrNameStart(code) ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0x2e ||
  code === 0x2d;

/**
 * Strict linear O(|line|) CommonMark §4.6 HTML block Type 7 check (complete
 * open or closing HTML tag alone on a line with optional horizontal whitespace).
 */
function isHtmlBlockType7Line(line: string): boolean {
  if (line.length < 3 || line[0] !== "<") return false;
  let i = 1;
  const closing = line[i] === "/";
  if (closing) i += 1;
  if (i >= line.length || !isAsciiLetter(line.charCodeAt(i))) return false;
  const nameStart = i;
  i += 1;
  while (i < line.length && isTagNameChar(line.charCodeAt(i))) i += 1;
  const tagLower = line.slice(nameStart, i).toLowerCase();
  if (HTML_BLOCK_TYPE7_EXCLUDED.has(tagLower)) return false;

  if (closing) {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
    if (i >= line.length || line[i] !== ">") return false;
    i += 1;
  } else {
    while (i < line.length) {
      const wsStart = i;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
      if (i >= line.length) return false;
      if (line[i] === ">") {
        i += 1;
        break;
      }
      if (line[i] === "/" && line[i + 1] === ">") {
        i += 2;
        break;
      }
      if (i === wsStart || !isAttrNameStart(line.charCodeAt(i))) return false;
      i += 1;
      while (i < line.length && isAttrNameChar(line.charCodeAt(i))) i += 1;
      const afterName = i;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
      if (i < line.length && line[i] === "=") {
        i += 1;
        while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
        if (i >= line.length) return false;
        const ch = line[i]!;
        if (ch === '"' || ch === "'") {
          const close = line.indexOf(ch, i + 1);
          if (close === -1) return false;
          i = close + 1;
        } else {
          const valStart = i;
          while (
            i < line.length &&
            line[i] !== " " &&
            line[i] !== "\t" &&
            line[i] !== '"' &&
            line[i] !== "'" &&
            line[i] !== "=" &&
            line[i] !== "<" &&
            line[i] !== ">" &&
            line[i] !== "`"
          ) {
            i += 1;
          }
          if (i === valStart) return false;
        }
      } else {
        i = afterName;
      }
    }
  }
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i === line.length;
}

export interface FenceMarker {
  readonly char: "`" | "~";
  readonly len: number;
}

export function matchFenceOpen(trimmedLine: string): FenceMarker | null {
  const ch = trimmedLine[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 1;
  while (len < trimmedLine.length && trimmedLine[len] === ch) len += 1;
  if (len < 3) return null;
  if (ch === "`" && trimmedLine.indexOf("`", len) !== -1) return null;
  return { char: ch, len };
}

export function isFenceClose(trimmedLine: string, fence: FenceMarker): boolean {
  if (trimmedLine[0] !== fence.char) return false;
  let len = 0;
  while (len < trimmedLine.length && trimmedLine[len] === fence.char) len += 1;
  if (len < fence.len) return false;
  for (let i = len; i < trimmedLine.length; i += 1) {
    if (trimmedLine[i] !== " " && trimmedLine[i] !== "\t") return false;
  }
  return true;
}

type HtmlBlockType = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export function matchHtmlBlockStart(
  trimmedLine: string,
  canStartType7: boolean,
): HtmlBlockType | null {
  if (trimmedLine[0] !== "<") return null;
  if (HTML_BLOCK_TYPE1_OPEN_RE.test(trimmedLine)) return 1;
  if (trimmedLine.startsWith("<!--")) return 2;
  if (trimmedLine.startsWith("<?")) return 3;
  if (HTML_BLOCK_TYPE4_OPEN_RE.test(trimmedLine)) return 4;
  if (trimmedLine.startsWith("<![CDATA[")) return 5;
  if (HTML_BLOCK_TYPE6_OPEN_RE.test(trimmedLine)) return 6;
  if (canStartType7 && isHtmlBlockType7Line(trimmedLine)) return 7;
  return null;
}

export function isHtmlBlockEndLine(
  type: HtmlBlockType,
  trimmedLine: string,
): boolean {
  if (type === 1) return HTML_BLOCK_TYPE1_CLOSE_RE.test(trimmedLine);
  if (type === 2) return trimmedLine.includes("-->");
  if (type === 3) return trimmedLine.includes("?>");
  if (type === 4) return trimmedLine.includes(">");
  if (type === 5) return trimmedLine.includes("]]>");
  return false;
}

export type MarkdownLineKind =
  | "blank"
  | "fence"
  | "html-block"
  | "indented-code"
  | "prose";

export interface MarkdownLineClassification {
  readonly kind: MarkdownLineKind;
  readonly bq: BlockquotePrefix;
  readonly ind: LineIndentInfo;
}

/**
 * Single-pass O(N) CommonMark block-state tracker distinguishing blank lines,
 * indented code blocks, backtick and tilde fenced code blocks (top-level and
 * blockquoted), and HTML blocks (CommonMark §4.6 Types 1-7).
 */
export class MarkdownBlockTracker {
  private prevLineBlank = true;
  private inIndentedCode = false;
  private activeFence: {
    readonly char: "`" | "~";
    readonly len: number;
    readonly quoteDepth: number;
  } | null = null;
  private activeHtmlBlock: {
    readonly type: HtmlBlockType;
    readonly quoteDepth: number;
  } | null = null;

  resetToBlockBoundary(): void {
    this.prevLineBlank = true;
    this.inIndentedCode = false;
    this.activeFence = null;
    this.activeHtmlBlock = null;
  }

  advanceLine(
    input: string,
    lineStart: number,
    lineEnd: number,
  ): MarkdownLineClassification {
    const cleanEnd =
      lineEnd > lineStart && input[lineEnd - 1] === "\r"
        ? lineEnd - 1
        : lineEnd;
    const bq = consumeBlockquotePrefix(input, lineStart, 16);
    const ind = measureLineIndent(input, bq.next, cleanEnd, bq.col);

    if (this.activeFence !== null) {
      if (bq.depth < this.activeFence.quoteDepth) {
        this.activeFence = null;
      } else {
        const trimmed = input.slice(ind.next, cleanEnd);
        if (
          bq.depth === this.activeFence.quoteDepth &&
          ind.cols <= 3 &&
          isFenceClose(trimmed, this.activeFence)
        ) {
          this.activeFence = null;
        }
        this.prevLineBlank = false;
        this.inIndentedCode = false;
        return { bq, ind, kind: "fence" };
      }
    }

    if (this.activeHtmlBlock !== null) {
      if (
        bq.depth < this.activeHtmlBlock.quoteDepth ||
        ((this.activeHtmlBlock.type === 6 || this.activeHtmlBlock.type === 7) &&
          ind.blank)
      ) {
        this.activeHtmlBlock = null;
      } else {
        const trimmed = input.slice(ind.next, cleanEnd);
        if (isHtmlBlockEndLine(this.activeHtmlBlock.type, trimmed)) {
          this.activeHtmlBlock = null;
        }
        this.prevLineBlank = false;
        this.inIndentedCode = false;
        return { bq, ind, kind: "html-block" };
      }
    }

    if (ind.blank) {
      this.prevLineBlank = true;
      return { bq, ind, kind: "blank" };
    }

    if (ind.cols >= 4 && (this.prevLineBlank || this.inIndentedCode)) {
      this.inIndentedCode = true;
      this.prevLineBlank = false;
      return { bq, ind, kind: "indented-code" };
    }

    this.inIndentedCode = false;
    const trimmed = input.slice(ind.next, cleanEnd);
    const canInterrupt = this.prevLineBlank;
    this.prevLineBlank = false;

    if (ind.cols <= 3) {
      const fence = matchFenceOpen(trimmed);
      if (fence !== null) {
        this.activeFence = {
          char: fence.char,
          len: fence.len,
          quoteDepth: bq.depth,
        };
        return { bq, ind, kind: "fence" };
      }
      const htmlType = matchHtmlBlockStart(trimmed, canInterrupt);
      if (htmlType !== null) {
        if (!isHtmlBlockEndLine(htmlType, trimmed)) {
          this.activeHtmlBlock = { quoteDepth: bq.depth, type: htmlType };
        }
        return { bq, ind, kind: "html-block" };
      }
    }

    return { bq, ind, kind: "prose" };
  }
}

/**
 * Pure O(N) two-pointer trim removing leading `[ \t]*\n` lines and trailing
 * `\n[ \t]*` lines (replacing quadratic `$`-anchored regexes on long blank runs).
 */
export function trimOuterBlankLinesLinear(input: string): string {
  let start = 0;
  while (start < input.length) {
    let j = start;
    while (j < input.length && (input[j] === " " || input[j] === "\t")) j += 1;
    if (j < input.length && input[j] === "\n") {
      start = j + 1;
      continue;
    }
    break;
  }

  let end = input.length;
  while (end > start) {
    let j = end - 1;
    while (j >= start && (input[j] === " " || input[j] === "\t")) j -= 1;
    if (j >= start && input[j] === "\n") {
      end = j;
      continue;
    }
    break;
  }

  return start === 0 && end === input.length ? input : input.slice(start, end);
}

/** Pure O(N) collapse of 2+ leading newlines to a single newline. */
export function collapseLeadingNewlinesLinear(input: string): string {
  let i = 0;
  while (i < input.length && input[i] === "\n") i += 1;
  return i >= 2 ? input.slice(i - 1) : input;
}

/** Pure O(N) collapse of 2+ trailing newlines to a single newline. */
export function collapseTrailingNewlinesLinear(input: string): string {
  let end = input.length;
  while (end > 0 && input[end - 1] === "\n") end -= 1;
  return input.length - end >= 2 ? input.slice(0, end + 1) : input;
}
