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
  readonly start: number;
}

export interface ProtectedCodeRangesRef {
  current: readonly SourceRange[];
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
        )
      ) {
        return nok(code);
      }
      effects.exit("mathFlowFence" as Token["type"]);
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
      if (!closedByFence || !hasNonSpaceContent) {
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
      if (isOffsetInRanges(openStartOffset, protectedRangesRef.current)) {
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
