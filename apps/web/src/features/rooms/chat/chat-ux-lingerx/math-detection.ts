/**
 * Zero-dependency, linear-time Markdown math detector and currency dollar guard.
 *
 * Keeps ordinary chat messages off the lazy KaTeX chunk while protecting
 * currency amounts (`$5 and $10`, `USD $20`, `$5-$10`) and shell variables
 * (`$HOME/$USER`) both during detection and inside mixed math + currency prose.
 */

const ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const CLOSING_FORBIDDEN_AFTER_RE = /[A-Za-z0-9_$]/u;
const WHITESPACE_RE = /[ \t]/u;

export interface MathAnalysisResult {
  readonly hasMath: boolean;
  /**
   * Markdown with non-math stray/currency `$` outside code blocks/spans escaped
   * to `\$`, so `remark-math` never mistakes `$5 and $10` for inline math when
   * another real formula exists in the same message.
   */
  readonly preparedMarkdown: string;
}

function isLineStart(text: string, index: number): boolean {
  return index === 0 || text[index - 1] === "\n";
}

function matchFenceOpen(
  text: string,
  lineStart: number,
): {
  readonly char: "`" | "~";
  readonly length: number;
  readonly lineEnd: number;
} | null {
  let cursor = lineStart;
  let spaces = 0;
  while (cursor < text.length && text[cursor] === " " && spaces < 3) {
    cursor += 1;
    spaces += 1;
  }
  const ch = text[cursor];
  if (ch !== "`" && ch !== "~") return null;
  let length = 0;
  while (cursor + length < text.length && text[cursor + length] === ch) {
    length += 1;
  }
  if (length < 3) return null;
  const lineEndIdx = text.indexOf("\n", cursor + length);
  const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;
  // Backtick info strings cannot contain backticks in CommonMark.
  if (ch === "`" && text.slice(cursor + length, lineEnd).includes("`")) {
    return null;
  }
  return { char: ch, length, lineEnd };
}

function isFenceClose(
  text: string,
  lineStart: number,
  fenceChar: "`" | "~",
  fenceLength: number,
): number | null {
  let cursor = lineStart;
  let spaces = 0;
  while (cursor < text.length && text[cursor] === " " && spaces < 3) {
    cursor += 1;
    spaces += 1;
  }
  let count = 0;
  while (cursor + count < text.length && text[cursor + count] === fenceChar) {
    count += 1;
  }
  if (count < fenceLength) return null;
  cursor += count;
  while (
    cursor < text.length &&
    (text[cursor] === " " || text[cursor] === "\t" || text[cursor] === "\r")
  ) {
    cursor += 1;
  }
  if (cursor < text.length && text[cursor] !== "\n") return null;
  return cursor < text.length ? cursor + 1 : cursor;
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
 * Analyzes `markdown` in one pass, returning whether it contains valid math
 * delimiters (`$...$` or `$$...$$`) outside code blocks/spans plus a copy with
 * non-math `$` characters escaped for safe `remark-math` parsing.
 */
export function analyzeMathMarkdown(markdown: string): MathAnalysisResult {
  if (!markdown.includes("$")) {
    return { hasMath: false, preparedMarkdown: markdown };
  }

  let hasMath = false;
  let out = "";
  let i = 0;

  while (i < markdown.length) {
    if (isLineStart(markdown, i)) {
      const fence = matchFenceOpen(markdown, i);
      if (fence) {
        let blockEnd =
          fence.lineEnd < markdown.length ? fence.lineEnd + 1 : markdown.length;
        while (blockEnd < markdown.length) {
          const closedEnd = isFenceClose(
            markdown,
            blockEnd,
            fence.char,
            fence.length,
          );
          if (closedEnd !== null) {
            blockEnd = closedEnd;
            break;
          }
          const nextNl = markdown.indexOf("\n", blockEnd);
          blockEnd = nextNl === -1 ? markdown.length : nextNl + 1;
        }
        out += markdown.slice(i, blockEnd);
        i = blockEnd;
        continue;
      }
    }

    const ch = markdown[i]!;

    if (ch === "`") {
      const codeEnd = findInlineCodeEnd(markdown, i);
      if (codeEnd !== -1) {
        out += markdown.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < markdown.length) {
      out += markdown.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "$") {
      if (markdown[i + 1] === "$") {
        // Count consecutive `$` so `$$$` / `$$$$` do not falsely trigger display math.
        let run = 2;
        while (markdown[i + run] === "$") run += 1;
        if (run === 2) {
          const closeIdx = findDisplayMathClose(markdown, i + 2);
          if (
            closeIdx !== -1 &&
            markdown.slice(i + 2, closeIdx).trim().length > 0
          ) {
            hasMath = true;
            out += markdown.slice(i, closeIdx + 2);
            i = closeIdx + 2;
            continue;
          }
        }
        // Stray/unclosed `$$` (or longer run): escape each `$` so remark-math
        // leaves it as literal text.
        out += "\\$".repeat(run);
        i += run;
        continue;
      }

      const closeIdx = findInlineMathClose(markdown, i);
      if (closeIdx !== -1) {
        hasMath = true;
        out += markdown.slice(i, closeIdx + 1);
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

  return {
    hasMath,
    preparedMarkdown: hasMath ? out : markdown,
  };
}

/** Fast zero-dependency check deciding whether to load the lazy KaTeX chunk. */
export function containsMathSyntax(markdown: string): boolean {
  return analyzeMathMarkdown(markdown).hasMath;
}
