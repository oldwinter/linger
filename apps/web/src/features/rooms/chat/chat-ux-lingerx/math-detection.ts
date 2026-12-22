/**
 * Zero-dependency, linear-time Markdown math detector, standalone `$$...$$`
 * display-math normalizer, and currency dollar guard.
 *
 * Strictly skips all CommonMark code regions (top-level fenced blocks,
 * arbitrarily nested blockquote/list fenced & indented code blocks, Setext
 * heading boundaries, 4-space / tab indented code blocks, and CommonMark §6.1
 * inline code spans) so code containing `$` or `$$` never triggers the lazy
 * KaTeX chunk and is never escaped or rewritten.
 */

const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const CLOSING_FORBIDDEN_AFTER_RE = /[A-Za-z0-9_$]/u;
const WHITESPACE_RE = /[ \t]/u;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/u;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/u;
const THEMATIC_BREAK_RE =
  /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const LIST_MARKER_RE = /^([-*+]|\d{1,9}[.)])(?:[ \t]|$)/u;

export interface CodeOffsetRange {
  readonly end: number;
  readonly start: number;
}

export interface MathAnalysisResult {
  readonly hasMath: boolean;
  /**
   * Markdown with non-math stray/currency `$` outside excluded code regions
   * escaped to `\$` (so `remark-math` never mistakes `$5 and $10` for inline
   * math when another real formula exists in the same message) and standalone
   * single-line `$$...$$` normalized into block display math (`$$\n...\n$$`) so
   * wide equations always render inside `.katex-display` with local scroll.
   */
  readonly preparedMarkdown: string;
}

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
  fenceChar: "`" | "~",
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
 * Pass 1: classifies each line as belonging to a block-level CommonMark code
 * region (fenced or indented, including inside arbitrarily nested blockquotes
 * and lists, and respecting Setext heading underline paragraph termination).
 */
function classifyCodeBlockLines(lines: readonly MarkdownLine[]): boolean[] {
  const isCodeLine = new Array<boolean>(lines.length).fill(false);
  const containers: OpenContainer[] = [];
  let activeFence: ActiveFence | null = null;
  let activeIndented: ActiveIndentedCode | null = null;
  let inParagraph = false;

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
      } else {
        // CommonMark list item container: blank lines continue open lists,
        // non-blank lines must indent at least `contentIndent` columns.
        if (isRestBlank(lineText, cursor)) {
          cursor = {
            col: cursor.col,
            index: lineText.length,
            pendingTabCols: 0,
          };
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
    }

    // Step 2: continue or close an active fenced / indented code block.
    if (activeFence !== null) {
      if (matchedCount >= activeFence.containerDepth) {
        isCodeLine[idx] = true;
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
      inParagraph = false;
    }

    if (activeIndented !== null) {
      const blank = isRestBlank(lineText, cursor);
      const { spaces } = peekLeadingSpaces(lineText, cursor);
      if (
        matchedCount >= activeIndented.containerDepth &&
        (blank || spaces >= 4)
      ) {
        isCodeLine[idx] = true;
        continue;
      }
      activeIndented = null;
      inParagraph = false;
    }

    if (matchedCount < containers.length) {
      containers.length = matchedCount;
      inParagraph = false;
    }

    if (isRestBlank(lineText, cursor)) {
      inParagraph = false;
      continue;
    }

    // Step 3: open any new nested containers (`>` / list markers) and classify
    // the leaf block on this line.
    while (true) {
      const { next, spaces } = peekLeadingSpaces(lineText, cursor);
      const trimmed = lineText.slice(next.index);
      if (trimmed.length === 0) {
        inParagraph = false;
        break;
      }

      if (!inParagraph && spaces >= 4) {
        isCodeLine[idx] = true;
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
          inParagraph = false;
          continue;
        }

        if (inParagraph && SETEXT_UNDERLINE_RE.test(trimmed)) {
          inParagraph = false;
          break;
        }

        if (THEMATIC_BREAK_RE.test(trimmed)) {
          inParagraph = false;
          break;
        }

        const fence = matchFenceOpenContent(trimmed);
        if (fence) {
          isCodeLine[idx] = true;
          activeFence = {
            char: fence.char,
            containerDepth: containers.length,
            length: fence.length,
          };
          inParagraph = false;
          break;
        }

        if (ATX_HEADING_RE.test(trimmed)) {
          inParagraph = false;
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
            // CommonMark §5.2: an empty list line or >= 5 spaces after marker
            // reserves 1 column of padding so the remaining >= 4 columns start
            // an indented code block inside the list item on the next iteration.
            const markerPadding =
              afterBlank || afterSpaces >= 5 ? 1 : afterSpaces;
            const contentIndent = spaces + marker.length + markerPadding;
            containers.push({ contentIndent, kind: "list" });
            cursor = consumeColumns(lineText, afterMarkerCursor, markerPadding);
            inParagraph = false;
            continue;
          }
        }
      }

      inParagraph = true;
      break;
    }
  }

  return isCodeLine;
}

function isBlankLineBreakAt(
  text: string,
  index: number,
  limit: number,
): boolean {
  if (text[index] !== "\n") return false;
  let probe = index + 1;
  while (probe < limit && (text[probe] === " " || text[probe] === "\t")) {
    probe += 1;
  }
  if (probe < limit && text[probe] === "\r") {
    probe += 1;
  }
  return probe < limit && text[probe] === "\n";
}

function findInlineCodeEnd(text: string, start: number, limit: number): number {
  let tickCount = 0;
  while (start + tickCount < limit && text[start + tickCount] === "`") {
    tickCount += 1;
  }
  let cursor = start + tickCount;
  while (cursor < limit) {
    // Inline code spans in CommonMark cannot cross blank lines.
    if (isBlankLineBreakAt(text, cursor, limit)) {
      return -1;
    }
    if (text[cursor] === "`") {
      let run = 0;
      while (cursor + run < limit && text[cursor + run] === "`") {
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

function findDisplayMathClose(
  text: string,
  startAfterOpen: number,
  limit: number,
): number {
  let cursor = startAfterOpen;
  while (cursor < limit) {
    if (text[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (
      text[cursor] === "$" &&
      cursor + 1 < limit &&
      text[cursor + 1] === "$"
    ) {
      return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function findInlineMathClose(
  text: string,
  openIndex: number,
  limit: number,
): number {
  const prev = openIndex > 0 ? text[openIndex - 1] : undefined;
  const next = openIndex + 1 < limit ? text[openIndex + 1] : undefined;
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
  while (cursor < limit) {
    const ch = text[cursor]!;
    if (ch === "\n" || ch === "\r") {
      return -1;
    }
    if (ch === "\\") {
      // Escaped characters (including `\$`) stay inside the math expression.
      cursor += 2;
      continue;
    }
    if (ch === "$") {
      // The very first unescaped `$` terminates the candidate; never jump over
      // an unescaped `$` (which prevents `$10 ... $x$` from pairing across `$x`).
      if (cursor + 1 < text.length && text[cursor + 1] === "$") {
        return -1;
      }
      const beforeClose = text[cursor - 1];
      const afterClose =
        cursor + 1 < text.length ? text[cursor + 1] : undefined;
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

/**
 * Checks whether a single-line `$$...$$` stands alone on its line (allowing
 * only optional blockquote / list container prefixes and <= 3 leading spaces
 * before `$$`, and horizontal whitespace after `$$`). Returns the line
 * continuation prefix for lines 2 and 3 of the normalized display block.
 */
function standaloneDisplayContinuationPrefix(
  fullText: string,
  openIdx: number,
  closeEndIdx: number,
): string | null {
  const lineStart = fullText.lastIndexOf("\n", openIdx - 1) + 1;
  const before = fullText.slice(lineStart, openIdx);

  let afterCursor = closeEndIdx;
  while (afterCursor < fullText.length) {
    const ch = fullText[afterCursor];
    if (ch === "\n" || ch === "\r") {
      break;
    }
    if (ch !== " " && ch !== "\t") {
      return null;
    }
    afterCursor += 1;
  }

  let cursor: LineCursor = { col: 0, index: 0, pendingTabCols: 0 };
  let continuation = "";

  while (cursor.index < before.length) {
    const { next, spaces } = peekLeadingSpaces(before, cursor);
    if (next.index >= before.length) {
      // Only horizontal whitespace remains before `$$`. Require <= 3 columns so
      // `remark-math` parses the normalized `$$` as a mathFlow block rather than
      // an indented code block.
      if (spaces > 3) return null;
      continuation += before.slice(cursor.index);
      break;
    }

    if (spaces > 3) return null;
    const rest = before.slice(next.index);
    if (rest[0] === ">") {
      const afterGt = consumeOptionalSpaceCol(before, {
        col: next.col + 1,
        index: next.index + 1,
        pendingTabCols: 0,
      });
      continuation += before.slice(cursor.index, afterGt.index);
      cursor = afterGt;
      continue;
    }

    const listMatch = LIST_MARKER_RE.exec(rest);
    if (listMatch) {
      const marker = listMatch[1]!;
      const afterMarker: LineCursor = {
        col: next.col + marker.length,
        index: next.index + marker.length,
        pendingTabCols: 0,
      };
      const { next: afterPad, spaces: padSpaces } = peekLeadingSpaces(
        before,
        afterMarker,
      );
      if (padSpaces === 0 || padSpaces >= 5) return null;
      continuation += " ".repeat(spaces + marker.length + padSpaces);
      cursor = afterPad;
      continue;
    }

    return null;
  }

  return continuation;
}

function analyzeProseSlice(
  fullText: string,
  sliceStart: number,
  sliceEnd: number,
  scanInlineCode: boolean,
): {
  readonly hasMath: boolean;
  readonly out: string;
} {
  if (sliceStart >= sliceEnd) {
    return { hasMath: false, out: "" };
  }
  const firstDollar = fullText.indexOf("$", sliceStart);
  if (firstDollar === -1 || firstDollar >= sliceEnd) {
    return { hasMath: false, out: fullText.slice(sliceStart, sliceEnd) };
  }

  let hasMath = false;
  let out = "";
  let i = sliceStart;

  while (i < sliceEnd) {
    const ch = fullText[i]!;

    if (scanInlineCode && ch === "`") {
      const codeEnd = findInlineCodeEnd(fullText, i, sliceEnd);
      if (codeEnd !== -1) {
        out += fullText.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      // CommonMark §6.1: an unmatched backtick string of length N is literal
      // text as a whole — never split it so subsequent shorter code spans
      // (e.g. `` foo `echo $HOME` ) still pair accurately.
      let run = 1;
      while (i + run < sliceEnd && fullText[i + run] === "`") {
        run += 1;
      }
      out += fullText.slice(i, i + run);
      i += run;
      continue;
    }

    if (ch === "\\" && i + 1 < sliceEnd) {
      out += fullText.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "$") {
      if (i + 1 < sliceEnd && fullText[i + 1] === "$") {
        // Count consecutive `$` so `$$$` / `$$$$` do not falsely trigger display math.
        let run = 2;
        while (i + run < sliceEnd && fullText[i + run] === "$") run += 1;
        if (run === 2) {
          const closeIdx = findDisplayMathClose(fullText, i + 2, sliceEnd);
          if (closeIdx !== -1) {
            const inner = fullText.slice(i + 2, closeIdx);
            if (inner.trim().length > 0) {
              hasMath = true;
              const isSingleLine =
                !inner.includes("\n") && !inner.includes("\r");
              const continuationPrefix = isSingleLine
                ? standaloneDisplayContinuationPrefix(fullText, i, closeIdx + 2)
                : null;
              if (continuationPrefix !== null) {
                // Normalize standalone single-line `$$...$$` into block display
                // math so `remark-math` renders it inside `.katex-display` with
                // local horizontal scroll instead of clipping on narrow viewports.
                out += `$$\n${continuationPrefix}${inner.trim()}\n${continuationPrefix}$$`;
              } else {
                out += fullText.slice(i, closeIdx + 2);
              }
              i = closeIdx + 2;
              continue;
            }
          }
        }
        // Stray/unclosed `$$` (or longer run): escape each `$` so remark-math
        // leaves it as literal text.
        out += "\\$".repeat(run);
        i += run;
        continue;
      }

      const closeIdx = findInlineMathClose(fullText, i, sliceEnd);
      if (closeIdx !== -1) {
        hasMath = true;
        out += fullText.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }

      // Non-math currency / shell variable `$`: escape for remark-math.
      out += "\\$";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { hasMath, out };
}

/**
 * Prepares `markdown` for `remark-math` + `rehype-katex` while treating every
 * supplied `[start, end)` range (e.g. exact CommonMark AST `code`, `inlineCode`,
 * `html`, and link-destination offsets) as immutable verbatim source.
 */
export function prepareMathExcludingRanges(
  markdown: string,
  excludedRanges: readonly CodeOffsetRange[],
): MathAnalysisResult {
  if (!markdown.includes("$")) {
    return { hasMath: false, preparedMarkdown: markdown };
  }

  const clamped: CodeOffsetRange[] = [];
  for (const range of excludedRanges) {
    const start = Math.min(markdown.length, Math.max(0, range.start));
    const end = Math.min(markdown.length, Math.max(0, range.end));
    if (end > start) {
      clamped.push({ end, start });
    }
  }
  clamped.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: CodeOffsetRange[] = [];
  for (const range of clamped) {
    const prev = merged.at(-1);
    if (prev && range.start <= prev.end) {
      merged[merged.length - 1] = {
        end: Math.max(prev.end, range.end),
        start: prev.start,
      };
    } else {
      merged.push(range);
    }
  }

  let hasMath = false;
  let out = "";
  let cursor = 0;

  for (const range of merged) {
    if (range.start > cursor) {
      const prose = analyzeProseSlice(markdown, cursor, range.start, false);
      if (prose.hasMath) hasMath = true;
      out += prose.out;
    }
    out += markdown.slice(range.start, range.end);
    cursor = range.end;
  }

  if (cursor < markdown.length) {
    const prose = analyzeProseSlice(markdown, cursor, markdown.length, false);
    if (prose.hasMath) hasMath = true;
    out += prose.out;
  }

  return {
    hasMath,
    preparedMarkdown: hasMath ? out : markdown,
  };
}

/**
 * Zero-dependency analysis used by `containsMathSyntax` to decide whether to
 * load the lazy KaTeX chunk. Skips all CommonMark code blocks and inline code
 * spans verbatim.
 */
export function analyzeMathMarkdown(markdown: string): MathAnalysisResult {
  if (!markdown.includes("$")) {
    return { hasMath: false, preparedMarkdown: markdown };
  }

  const lines = splitLinesPreservingEndings(markdown);
  const isCodeLine = classifyCodeBlockLines(lines);

  let hasMath = false;
  let prepared = "";
  let offset = 0;
  let idx = 0;

  while (idx < lines.length) {
    if (isCodeLine[idx]) {
      const blockStart = offset;
      while (idx < lines.length && isCodeLine[idx]) {
        const line = lines[idx]!;
        offset += line.text.length + line.ending.length;
        idx += 1;
      }
      prepared += markdown.slice(blockStart, offset);
      continue;
    }

    const proseStart = offset;
    while (idx < lines.length && !isCodeLine[idx]) {
      const line = lines[idx]!;
      offset += line.text.length + line.ending.length;
      idx += 1;
    }
    const result = analyzeProseSlice(markdown, proseStart, offset, true);
    if (result.hasMath) {
      hasMath = true;
    }
    prepared += result.out;
  }

  return {
    hasMath,
    preparedMarkdown: hasMath ? prepared : markdown,
  };
}

/** Fast zero-dependency check deciding whether to load the lazy KaTeX chunk. */
export function containsMathSyntax(markdown: string): boolean {
  return analyzeMathMarkdown(markdown).hasMath;
}
