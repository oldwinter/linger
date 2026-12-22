/**
 * Zero-dependency, linear-time CommonMark math sentinel deciding whether to
 * dynamically import the offline KaTeX renderer chunk.
 *
 * Strictly scopes inline code backtick spans and inline `$...$` / `$$...$$`
 * matching to individual CommonMark leaf blocks (never crossing Setext heading
 * underlines, ATX headings, thematic breaks, blockquotes, list items, fenced
 * code blocks, indented code blocks, or blank lines) so code regions never
 * trigger the lazy KaTeX chunk and real formulas after a Setext heading are
 * never swallowed by an earlier unmatched backtick run.
 */

const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const CLOSING_FORBIDDEN_AFTER_RE = /[A-Za-z0-9_$]/u;
const WHITESPACE_RE = /[ \t]/u;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/u;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/u;
const GFM_TABLE_DELIM_RE =
  /^\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/u;
const THEMATIC_BREAK_RE =
  /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const LIST_MARKER_RE = /^([-*+]|\d{1,9}[.)])(?:[ \t]|$)/u;

interface MarkdownLine {
  readonly ending: string;
  readonly text: string;
}

interface LineCursor {
  /** Visual column from start of line (tab stops every 4 columns). */
  readonly col: number;
  /** Character index in the line string. */
  readonly index: number;
  /** Remaining unconsumed visual columns of a partially consumed tab at `index`. */
  readonly pendingTabCols: number;
}

type OpenContainer =
  | { readonly kind: "blockquote" }
  | { readonly contentIndent: number; readonly kind: "list" };

interface ActiveFence {
  readonly char: "`" | "~";
  readonly containerDepth: number;
  readonly length: number;
}

interface ActiveIndentedCode {
  readonly containerDepth: number;
}

interface ActiveMathFlow {
  readonly containerDepth: number;
  hasContent: boolean;
  readonly length: number;
}

interface BlockClassification {
  /** True when a non-empty CommonMark block `$$\n...\n$$` (`mathFlow`) was found. */
  readonly hasFlowMath: boolean;
  /**
   * Per-line inline-prose block ID (`>= 1`). Lines belonging to code blocks,
   * blank lines, Setext underlines, thematic breaks, or `mathFlow` blocks get
   * `0` so inline code/math scanning never crosses block boundaries.
   */
  readonly proseBlockIds: readonly number[];
  /** Per-line start character index within `line.text` after stripped container prefixes. */
  readonly contentStarts: readonly number[];
}

function splitLinesPreservingEndings(text: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      if (i > start && text[i - 1] === "\r") {
        lines.push({ ending: "\r\n", text: text.slice(start, i - 1) });
      } else {
        lines.push({ ending: "\n", text: text.slice(start, i) });
      }
      start = i + 1;
    }
  }
  if (start < text.length || lines.length === 0) {
    lines.push({ ending: "", text: text.slice(start) });
  }
  return lines;
}

function peekLeadingSpaces(
  line: string,
  cursor: LineCursor,
): { readonly next: LineCursor; readonly spaces: number } {
  let { col, index } = cursor;
  let spaces = 0;

  if (cursor.pendingTabCols > 0) {
    spaces += cursor.pendingTabCols;
    col += cursor.pendingTabCols;
    index += 1;
  }

  while (index < line.length) {
    const ch = line[index];
    if (ch === " ") {
      spaces += 1;
      col += 1;
      index += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      spaces += tabWidth;
      col += tabWidth;
      index += 1;
    } else {
      break;
    }
  }

  return {
    next: { col, index, pendingTabCols: 0 },
    spaces,
  };
}

function consumeColumns(
  line: string,
  cursor: LineCursor,
  colsToConsume: number,
): LineCursor {
  let { col, index, pendingTabCols } = cursor;
  let remaining = colsToConsume;

  while (remaining > 0) {
    if (pendingTabCols > 0) {
      const take = Math.min(remaining, pendingTabCols);
      pendingTabCols -= take;
      col += take;
      remaining -= take;
      if (pendingTabCols === 0) {
        index += 1;
      }
      continue;
    }
    if (index >= line.length) break;
    const ch = line[index];
    if (ch === " ") {
      col += 1;
      index += 1;
      remaining -= 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      if (remaining >= tabWidth) {
        col += tabWidth;
        index += 1;
        remaining -= tabWidth;
      } else {
        col += remaining;
        pendingTabCols = tabWidth - remaining;
        remaining = 0;
      }
    } else {
      break;
    }
  }

  return { col, index, pendingTabCols };
}

function consumeOptionalSpaceCol(line: string, cursor: LineCursor): LineCursor {
  if (cursor.pendingTabCols > 0) {
    return consumeColumns(line, cursor, 1);
  }
  const ch = line[cursor.index];
  if (ch === " " || ch === "\t") {
    return consumeColumns(line, cursor, 1);
  }
  return cursor;
}

function isRestBlank(line: string, cursor: LineCursor): boolean {
  const { next } = peekLeadingSpaces(line, cursor);
  return next.index >= line.length;
}

function matchFenceOpenContent(
  trimmed: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return null;
  let length = 0;
  while (length < trimmed.length && trimmed[length] === ch) {
    length += 1;
  }
  if (length < 3) return null;
  // Backtick info strings cannot contain backticks in CommonMark.
  if (ch === "`" && trimmed.slice(length).includes("`")) {
    return null;
  }
  return { char: ch, length };
}

function isFenceCloseAtCursor(
  line: string,
  cursor: LineCursor,
  fenceChar: "`" | "~" | "$",
  fenceLength: number,
): boolean {
  const { next, spaces } = peekLeadingSpaces(line, cursor);
  if (spaces > 3) return false;
  let count = 0;
  while (
    next.index + count < line.length &&
    line[next.index + count] === fenceChar
  ) {
    count += 1;
  }
  if (count < fenceLength) return false;
  for (let i = next.index + count; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/**
 * Matches a CommonMark `micromark-extension-math` flow-math opener (`$$` or
 * longer dollar fence with optional meta containing no `$`).
 */
function matchMathFlowOpen(trimmed: string): number {
  if (trimmed[0] !== "$" || trimmed[1] !== "$") return 0;
  let length = 0;
  while (length < trimmed.length && trimmed[length] === "$") {
    length += 1;
  }
  if (trimmed.slice(length).includes("$")) {
    return 0;
  }
  return length;
}

/**
 * Pass 1: classifies each line into CommonMark blocks with strict leaf-block
 * group IDs so inline backticks and inline `$` never cross Setext underlines,
 * ATX headings, thematic breaks, blockquotes, list items, or code blocks.
 */
function classifyBlocks(lines: readonly MarkdownLine[]): BlockClassification {
  const proseBlockIds = new Array<number>(lines.length).fill(0);
  const contentStarts = new Array<number>(lines.length).fill(0);
  const containers: OpenContainer[] = [];
  let activeFence: ActiveFence | null = null;
  let activeIndented: ActiveIndentedCode | null = null;
  let activeMathFlow: ActiveMathFlow | null = null;
  let hasFlowMath = false;
  let inTable = false;
  let currentParagraphBlockId = 0;
  let nextBlockId = 1;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!.text;
    let cursor: LineCursor = { col: 0, index: 0, pendingTabCols: 0 };

    // Step 1: match already-open containers from outermost to innermost.
    let matchedCount = 0;
    for (let c = 0; c < containers.length; c += 1) {
      const container = containers[c]!;
      if (container.kind === "blockquote") {
        const { next, spaces } = peekLeadingSpaces(lineText, cursor);
        if (spaces <= 3 && lineText[next.index] === ">") {
          cursor = consumeOptionalSpaceCol(lineText, {
            col: next.col + 1,
            index: next.index + 1,
            pendingTabCols: 0,
          });
          matchedCount += 1;
        } else {
          break;
        }
      } else if (isRestBlank(lineText, cursor)) {
        cursor = { col: cursor.col, index: lineText.length, pendingTabCols: 0 };
        matchedCount += 1;
      } else {
        const { spaces } = peekLeadingSpaces(lineText, cursor);
        if (spaces >= container.contentIndent) {
          cursor = consumeColumns(lineText, cursor, container.contentIndent);
          matchedCount += 1;
        } else {
          break;
        }
      }
    }

    // Step 2: continue or close an active fenced code, mathFlow, or indented code block.
    if (activeFence !== null) {
      if (matchedCount >= activeFence.containerDepth) {
        if (
          matchedCount === activeFence.containerDepth &&
          isFenceCloseAtCursor(
            lineText,
            cursor,
            activeFence.char,
            activeFence.length,
          )
        ) {
          activeFence = null;
        }
        continue;
      }
      activeFence = null;
      currentParagraphBlockId = 0;
    }

    if (activeMathFlow !== null) {
      if (matchedCount >= activeMathFlow.containerDepth) {
        if (
          matchedCount === activeMathFlow.containerDepth &&
          isFenceCloseAtCursor(lineText, cursor, "$", activeMathFlow.length)
        ) {
          if (activeMathFlow.hasContent) {
            hasFlowMath = true;
          }
          activeMathFlow = null;
        } else if (!isRestBlank(lineText, cursor)) {
          activeMathFlow.hasContent = true;
        }
        continue;
      }
      if (activeMathFlow.hasContent) {
        hasFlowMath = true;
      }
      activeMathFlow = null;
      currentParagraphBlockId = 0;
    }

    if (activeIndented !== null) {
      const blank = isRestBlank(lineText, cursor);
      const { spaces } = peekLeadingSpaces(lineText, cursor);
      if (
        matchedCount >= activeIndented.containerDepth &&
        (blank || spaces >= 4)
      ) {
        continue;
      }
      activeIndented = null;
      currentParagraphBlockId = 0;
    }

    if (matchedCount < containers.length) {
      containers.length = matchedCount;
      currentParagraphBlockId = 0;
      inTable = false;
    }

    if (isRestBlank(lineText, cursor)) {
      currentParagraphBlockId = 0;
      inTable = false;
      continue;
    }

    // Step 3: open new nested containers (`>` / list markers) and classify the
    // leaf block on this line.
    while (true) {
      const { next, spaces } = peekLeadingSpaces(lineText, cursor);
      const trimmed = lineText.slice(next.index);
      if (trimmed.length === 0) {
        currentParagraphBlockId = 0;
        break;
      }

      const inParagraph = currentParagraphBlockId !== 0;

      if (!inParagraph && spaces >= 4) {
        activeIndented = { containerDepth: containers.length };
        break;
      }

      if (spaces <= 3) {
        if (trimmed[0] === ">") {
          cursor = consumeOptionalSpaceCol(lineText, {
            col: next.col + 1,
            index: next.index + 1,
            pendingTabCols: 0,
          });
          containers.push({ kind: "blockquote" });
          currentParagraphBlockId = 0;
          continue;
        }

        if (inParagraph && SETEXT_UNDERLINE_RE.test(trimmed)) {
          // CommonMark Setext heading underline terminates the heading leaf
          // block so the next line always starts a fresh block.
          currentParagraphBlockId = 0;
          inTable = false;
          break;
        }

        if (inParagraph && GFM_TABLE_DELIM_RE.test(trimmed)) {
          // GFM table delimiter ends the header row and starts row-isolated
          // table body lines so backticks never pair across table rows.
          currentParagraphBlockId = 0;
          inTable = true;
          break;
        }

        if (THEMATIC_BREAK_RE.test(trimmed)) {
          currentParagraphBlockId = 0;
          inTable = false;
          break;
        }

        const fence = matchFenceOpenContent(trimmed);
        if (fence) {
          activeFence = {
            char: fence.char,
            containerDepth: containers.length,
            length: fence.length,
          };
          currentParagraphBlockId = 0;
          break;
        }

        const mathFlowLen = matchMathFlowOpen(trimmed);
        if (mathFlowLen >= 2) {
          activeMathFlow = {
            containerDepth: containers.length,
            hasContent: false,
            length: mathFlowLen,
          };
          currentParagraphBlockId = 0;
          break;
        }

        if (ATX_HEADING_RE.test(trimmed)) {
          // An ATX heading is a single-line leaf block: give it its own block
          // ID so unmatched backticks in a heading never pair with the next line.
          proseBlockIds[idx] = nextBlockId;
          contentStarts[idx] = next.index;
          nextBlockId += 1;
          currentParagraphBlockId = 0;
          break;
        }

        const listMatch = LIST_MARKER_RE.exec(trimmed);
        if (listMatch) {
          const marker = listMatch[1]!;
          const afterMarkerCursor: LineCursor = {
            col: next.col + marker.length,
            index: next.index + marker.length,
            pendingTabCols: 0,
          };
          const afterBlank = isRestBlank(lineText, afterMarkerCursor);
          const isOrdered = marker.length > 1;
          const canInterruptParagraph =
            !inParagraph ||
            (!afterBlank && (!isOrdered || marker === "1." || marker === "1)"));

          if (canInterruptParagraph) {
            const { spaces: afterSpaces } = peekLeadingSpaces(
              lineText,
              afterMarkerCursor,
            );
            const markerPadding =
              afterBlank || afterSpaces >= 5 ? 1 : afterSpaces;
            const contentIndent = spaces + marker.length + markerPadding;
            containers.push({ contentIndent, kind: "list" });
            cursor = consumeColumns(lineText, afterMarkerCursor, markerPadding);
            currentParagraphBlockId = 0;
            continue;
          }
        }
      }

      if (inTable) {
        if (trimmed.includes("|")) {
          proseBlockIds[idx] = nextBlockId;
          contentStarts[idx] = next.index;
          nextBlockId += 1;
          currentParagraphBlockId = 0;
          break;
        }
        inTable = false;
      }

      if (currentParagraphBlockId === 0) {
        currentParagraphBlockId = nextBlockId;
        nextBlockId += 1;
      }
      proseBlockIds[idx] = currentParagraphBlockId;
      contentStarts[idx] = next.index;
      break;
    }
  }

  if (activeMathFlow !== null && activeMathFlow.hasContent) {
    hasFlowMath = true;
  }

  return { contentStarts, hasFlowMath, proseBlockIds };
}

function findInlineCodeEnd(text: string, start: number): number {
  let tickCount = 0;
  while (start + tickCount < text.length && text[start + tickCount] === "`") {
    tickCount += 1;
  }
  let cursor = start + tickCount;
  while (cursor < text.length) {
    if (text[cursor] === "`") {
      let run = 0;
      while (cursor + run < text.length && text[cursor + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return cursor + run;
      }
      cursor += run;
      continue;
    }
    cursor += 1;
  }
  return -1;
}

function findDisplayMathClose(text: string, startAfterOpen: number): number {
  let cursor = startAfterOpen;
  while (cursor < text.length) {
    if (text[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (text[cursor] === "$" && text[cursor + 1] === "$") {
      return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function findInlineMathClose(text: string, openIndex: number): number {
  const prev = openIndex > 0 ? text[openIndex - 1] : undefined;
  const next = text[openIndex + 1];
  if (
    !next ||
    next === "$" ||
    next === "\n" ||
    next === "\r" ||
    WHITESPACE_RE.test(next)
  ) {
    return -1;
  }
  if (prev && ASCII_ALNUM_RE.test(prev)) {
    return -1;
  }

  let cursor = openIndex + 1;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === "\n" || ch === "\r") {
      return -1;
    }
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "$") {
      if (text[cursor + 1] === "$") {
        return -1;
      }
      const beforeClose = text[cursor - 1];
      const afterClose = text[cursor + 1];
      if (!beforeClose || WHITESPACE_RE.test(beforeClose)) {
        return -1;
      }
      if (afterClose && CLOSING_FORBIDDEN_AFTER_RE.test(afterClose)) {
        return -1;
      }
      const inner = text.slice(openIndex + 1, cursor);
      if (inner.trim().length === 0) {
        return -1;
      }
      return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function blockContainsMath(blockText: string): boolean {
  if (!blockText.includes("$")) {
    return false;
  }

  let i = 0;
  while (i < blockText.length) {
    const ch = blockText[i]!;

    if (ch === "`") {
      const codeEnd = findInlineCodeEnd(blockText, i);
      if (codeEnd !== -1) {
        i = codeEnd;
        continue;
      }
      // CommonMark §6.1: skip the entire unmatched backtick run as literal text.
      let run = 1;
      while (i + run < blockText.length && blockText[i + run] === "`") {
        run += 1;
      }
      i += run;
      continue;
    }

    if (ch === "\\" && i + 1 < blockText.length) {
      i += 2;
      continue;
    }

    if (ch === "$") {
      if (blockText[i + 1] === "$") {
        let run = 2;
        while (blockText[i + run] === "$") run += 1;
        if (run === 2) {
          const closeIdx = findDisplayMathClose(blockText, i + 2);
          if (closeIdx !== -1) {
            const inner = blockText.slice(i + 2, closeIdx);
            if (inner.trim().length > 0) {
              return true;
            }
          }
        }
        i += run;
        continue;
      }

      if (findInlineMathClose(blockText, i) !== -1) {
        return true;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return false;
}

/**
 * Fast zero-dependency CommonMark sentinel deciding whether `markdown` contains
 * genuine math syntax outside code blocks and block-scoped inline code spans.
 */
export function containsMathSyntax(markdown: string): boolean {
  if (!markdown.includes("$")) {
    return false;
  }

  const lines = splitLinesPreservingEndings(markdown);
  const { contentStarts, hasFlowMath, proseBlockIds } = classifyBlocks(lines);
  if (hasFlowMath) {
    return true;
  }

  let idx = 0;
  while (idx < lines.length) {
    const blockId = proseBlockIds[idx]!;
    if (blockId === 0) {
      idx += 1;
      continue;
    }

    let blockText = "";
    while (idx < lines.length && proseBlockIds[idx] === blockId) {
      const line = lines[idx]!;
      const content = line.text.slice(contentStarts[idx]);
      blockText += blockText.length > 0 ? `\n${content}` : content;
      idx += 1;
    }

    if (blockContainsMath(blockText)) {
      return true;
    }
  }

  return false;
}
