import { markdownLineEnding, markdownSpace } from "micromark-util-character";
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  Token,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";

export interface SourceRange {
  readonly end: number;
  readonly kind?: "code" | "inlineCode";
  readonly start: number;
}

export interface ProtectedCodeRangesRef {
  current: readonly SourceRange[];
  readonly rejectedFenceOffsets: Set<number>;
  source: string;
}

type ContainerFrame =
  | { readonly kind: "blockquote" }
  | { readonly indent: number; readonly kind: "list" };

interface LineCursor {
  col: number;
  idx: number;
  virtualSpaces: number;
}

interface MatchedContainerLine {
  readonly cursor: LineCursor;
  readonly isBlank: boolean;
  readonly matched: boolean;
}

interface FencePairScanResult {
  readonly clean: boolean;
  readonly closeDollarCount: number;
  readonly closeFenceEnd: number;
  readonly closeFenceStart: number;
  readonly crossedBlockCode: boolean;
  readonly hasNonSpaceContent: boolean;
  readonly intersectsCode: boolean;
  readonly sawNonCodeBlankLine: boolean;
  readonly sawNonCodeBlockBreak: boolean;
}

const LIST_PREFIX_RE = /^([-*+]|\d{1,9}[.)])[ \t]+/u;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/u;
const THEMATIC_BREAK_RE =
  /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/u;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/u;

function advanceVisualCols(text: string, startCol: number): number {
  let col = startCol;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\t") {
      col += 4 - (col % 4);
    } else {
      col += 1;
    }
  }
  return col;
}

function consumeWhitespaceCols(
  line: string,
  cursor: LineCursor,
  maxCols?: number,
): number {
  let consumed = 0;
  while (
    cursor.virtualSpaces > 0 &&
    (maxCols === undefined || consumed < maxCols)
  ) {
    cursor.virtualSpaces -= 1;
    cursor.col += 1;
    consumed += 1;
  }
  while (
    cursor.idx < line.length &&
    (maxCols === undefined || consumed < maxCols)
  ) {
    const ch = line[cursor.idx];
    if (ch === " ") {
      cursor.idx += 1;
      cursor.col += 1;
      consumed += 1;
      continue;
    }
    if (ch === "\t") {
      const width = 4 - (cursor.col % 4);
      if (maxCols === undefined || consumed + width <= maxCols) {
        cursor.idx += 1;
        cursor.col += width;
        consumed += width;
        continue;
      }
      const take = maxCols - consumed;
      cursor.idx += 1;
      cursor.col += take;
      cursor.virtualSpaces = width - take;
      consumed += take;
      break;
    }
    break;
  }
  return consumed;
}

function consumeBlockquoteMarker(line: string, cursor: LineCursor): boolean {
  const savedCol = cursor.col;
  const savedIdx = cursor.idx;
  const savedVirtual = cursor.virtualSpaces;
  const spaces = consumeWhitespaceCols(line, cursor, 3);
  if (spaces <= 3 && cursor.virtualSpaces === 0 && line[cursor.idx] === ">") {
    cursor.idx += 1;
    cursor.col += 1;
    if (line[cursor.idx] === " ") {
      cursor.idx += 1;
      cursor.col += 1;
    } else if (line[cursor.idx] === "\t") {
      const width = 4 - (cursor.col % 4);
      cursor.idx += 1;
      cursor.col += 1;
      cursor.virtualSpaces = width - 1;
    }
    return true;
  }
  cursor.col = savedCol;
  cursor.idx = savedIdx;
  cursor.virtualSpaces = savedVirtual;
  return false;
}

function isRemainingBlank(line: string, cursor: LineCursor): boolean {
  for (let i = cursor.idx; i < line.length; i += 1) {
    if (line[i] !== " " && line[i] !== "\t") {
      return false;
    }
  }
  return true;
}

/**
 * Extracts the ordered sequence of active enclosing blockquote and list-item
 * frames from the portion of the opening line preceding `openStartOffset`.
 *
 * `initialSize` is the visual column width of micromark's `linePrefix` token
 * (the 0..3 optional line-level extra spaces immediately before `$$`), which
 * is subtracted from trailing container spaces so optional line-level indent
 * is never conflated with an enclosing list item's required container width.
 */
function parseOpeningContainerPrefix(
  source: string,
  openStartOffset: number,
  initialSize: number,
): readonly ContainerFrame[] {
  let lineStart = openStartOffset;
  while (
    lineStart > 0 &&
    source[lineStart - 1] !== "\n" &&
    source[lineStart - 1] !== "\r"
  ) {
    lineStart -= 1;
  }
  const prefix = source.slice(lineStart, openStartOffset);
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  const frames: ContainerFrame[] = [];

  while (cursor.idx < prefix.length || cursor.virtualSpaces > 0) {
    const frameStartCol = cursor.col;
    const spaces = consumeWhitespaceCols(prefix, cursor);
    if (cursor.idx >= prefix.length && cursor.virtualSpaces === 0) {
      // Any trailing columns beyond micromark's optional `linePrefix` belong
      // strictly to an active enclosing list-item continuation container.
      const activeListCols = spaces - initialSize;
      if (activeListCols > 0) {
        frames.push({ indent: activeListCols, kind: "list" });
      }
      break;
    }
    if (prefix[cursor.idx] === ">") {
      if (spaces >= 4) {
        // Up to 3 of these spaces may be optional blockquote indentation rather
        // than active list width; requiring `spaces - 3` lets `consumeBlockquoteMarker`
        // accept continuation lines with 0..3 optional spaces before `>`.
        frames.push({ indent: spaces - 3, kind: "list" });
      }
      cursor.idx += 1;
      cursor.col += 1;
      if (prefix[cursor.idx] === " ") {
        cursor.idx += 1;
        cursor.col += 1;
      } else if (prefix[cursor.idx] === "\t") {
        const width = 4 - (cursor.col % 4);
        cursor.idx += 1;
        cursor.col += 1;
        cursor.virtualSpaces = width - 1;
      }
      frames.push({ kind: "blockquote" });
      continue;
    }
    const listMatch = LIST_PREFIX_RE.exec(prefix.slice(cursor.idx));
    if (listMatch) {
      const matched = listMatch[0];
      if (spaces >= 4) {
        frames.push({ indent: spaces, kind: "list" });
        const nestedStartCol = cursor.col;
        cursor.col = advanceVisualCols(matched, cursor.col);
        cursor.idx += matched.length;
        frames.push({ indent: cursor.col - nestedStartCol, kind: "list" });
        continue;
      }
      cursor.col = advanceVisualCols(matched, cursor.col);
      cursor.idx += matched.length;
      frames.push({ indent: cursor.col - frameStartCol, kind: "list" });
      continue;
    }
    break;
  }

  return frames;
}

function matchContainerFrames(
  line: string,
  frames: readonly ContainerFrame[],
): MatchedContainerLine {
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  for (const frame of frames) {
    if (frame.kind === "blockquote") {
      if (!consumeBlockquoteMarker(line, cursor)) {
        return { cursor, isBlank: false, matched: false };
      }
      continue;
    }
    if (isRemainingBlank(line, cursor)) {
      continue;
    }
    const consumed = consumeWhitespaceCols(line, cursor, frame.indent);
    if (consumed < frame.indent) {
      return { cursor, isBlank: false, matched: false };
    }
  }
  return {
    cursor,
    isBlank: isRemainingBlank(line, cursor),
    matched: true,
  };
}

function rangeIntersectsBlockCode(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): boolean {
  for (const range of ranges) {
    if (end <= range.start) return false;
    if (start < range.end && range.kind === "code") return true;
  }
  return false;
}

function isLineInsideBlockCode(
  lineStart: number,
  contentOffset: number,
  lineEnd: number,
  isBlank: boolean,
  ranges: readonly SourceRange[],
): boolean {
  if (isBlank) {
    return rangeIntersectsBlockCode(lineStart, lineStart + 1, ranges);
  }
  return rangeIntersectsBlockCode(
    contentOffset,
    Math.max(contentOffset + 1, lineEnd),
    ranges,
  );
}

function isNonCodeBlockBreakLine(
  rest: string,
  fenceIndent: number,
  prevLineWasBlank: boolean,
  prevLineWasNonCodeNonBlank: boolean,
): boolean {
  if (fenceIndent > 3 || rest.length === 0) {
    return false;
  }
  if (rest[0] === ">" || ATX_HEADING_RE.test(rest)) {
    return true;
  }
  if (THEMATIC_BREAK_RE.test(rest)) {
    return true;
  }
  if (prevLineWasNonCodeNonBlank && SETEXT_UNDERLINE_RE.test(rest)) {
    return true;
  }
  if (prevLineWasBlank && LIST_PREFIX_RE.test(rest)) {
    return true;
  }
  return false;
}

/**
 * Pure read-only lookahead over raw `source` scanning from `afterOpenLineOffset`
 * to the next non-code same-container closing `$$` fence (`>= sizeOpen`).
 *
 * Lines belonging to pre-extracted protected block `code` nodes are treated as
 * opaque code content (never mistaken for closing `$$` fences or Markdown block
 * breaks such as `# comments`, blank lines, or `> redirects`).
 */
function scanToNextClosingMathFence(
  source: string,
  openStartOffset: number,
  afterOpenLineOffset: number,
  sizeOpen: number,
  frames: readonly ContainerFrame[],
  protectedRanges: readonly SourceRange[],
): FencePairScanResult | null {
  let pos = afterOpenLineOffset;
  if (pos >= source.length) return null;
  if (source[pos] === "\r" && source[pos + 1] === "\n") {
    pos += 2;
  } else if (source[pos] === "\n" || source[pos] === "\r") {
    pos += 1;
  } else {
    return null;
  }

  let hasNonSpaceContent = false;
  let sawNonCodeBlankLine = false;
  let sawNonCodeBlockBreak = false;
  let prevLineWasBlank = false;
  let prevLineWasNonCodeNonBlank = false;

  while (pos <= source.length) {
    let lineEnd = pos;
    while (
      lineEnd < source.length &&
      source[lineEnd] !== "\n" &&
      source[lineEnd] !== "\r"
    ) {
      lineEnd += 1;
    }
    const line = source.slice(pos, lineEnd);
    const matched = matchContainerFrames(line, frames);
    if (!matched.matched) {
      return null;
    }

    const { cursor, isBlank } = matched;
    const fenceIndent = isBlank ? 0 : consumeWhitespaceCols(line, cursor);
    const contentStart = cursor.idx;
    const contentOffset = pos + contentStart;
    const insideBlockCode = isLineInsideBlockCode(
      pos,
      contentOffset,
      lineEnd,
      isBlank,
      protectedRanges,
    );

    if (
      !insideBlockCode &&
      !isBlank &&
      fenceIndent <= 3 &&
      line[contentStart] === "$"
    ) {
      let dollarCount = 0;
      while (
        contentStart + dollarCount < line.length &&
        line[contentStart + dollarCount] === "$"
      ) {
        dollarCount += 1;
      }
      if (dollarCount >= sizeOpen) {
        let restIdx = contentStart + dollarCount;
        while (
          restIdx < line.length &&
          (line[restIdx] === " " || line[restIdx] === "\t")
        ) {
          restIdx += 1;
        }
        if (
          restIdx === line.length &&
          !isOffsetInRanges(contentOffset, protectedRanges)
        ) {
          const intersectsCode = rangeIntersectsRanges(
            openStartOffset,
            lineEnd,
            protectedRanges,
          );
          const crossedBlockCode =
            intersectsCode &&
            rangeIntersectsBlockCode(
              openStartOffset,
              contentOffset,
              protectedRanges,
            );
          return {
            clean:
              hasNonSpaceContent && !intersectsCode && !sawNonCodeBlockBreak,
            closeDollarCount: dollarCount,
            closeFenceEnd: lineEnd,
            closeFenceStart: contentOffset,
            crossedBlockCode,
            hasNonSpaceContent,
            intersectsCode,
            sawNonCodeBlankLine,
            sawNonCodeBlockBreak,
          };
        }
      }
    }

    if (!isBlank) {
      hasNonSpaceContent = true;
    }

    if (!insideBlockCode) {
      if (isBlank) {
        sawNonCodeBlankLine = true;
        prevLineWasBlank = true;
        prevLineWasNonCodeNonBlank = false;
      } else {
        const rest = line.slice(contentStart);
        if (
          isNonCodeBlockBreakLine(
            rest,
            fenceIndent,
            prevLineWasBlank,
            prevLineWasNonCodeNonBlank,
          )
        ) {
          sawNonCodeBlockBreak = true;
        }
        prevLineWasBlank = false;
        prevLineWasNonCodeNonBlank = true;
      }
    } else {
      prevLineWasBlank = false;
      prevLineWasNonCodeNonBlank = false;
    }

    if (lineEnd >= source.length) {
      break;
    }
    if (source[lineEnd] === "\r" && source[lineEnd + 1] === "\n") {
      pos = lineEnd + 2;
    } else {
      pos = lineEnd + 1;
    }
  }

  return null;
}

/**
 * Decides whether a closing `$$` fence from a rejected pair `(open, close)`
 * genuinely belonged to `open` (and must be skipped so it cannot hijack later
 * headings or math blocks) vs. belonging to a clean downstream `$$...$$` block
 * after an unclosed `open`.
 */
function shouldRejectClosingFence(
  source: string,
  pair: FencePairScanResult,
  frames: readonly ContainerFrame[],
  protectedRanges: readonly SourceRange[],
): boolean {
  if (pair.sawNonCodeBlockBreak) {
    return false;
  }
  const fromClose = scanToNextClosingMathFence(
    source,
    pair.closeFenceStart,
    pair.closeFenceEnd,
    pair.closeDollarCount,
    frames,
    protectedRanges,
  );
  if (!fromClose || !fromClose.clean) {
    return true;
  }
  if (!pair.sawNonCodeBlankLine && !pair.crossedBlockCode) {
    return true;
  }
  const fromNextClose = scanToNextClosingMathFence(
    source,
    fromClose.closeFenceStart,
    fromClose.closeFenceEnd,
    fromClose.closeDollarCount,
    frames,
    protectedRanges,
  );
  return Boolean(fromNextClose?.clean);
}

/**
 * Pure lookahead over raw `source` verifying that a `multilineMathFlow` opener
 * at `openStartOffset` has a matching same-container non-lazy closing `$$`
 * fence, non-empty content, and ZERO overlap with any protected CommonMark
 * `code` / `inlineCode` range across `[openStartOffset, closeFenceEnd]`.
 *
 * When a paired closing `$$` fence is rejected due to protected code overlap
 * (or an empty `$$` pair), its offset is recorded in `rejectedFenceOffsets`
 * whenever it genuinely closed `open` so subsequent tokenization does not treat
 * that closing `$$` as a brand-new opener that swallows later blocks.
 *
 * Running this before consuming any `lineEnding` avoids advancing micromark's
 * document container stream during `self.interrupt === true`.
 */
function hasValidClosingMathFence(
  source: string,
  openStartOffset: number,
  afterOpenLineOffset: number,
  sizeOpen: number,
  initialSize: number,
  protectedRanges: readonly SourceRange[],
  rejectedFenceOffsets: Set<number>,
): boolean {
  if (!source) return true;

  const frames = parseOpeningContainerPrefix(
    source,
    openStartOffset,
    initialSize,
  );
  const pair = scanToNextClosingMathFence(
    source,
    openStartOffset,
    afterOpenLineOffset,
    sizeOpen,
    frames,
    protectedRanges,
  );
  if (!pair) {
    return false;
  }
  if (!pair.intersectsCode && pair.hasNonSpaceContent) {
    return true;
  }
  if (shouldRejectClosingFence(source, pair, frames, protectedRanges)) {
    rejectedFenceOffsets.add(pair.closeFenceStart);
  }
  return false;
}

const MATH_TEXT_DATA_TOKEN = "mathTextData" as Token["type"];
const MATH_TEXT_PADDING_TOKEN = "mathTextPadding" as Token["type"];

function isAsciiAlnum(code: Code): boolean {
  if (typeof code !== "number") return false;
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isForbiddenAfterSingleClose(code: Code): boolean {
  return code === 36 || code === 95 || isAsciiAlnum(code);
}

export function isOffsetInRanges(
  offset: number,
  ranges: readonly SourceRange[],
): boolean {
  for (const range of ranges) {
    if (offset < range.start) return false;
    if (offset < range.end) return true;
  }
  return false;
}

export function rangeIntersectsRanges(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): boolean {
  for (const range of ranges) {
    if (end <= range.start) return false;
    if (start < range.end) return true;
  }
  return false;
}

function consumeSpaces(
  effects: Effects,
  next: State,
  tokenType: Token["type"],
  maxCount?: number,
): State {
  let count = 0;

  return start;

  function start(code: Code): State | undefined {
    if (markdownSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.enter(tokenType);
      return more(code);
    }
    return next(code);
  }

  function more(code: Code): State | undefined {
    if (markdownSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.consume(code);
      count += 1;
      return more;
    }
    effects.exit(tokenType);
    return next(code);
  }
}

/**
 * Creates a partial CommonMark §6.1 inline code-span lookahead probe.
 * - `stopAtLineEnding: false` (text tokenizers): scans across line endings up
 *   to the end of the leaf block (`code === null`).
 * - `stopAtLineEnding: true` (single-line flow tokenizer): stays strictly
 *   within the current line so container stream boundaries are never crossed.
 */
function createCodeSpanProbe(stopAtLineEnding: boolean): Construct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let openTicks = 0;
      let closeTicks = 0;

      return start;

      function start(code: Code): State | undefined {
        if (code !== 96) {
          return nok(code);
        }
        effects.enter("data");
        return openSequence(code);
      }

      function openSequence(code: Code): State | undefined {
        if (code === 96) {
          effects.consume(code);
          openTicks += 1;
          return openSequence;
        }
        effects.exit("data");
        return between(code);
      }

      function between(code: Code): State | undefined {
        if (code === null) {
          return nok(code);
        }
        if (markdownLineEnding(code)) {
          if (stopAtLineEnding) {
            return nok(code);
          }
          effects.enter("lineEnding");
          effects.consume(code);
          effects.exit("lineEnding");
          return between;
        }
        if (code === 96) {
          closeTicks = 0;
          effects.enter("data");
          return closeSequence(code);
        }
        effects.enter("data");
        return scanData(code);
      }

      function scanData(code: Code): State | undefined {
        if (code === null || code === 96 || markdownLineEnding(code)) {
          effects.exit("data");
          return between(code);
        }
        effects.consume(code);
        return scanData;
      }

      function closeSequence(code: Code): State | undefined {
        if (code === 96) {
          effects.consume(code);
          closeTicks += 1;
          return closeSequence;
        }
        effects.exit("data");
        if (closeTicks === openTicks) {
          return ok(code);
        }
        return between(code);
      }
    },
  };
}

const textCodeSpanProbe = createCodeSpanProbe(false);
const sameLineCodeSpanProbe = createCodeSpanProbe(true);

const nonLazyContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    return start;

    function start(code: Code): State | undefined {
      if (code === null) {
        return nok(code);
      }
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return lineStart;
    }

    function lineStart(code: Code): State | undefined {
      return self.parser.lazy[self.now().line] ? nok(code) : ok(code);
    }
  },
};

/**
 * Matches standalone single-line display math (`$$...$$[ \t]*(eol|eof)`)
 * directly in micromark's flow (block) lexer:
 * - Uses `markdownSpace` so spaces AND micromark-preprocessed tabs (`-1`/`-2`)
 *   are recognized cleanly (e.g. `Intro\n$$x$$\t\n    echo "$HOME" && echo "$?"`).
 * - Can interrupt ordinary paragraphs so subsequent 4-space indented code stays
 *   a native `<pre><code>` block with Copy button, while strictly refusing to
 *   start inside or intersect any pre-extracted CommonMark `code`/`inlineCode`
 *   range (protecting ``> Type ``echo\n> $$ && echo $$\n> ok`` `` and
 *   ``$$ see `$?` $$``).
 */
export function singleLineMathFlow(
  protectedRangesRef: ProtectedCodeRangesRef,
): Construct {
  const tokenize: Tokenizer = function tokenizeSingleLineMathFlow(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    let openCount = 0;
    let hasContent = false;
    let sawDoubleDollarMidLine = false;

    const closingFenceOnly: Construct = {
      partial: true,
      tokenize: tokenizeClosingFenceOnly,
    };

    const trailingSpaceAndClose: Construct = {
      partial: true,
      tokenize: tokenizeTrailingSpaceAndClose,
    };

    return start;

    function start(code: Code): State | undefined {
      if (isOffsetInRanges(openStartOffset, protectedRangesRef.current)) {
        return nok(code);
      }
      effects.enter("mathFlow" as Token["type"]);
      effects.enter("mathFlowFence" as Token["type"]);
      effects.enter("mathFlowFenceSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        openCount += 1;
        return sequenceOpen;
      }
      if (openCount !== 2) {
        return nok(code);
      }
      effects.exit("mathFlowFenceSequence" as Token["type"]);
      effects.exit("mathFlowFence" as Token["type"]);
      return consumeSpaces(effects, contentLoop, "whitespace")(code);
    }

    function contentLoop(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          sameLineCodeSpanProbe,
          nok,
          consumeUnmatchedBackticks,
        )(code);
      }
      if (markdownSpace(code)) {
        if (hasContent) {
          return effects.attempt(
            trailingSpaceAndClose,
            after,
            afterFailedSpaceClose,
          )(code);
        }
        return consumeSpaces(effects, contentLoop, "whitespace")(code);
      }
      if (code === 36) {
        return effects.attempt(
          closingFenceOnly,
          after,
          afterFailedDollarClose,
        )(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return contentData(code);
    }

    function consumeUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeUnmatchedBackticksMore(code);
    }

    function consumeUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasContent = true;
        return consumeUnmatchedBackticksMore;
      }
      return contentData(code);
    }

    function contentData(code: Code): State | undefined {
      if (
        code === null ||
        code === 36 ||
        code === 96 ||
        markdownSpace(code) ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathFlowValue" as Token["type"]);
        return contentLoop(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasContent = true;
        return contentEscaped;
      }
      effects.consume(code);
      hasContent = true;
      return contentData;
    }

    function contentEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      effects.consume(code);
      hasContent = true;
      return contentData;
    }

    function afterFailedSpaceClose(code: Code): State | undefined {
      if (sawDoubleDollarMidLine) {
        return nok(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeInternalSpace(code);
    }

    function consumeInternalSpace(code: Code): State | undefined {
      if (markdownSpace(code)) {
        effects.consume(code);
        return consumeInternalSpace;
      }
      return contentData(code);
    }

    function afterFailedDollarClose(code: Code): State | undefined {
      if (sawDoubleDollarMidLine) {
        return nok(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeNonClosingDollars(code);
    }

    function consumeNonClosingDollars(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        hasContent = true;
        return consumeNonClosingDollars;
      }
      return contentData(code);
    }

    function after(code: Code): State | undefined {
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathFlow" as Token["type"]);
      return ok(code);
    }

    function tokenizeTrailingSpaceAndClose(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      sawDoubleDollarMidLine = false;
      return spaceStart;

      function spaceStart(code: Code): State | undefined {
        if (!markdownSpace(code)) {
          return subNok(code);
        }
        return consumeSpaces(subEffects, afterSpace, "whitespace")(code);
      }

      function afterSpace(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        return tokenizeClosingFenceOnly(subEffects, subOk, subNok)(code);
      }
    }

    function tokenizeClosingFenceOnly(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      let closeSize = 0;
      sawDoubleDollarMidLine = false;
      return fenceStart;

      function fenceStart(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        subEffects.enter("mathFlowFence" as Token["type"]);
        subEffects.enter("mathFlowFenceSequence" as Token["type"]);
        return fenceSeq(code);
      }

      function fenceSeq(code: Code): State | undefined {
        if (code === 36) {
          subEffects.consume(code);
          closeSize += 1;
          return fenceSeq;
        }
        if (closeSize !== 2) {
          return subNok(code);
        }
        if (!hasContent) {
          sawDoubleDollarMidLine = true;
          return subNok(code);
        }
        subEffects.exit("mathFlowFenceSequence" as Token["type"]);
        return consumeSpaces(subEffects, checkEnd, "whitespace")(code);
      }

      function checkEnd(code: Code): State | undefined {
        if (code === null || markdownLineEnding(code)) {
          subEffects.exit("mathFlowFence" as Token["type"]);
          return subOk(code);
        }
        // Unescaped `$$` closed before trailing non-whitespace (e.g. `$$a$$ and $$b$$`
        // or lazy continuation `$$ && echo $$``): abort flow math so inline parsing runs.
        sawDoubleDollarMidLine = true;
        return subNok(code);
      }
    }
  };

  return {
    concrete: true,
    name: "mathFlow",
    tokenize,
  };
}

/**
 * Fenced multiline display math (`$$\n...\n$$`):
 * - Strictly refuses to open inside any pre-extracted CommonMark `code` /
 *   `inlineCode` range (protecting ``> Type ``echo\n> $$\n> ok`` ``).
 * - Strictly requires a matching same-container non-lazy closing `$$` fence
 *   outside protected code ranges (even during `self.interrupt === true`) so
 *   unclosed `$$` never truncates code spans or swallows subsequent fenced code
 *   blocks.
 */
export function multilineMathFlow(
  protectedRangesRef: ProtectedCodeRangesRef,
): Construct {
  const tokenize: Tokenizer = function tokenizeMultilineMathFlow(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    const tail = self.events[self.events.length - 1];
    const initialSize =
      tail && tail[1].type === "linePrefix"
        ? tail[2].sliceSerialize(tail[1], true).length
        : 0;
    let sizeOpen = 0;
    let closedByFence = false;
    let hasNonSpaceContent = false;

    return start;

    function start(code: Code): State | undefined {
      if (
        isOffsetInRanges(openStartOffset, protectedRangesRef.current) ||
        protectedRangesRef.rejectedFenceOffsets.has(openStartOffset)
      ) {
        return nok(code);
      }
      effects.enter("mathFlow" as Token["type"]);
      effects.enter("mathFlowFence" as Token["type"]);
      effects.enter("mathFlowFenceSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        sizeOpen += 1;
        return sequenceOpen;
      }
      if (sizeOpen < 2) {
        return nok(code);
      }
      effects.exit("mathFlowFenceSequence" as Token["type"]);
      return consumeSpaces(effects, metaBefore, "whitespace")(code);
    }

    function metaBefore(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return metaAfter(code);
      }
      effects.enter("mathFlowFenceMeta" as Token["type"]);
      effects.enter("chunkString", { contentType: "string" });
      return meta(code);
    }

    function meta(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("chunkString");
        effects.exit("mathFlowFenceMeta" as Token["type"]);
        return metaAfter(code);
      }
      if (code === 36 || code === 96) {
        return nok(code);
      }
      effects.consume(code);
      return meta;
    }

    function metaAfter(code: Code): State | undefined {
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        ) ||
        !hasValidClosingMathFence(
          protectedRangesRef.source,
          openStartOffset,
          self.now().offset,
          sizeOpen,
          initialSize,
          protectedRangesRef.current,
          protectedRangesRef.rejectedFenceOffsets,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathFlowFence" as Token["type"]);
      if (self.interrupt) {
        return ok(code);
      }
      return effects.attempt(
        nonLazyContinuation,
        beforeNonLazyContinuation,
        after,
      )(code);
    }

    function beforeNonLazyContinuation(code: Code): State | undefined {
      return effects.attempt(
        { partial: true, tokenize: tokenizeClosingFence },
        after,
        contentStart,
      )(code);
    }

    function contentStart(code: Code): State | undefined {
      return initialSize > 0
        ? consumeSpaces(
            effects,
            beforeContentChunk,
            "linePrefix",
            initialSize,
          )(code)
        : beforeContentChunk(code);
    }

    function beforeContentChunk(code: Code): State | undefined {
      if (code === null) {
        return after(code);
      }
      if (markdownLineEnding(code)) {
        return effects.attempt(
          nonLazyContinuation,
          beforeNonLazyContinuation,
          after,
        )(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return contentChunk(code);
    }

    function contentChunk(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("mathFlowValue" as Token["type"]);
        return beforeContentChunk(code);
      }
      if (!markdownSpace(code)) {
        hasNonSpaceContent = true;
      }
      effects.consume(code);
      return contentChunk;
    }

    function after(code: Code): State | undefined {
      if (
        !closedByFence ||
        !hasNonSpaceContent ||
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathFlow" as Token["type"]);
      return ok(code);
    }

    function tokenizeClosingFence(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      let size = 0;
      const maxIndent = self.parser.constructs.disable.null?.includes(
        "codeIndented",
      )
        ? undefined
        : 3;

      return consumeSpaces(
        subEffects,
        beforeSequenceClose,
        "linePrefix",
        maxIndent,
      );

      function beforeSequenceClose(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        if (isOffsetInRanges(self.now().offset, protectedRangesRef.current)) {
          return subNok(code);
        }
        subEffects.enter("mathFlowFence" as Token["type"]);
        subEffects.enter("mathFlowFenceSequence" as Token["type"]);
        return sequenceClose(code);
      }

      function sequenceClose(code: Code): State | undefined {
        if (code === 36) {
          size += 1;
          subEffects.consume(code);
          return sequenceClose;
        }
        if (size < sizeOpen) {
          return subNok(code);
        }
        subEffects.exit("mathFlowFenceSequence" as Token["type"]);
        return consumeSpaces(
          subEffects,
          afterSequenceClose,
          "whitespace",
        )(code);
      }

      function afterSequenceClose(code: Code): State | undefined {
        if (code === null || markdownLineEnding(code)) {
          subEffects.exit("mathFlowFence" as Token["type"]);
          closedByFence = true;
          return subOk(code);
        }
        return subNok(code);
      }
    }
  };

  return {
    concrete: true,
    name: "mathFlow",
    tokenize,
  };
}

/**
 * Matches upstream `micromark-extension-math`'s padding-space trim and
 * adjacent data-token merging so `mdast-util-math` receives identical token
 * sequences.
 */
function resolveMathText(events: Event[]): Event[] {
  let tailExitIndex = events.length - 4;
  let headEnterIndex = 3;

  if (
    headEnterIndex < tailExitIndex &&
    (events[headEnterIndex]?.[1].type === "lineEnding" ||
      events[headEnterIndex]?.[1].type === "space") &&
    (events[tailExitIndex]?.[1].type === "lineEnding" ||
      events[tailExitIndex]?.[1].type === "space")
  ) {
    let probe = headEnterIndex;
    while (++probe < tailExitIndex) {
      if (events[probe]?.[1].type === MATH_TEXT_DATA_TOKEN) {
        events[tailExitIndex]![1].type = MATH_TEXT_PADDING_TOKEN;
        events[headEnterIndex]![1].type = MATH_TEXT_PADDING_TOKEN;
        headEnterIndex += 2;
        tailExitIndex -= 2;
        break;
      }
    }
  }

  let index = headEnterIndex - 1;
  tailExitIndex += 1;
  let enter: number | undefined;

  while (++index <= tailExitIndex) {
    const tokenType = events[index]?.[1].type;
    if (enter === undefined) {
      if (index !== tailExitIndex && tokenType !== "lineEnding") {
        enter = index;
      }
    } else if (index === tailExitIndex || tokenType === "lineEnding") {
      events[enter]![1].type = MATH_TEXT_DATA_TOKEN;
      if (index !== enter + 2) {
        events[enter]![1].end = events[index - 1]![1].end;
        events.splice(enter + 2, index - enter - 2);
        tailExitIndex -= index - enter - 2;
        index = enter + 2;
      }
      enter = undefined;
    }
  }

  return events;
}

function previousDollar(this: TokenizeContext, code: Code): boolean {
  // Never re-start on the second `$` of a failed `$$` streak unless the
  // preceding `$` was backslash-escaped (`\$`).
  return (
    code !== 36 ||
    this.events[this.events.length - 1]?.[1].type === "characterEscape"
  );
}

/**
 * Currency-safe micromark text construct for `$...$` and `$$...$$`:
 * - Captures `self.previous` before consuming the opening `$` so alphanumeric
 *   prefixes (`foo$bar$`) are rejected reliably.
 * - Uses `markdownSpace` so spaces and tabs (`-1`/`-2`) are treated consistently.
 * - Rejects spans intersecting pre-extracted CommonMark `code`/`inlineCode`
 *   ranges and probes backticks with CommonMark §6.1 `textCodeSpanProbe`.
 */
export function currencySafeMathText(
  protectedRangesRef: ProtectedCodeRangesRef,
): Construct {
  const tokenize: Tokenizer = function tokenizeCurrencySafeMath(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    const charBeforeOpen: Code = self.previous;
    let sizeOpen = 0;
    let hasNonSpace = false;
    let prevCode: Code = null;
    let closeSize = 0;
    let closeToken: Token | undefined;

    return start;

    function start(code: Code): State | undefined {
      if (
        isOffsetInRanges(openStartOffset, protectedRangesRef.current) ||
        protectedRangesRef.rejectedFenceOffsets.has(openStartOffset)
      ) {
        return nok(code);
      }
      effects.enter("mathText" as Token["type"]);
      effects.enter("mathTextSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        sizeOpen += 1;
        return sequenceOpen;
      }

      if (sizeOpen > 2) {
        return nok(code);
      }

      if (sizeOpen === 1) {
        if (isAsciiAlnum(charBeforeOpen)) {
          return nok(code);
        }
        if (
          code === null ||
          code === 36 ||
          markdownSpace(code) ||
          markdownLineEnding(code)
        ) {
          return nok(code);
        }
        effects.exit("mathTextSequence" as Token["type"]);
        return singleBetween(code);
      }

      effects.exit("mathTextSequence" as Token["type"]);
      return doubleBetween(code);
    }

    function singleBetween(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          textCodeSpanProbe,
          nok,
          singleUnmatchedBackticks,
        )(code);
      }
      if (code === 36) {
        if (markdownSpace(prevCode) || !hasNonSpace) {
          return nok(code);
        }
        effects.enter("mathTextSequence" as Token["type"]);
        effects.consume(code);
        return afterSingleClose;
      }
      if (code === 32) {
        effects.enter("space");
        effects.consume(code);
        effects.exit("space");
        prevCode = code;
        return singleBetween;
      }
      effects.enter("mathTextData" as Token["type"]);
      return singleData(code);
    }

    function singleUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathTextData" as Token["type"]);
      return singleUnmatchedBackticksMore(code);
    }

    function singleUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasNonSpace = true;
        prevCode = code;
        return singleUnmatchedBackticksMore;
      }
      return singleData(code);
    }

    function singleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
        code === 96 ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathTextData" as Token["type"]);
        return singleBetween(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasNonSpace = true;
        prevCode = code;
        return singleEscaped;
      }
      effects.consume(code);
      if (!markdownSpace(code)) {
        hasNonSpace = true;
      }
      prevCode = code;
      return singleData;
    }

    function singleEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      effects.consume(code);
      hasNonSpace = true;
      prevCode = code;
      return singleData;
    }

    function afterSingleClose(code: Code): State | undefined {
      if (isForbiddenAfterSingleClose(code)) {
        return nok(code);
      }
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathTextSequence" as Token["type"]);
      effects.exit("mathText" as Token["type"]);
      return ok(code);
    }

    function doubleBetween(code: Code): State | undefined {
      if (code === null) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          textCodeSpanProbe,
          nok,
          doubleUnmatchedBackticks,
        )(code);
      }
      if (code === 36) {
        closeToken = effects.enter("mathTextSequence" as Token["type"]);
        closeSize = 0;
        return doubleSequenceClose(code);
      }
      if (code === 32) {
        effects.enter("space");
        effects.consume(code);
        effects.exit("space");
        return doubleBetween;
      }
      if (markdownLineEnding(code)) {
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return doubleBetween;
      }
      effects.enter("mathTextData" as Token["type"]);
      return doubleData(code);
    }

    function doubleUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathTextData" as Token["type"]);
      return doubleUnmatchedBackticksMore(code);
    }

    function doubleUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasNonSpace = true;
        return doubleUnmatchedBackticksMore;
      }
      return doubleData(code);
    }

    function doubleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
        code === 96 ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathTextData" as Token["type"]);
        return doubleBetween(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasNonSpace = true;
        return doubleEscaped;
      }
      effects.consume(code);
      if (!markdownSpace(code)) {
        hasNonSpace = true;
      }
      return doubleData;
    }

    function doubleEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("mathTextData" as Token["type"]);
        return doubleBetween(code);
      }
      effects.consume(code);
      hasNonSpace = true;
      return doubleData;
    }

    function doubleSequenceClose(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        closeSize += 1;
        return doubleSequenceClose;
      }
      if (closeSize === 2) {
        if (!hasNonSpace) {
          return nok(code);
        }
        if (
          rangeIntersectsRanges(
            openStartOffset,
            self.now().offset,
            protectedRangesRef.current,
          )
        ) {
          return nok(code);
        }
        effects.exit("mathTextSequence" as Token["type"]);
        effects.exit("mathText" as Token["type"]);
        return ok(code);
      }
      // Different dollar streak length inside `$$...$$`: keep scanning as data.
      if (closeToken) {
        closeToken.type = "mathTextData" as Token["type"];
      }
      hasNonSpace = true;
      return doubleData(code);
    }
  };

  return {
    name: "mathText",
    previous: previousDollar,
    resolve: resolveMathText,
    tokenize,
  };
}

/**
 * Single source of truth for micromark math syntax shared by the static
 * CommonMark sentinel (`math-detection.ts`) and the lazy KaTeX renderer
 * (`remark-safe-math.ts`).
 */
export function safeMathMicromarkExtension(
  protectedRangesRef: ProtectedCodeRangesRef,
): Extension {
  return {
    flow: {
      36: [
        singleLineMathFlow(protectedRangesRef),
        multilineMathFlow(protectedRangesRef),
      ],
    },
    text: {
      36: currencySafeMathText(protectedRangesRef),
    },
  };
}
