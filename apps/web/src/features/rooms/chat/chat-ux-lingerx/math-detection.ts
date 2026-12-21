/**
 * Zero-dependency, linear-time Markdown math detector, standalone `$$...$$`
 * display-math normalizer, and currency dollar guard.
 *
 * Strictly skips all CommonMark code regions (top-level fenced blocks,
 * blockquote- and list-nested fenced blocks, 4-space / tab indented code
 * blocks, and inline code spans) so code containing `$` or `$$` never triggers
 * the lazy KaTeX chunk and is never escaped or rewritten.
 */

const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const CLOSING_FORBIDDEN_AFTER_RE = /[A-Za-z0-9_$]/u;
const WHITESPACE_RE = /[ \t]/u;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/u;
const THEMATIC_BREAK_RE =
  /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const LIST_MARKER_RE = /^([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/u;

export interface MathAnalysisResult {
  readonly hasMath: boolean;
  /**
   * Markdown with non-math stray/currency `$` outside code blocks/spans escaped
   * to `\$` (so `remark-math` never mistakes `$5 and $10` for inline math when
   * another real formula exists in the same message) and standalone single-line
   * `$$...$$` normalized into block display math (`$$\n...\n$$`) so wide
   * equations always render inside `.katex-display` with local horizontal scroll.
   */
  readonly preparedMarkdown: string;
}

interface MarkdownLine {
  readonly ending: string;
  readonly text: string;
}

interface BlockquoteStrip {
  readonly content: string;
  readonly depth: number;
  readonly prefix: string;
}

interface ActiveFence {
  readonly bqDepth: number;
  readonly char: "`" | "~";
  readonly length: number;
}

interface ActiveIndentedCode {
  readonly bqDepth: number;
  readonly minIndent: number;
}

interface ActiveList {
  readonly bqDepth: number;
  readonly contentIndent: number;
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

function stripBlockquotePrefix(line: string): BlockquoteStrip {
  let cursor = 0;
  let depth = 0;

  while (cursor < line.length) {
    let probe = cursor;
    let spaces = 0;
    while (probe < line.length && line[probe] === " " && spaces < 3) {
      probe += 1;
      spaces += 1;
    }
    if (line[probe] !== ">") {
      break;
    }
    depth += 1;
    probe += 1;
    if (probe < line.length && line[probe] === " ") {
      probe += 1;
    }
    cursor = probe;
  }

  return {
    content: line.slice(cursor),
    depth,
    prefix: line.slice(0, cursor),
  };
}

function measureLeadingIndent(text: string): {
  readonly cols: number;
  readonly index: number;
} {
  let cols = 0;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === " ") {
      cols += 1;
      index += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { cols, index };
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

function isFenceCloseContent(
  content: string,
  fenceChar: "`" | "~",
  fenceLength: number,
): boolean {
  const { cols, index } = measureLeadingIndent(content);
  if (cols > 3) return false;
  let count = 0;
  while (
    index + count < content.length &&
    content[index + count] === fenceChar
  ) {
    count += 1;
  }
  if (count < fenceLength) return false;
  for (let i = index + count; i < content.length; i += 1) {
    const ch = content[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/**
 * Pass 1: classifies each line as belonging to a block-level Markdown code
 * region (fenced or indented, including inside blockquotes and lists) vs prose.
 */
function classifyCodeBlockLines(lines: readonly MarkdownLine[]): boolean[] {
  const isCodeLine = new Array<boolean>(lines.length).fill(false);
  let activeFence: ActiveFence | null = null;
  let activeIndented: ActiveIndentedCode | null = null;
  let activeList: ActiveList | null = null;
  let inParagraph = false;
  let prevBqDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const bq = stripBlockquotePrefix(line.text);
    const { cols: indentCols, index: firstNonSpace } = measureLeadingIndent(
      bq.content,
    );
    const trimmed = bq.content.slice(firstNonSpace);
    const isBlank = trimmed.length === 0;

    if (bq.depth !== prevBqDepth) {
      inParagraph = false;
    }
    prevBqDepth = bq.depth;

    if (activeFence !== null) {
      if (bq.depth < activeFence.bqDepth) {
        activeFence = null;
        inParagraph = false;
      } else {
        isCodeLine[idx] = true;
        // Allow fence close when indented inside a list item as well as <= 3 spaces.
        const closeContent =
          activeList && bq.depth === activeList.bqDepth
            ? bq.content.slice(
                Math.min(firstNonSpace, activeList.contentIndent),
              )
            : bq.content;
        if (
          bq.depth === activeFence.bqDepth &&
          (isFenceCloseContent(
            bq.content,
            activeFence.char,
            activeFence.length,
          ) ||
            isFenceCloseContent(
              closeContent,
              activeFence.char,
              activeFence.length,
            ))
        ) {
          activeFence = null;
        }
        continue;
      }
    }

    if (activeIndented !== null) {
      if (
        bq.depth === activeIndented.bqDepth &&
        (isBlank || indentCols >= activeIndented.minIndent)
      ) {
        isCodeLine[idx] = true;
        continue;
      }
      activeIndented = null;
      inParagraph = false;
    }

    if (isBlank) {
      inParagraph = false;
      continue;
    }

    if (
      activeList !== null &&
      (bq.depth !== activeList.bqDepth || indentCols < activeList.contentIndent)
    ) {
      activeList = null;
    }

    const fenceMaxIndent =
      activeList !== null && bq.depth === activeList.bqDepth
        ? activeList.contentIndent + 3
        : 3;

    if (indentCols <= fenceMaxIndent) {
      const directFence = matchFenceOpenContent(trimmed);
      if (directFence) {
        isCodeLine[idx] = true;
        activeFence = {
          bqDepth: bq.depth,
          char: directFence.char,
          length: directFence.length,
        };
        inParagraph = false;
        continue;
      }
    }

    const indentedMinCols: number =
      activeList !== null && bq.depth === activeList.bqDepth
        ? activeList.contentIndent + 4
        : 4;

    if (!inParagraph && indentCols >= indentedMinCols) {
      isCodeLine[idx] = true;
      activeIndented = { bqDepth: bq.depth, minIndent: indentedMinCols };
      continue;
    }

    if (indentCols <= fenceMaxIndent) {
      const listMatch = LIST_MARKER_RE.exec(trimmed);
      if (listMatch) {
        const marker = listMatch[1]!;
        const afterMarker = trimmed.slice(marker.length);
        const afterIndent = measureLeadingIndent(afterMarker);
        const itemBody = afterMarker.slice(afterIndent.index);

        // CommonMark: a list item line followed by >= 5 spaces/columns starts an
        // indented code block inside the list item (1 separator + 4 code spaces).
        if (afterIndent.cols >= 5 && itemBody.length > 0) {
          const itemContentIndent = indentCols + marker.length + 1;
          activeList = { bqDepth: bq.depth, contentIndent: itemContentIndent };
          isCodeLine[idx] = true;
          activeIndented = {
            bqDepth: bq.depth,
            minIndent: itemContentIndent + 4,
          };
          inParagraph = false;
          continue;
        }

        const itemContentIndent =
          indentCols + marker.length + Math.max(1, afterIndent.cols);
        activeList = { bqDepth: bq.depth, contentIndent: itemContentIndent };

        // CommonMark allows a fenced code block right after a list marker (`- ```sh`).
        const inlineListFence = matchFenceOpenContent(itemBody);
        if (inlineListFence) {
          isCodeLine[idx] = true;
          activeFence = {
            bqDepth: bq.depth,
            char: inlineListFence.char,
            length: inlineListFence.length,
          };
          inParagraph = false;
          continue;
        }

        inParagraph =
          itemBody.length > 0 &&
          !ATX_HEADING_RE.test(itemBody) &&
          !THEMATIC_BREAK_RE.test(itemBody);
        continue;
      }
    }

    if (ATX_HEADING_RE.test(trimmed) || THEMATIC_BREAK_RE.test(trimmed)) {
      inParagraph = false;
    } else {
      inParagraph = true;
    }
  }

  return isCodeLine;
}

function findInlineCodeEnd(text: string, start: number): number {
  let tickCount = 0;
  while (start + tickCount < text.length && text[start + tickCount] === "`") {
    tickCount += 1;
  }
  let cursor = start + tickCount;
  while (cursor < text.length) {
    // Inline code spans in CommonMark cannot cross blank lines.
    if (
      text[cursor] === "\n" &&
      (text[cursor + 1] === "\n" ||
        (text[cursor + 1] === "\r" && text[cursor + 2] === "\n"))
    ) {
      return -1;
    }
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
      // Escaped characters (including `\$`) stay inside the math expression.
      cursor += 2;
      continue;
    }
    if (ch === "$") {
      // The very first unescaped `$` terminates the candidate; never jump over
      // an unescaped `$` (which prevents `$10 ... $x$` from pairing across `$x`).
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

/**
 * Checks whether a single-line `$$...$$` stands alone on its line (allowing
 * only optional blockquote markers and horizontal whitespace before/after).
 * Returns the leading line prefix (e.g. `""` or `"> "`) when standalone.
 */
function standaloneDisplayLinePrefix(
  segment: string,
  openIdx: number,
  closeEndIdx: number,
): string | null {
  const lineStart = segment.lastIndexOf("\n", openIdx - 1) + 1;
  const before = segment.slice(lineStart, openIdx);
  const bq = stripBlockquotePrefix(before);
  for (let i = 0; i < bq.content.length; i += 1) {
    if (bq.content[i] !== " " && bq.content[i] !== "\t") {
      return null;
    }
  }

  let afterCursor = closeEndIdx;
  while (afterCursor < segment.length) {
    const ch = segment[afterCursor];
    if (ch === "\n" || ch === "\r") {
      break;
    }
    if (ch !== " " && ch !== "\t") {
      return null;
    }
    afterCursor += 1;
  }

  return before;
}

function analyzeProseSegment(segment: string): {
  readonly hasMath: boolean;
  readonly out: string;
} {
  if (!segment.includes("$")) {
    return { hasMath: false, out: segment };
  }

  let hasMath = false;
  let out = "";
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;

    if (ch === "`") {
      const codeEnd = findInlineCodeEnd(segment, i);
      if (codeEnd !== -1) {
        out += segment.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "$") {
      if (segment[i + 1] === "$") {
        // Count consecutive `$` so `$$$` / `$$$$` do not falsely trigger display math.
        let run = 2;
        while (segment[i + run] === "$") run += 1;
        if (run === 2) {
          const closeIdx = findDisplayMathClose(segment, i + 2);
          if (closeIdx !== -1) {
            const inner = segment.slice(i + 2, closeIdx);
            if (inner.trim().length > 0) {
              hasMath = true;
              const isSingleLine =
                !inner.includes("\n") && !inner.includes("\r");
              const standalonePrefix = isSingleLine
                ? standaloneDisplayLinePrefix(segment, i, closeIdx + 2)
                : null;
              if (standalonePrefix !== null) {
                // Normalize standalone single-line `$$...$$` into block display math
                // so `remark-math` renders it inside `.katex-display` with local
                // horizontal scroll instead of clipping wide equations on mobile.
                out += `$$\n${standalonePrefix}${inner.trim()}\n${standalonePrefix}$$`;
              } else {
                out += segment.slice(i, closeIdx + 2);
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

      const closeIdx = findInlineMathClose(segment, i);
      if (closeIdx !== -1) {
        hasMath = true;
        out += segment.slice(i, closeIdx + 1);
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
 * Analyzes `markdown`, skipping all CommonMark code blocks/spans verbatim and
 * returning whether valid math delimiters exist plus normalized prose ready for
 * `remark-math` + `rehype-katex`.
 */
export function analyzeMathMarkdown(markdown: string): MathAnalysisResult {
  if (!markdown.includes("$")) {
    return { hasMath: false, preparedMarkdown: markdown };
  }

  const lines = splitLinesPreservingEndings(markdown);
  const isCodeLine = classifyCodeBlockLines(lines);

  let hasMath = false;
  let prepared = "";
  let idx = 0;

  while (idx < lines.length) {
    if (isCodeLine[idx]) {
      let chunk = "";
      while (idx < lines.length && isCodeLine[idx]) {
        const line = lines[idx]!;
        chunk += line.text + line.ending;
        idx += 1;
      }
      prepared += chunk;
      continue;
    }

    let proseChunk = "";
    while (idx < lines.length && !isCodeLine[idx]) {
      const line = lines[idx]!;
      proseChunk += line.text + line.ending;
      idx += 1;
    }
    const result = analyzeProseSegment(proseChunk);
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
