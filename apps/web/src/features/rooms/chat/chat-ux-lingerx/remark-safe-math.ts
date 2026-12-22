import { markdownLineEnding } from "micromark-util-character";
import type {
  Code,
  Construct,
  Event,
  Extension,
  State,
  Token,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";
import remarkMath from "remark-math";
import type { Plugin } from "unified";

interface ParserData {
  micromarkExtensions?: Extension[];
}

interface HastElementNode {
  children?: HastElementNode[];
  properties?: {
    className?: unknown;
    [key: string]: unknown;
  };
  tagName?: string;
  type: string;
}

const FENCED_MATH_CODE_CLASS_PLACEHOLDER = "__lingerx_fenced_math_code__";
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

function isHorizontalWhitespace(code: Code): boolean {
  return code === 32 || code === 9;
}

function isForbiddenAfterSingleClose(code: Code): boolean {
  return code === 36 || code === 95 || isAsciiAlnum(code);
}

/**
 * Partial lookahead construct matching a valid CommonMark §6.1 inline code span
 * starting at the current backtick (`code === 96`). Used with `effects.check`
 * inside `currencySafeMathText` so an opening `$` or `$$` can never swallow or
 * pair with a `$` inside an inline code span (e.g. ``Price $5 and $10, check `$?` ``).
 */
const codeSpanProbe: Construct = {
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
      if (code === 96) {
        closeTicks = 0;
        effects.enter("data");
        return closeSequence(code);
      }
      if (markdownLineEnding(code)) {
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return between;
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

/**
 * Matches standalone single-line display math (`$$...$$[ \t]*(eol|eof)`)
 * directly in micromark's flow (block) lexer so the block terminates cleanly
 * at EOL. Subsequent 4-space indented lines (e.g. `$$x$$\n    echo "$HOME" && echo "$?"`)
 * therefore remain native CommonMark `<pre><code>` blocks with copy buttons and
 * verbatim `$` characters instead of turning into paragraph continuations.
 */
function singleLineMathFlow(): Construct {
  const tokenize: Tokenizer = function tokenizeSingleLineMathFlow(
    effects,
    ok,
    nok,
  ) {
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
      if (isHorizontalWhitespace(code)) {
        effects.enter("whitespace");
        return leadingSpace(code);
      }
      return contentLoop(code);
    }

    function leadingSpace(code: Code): State | undefined {
      if (isHorizontalWhitespace(code)) {
        effects.consume(code);
        return leadingSpace;
      }
      effects.exit("whitespace");
      return contentLoop(code);
    }

    function contentLoop(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      if (isHorizontalWhitespace(code)) {
        if (hasContent) {
          return effects.attempt(
            trailingSpaceAndClose,
            after,
            afterFailedSpaceClose,
          )(code);
        }
        effects.enter("whitespace");
        return leadingSpace(code);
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

    function contentData(code: Code): State | undefined {
      if (
        code === null ||
        code === 36 ||
        isHorizontalWhitespace(code) ||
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
      if (isHorizontalWhitespace(code)) {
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
      effects.exit("mathFlow" as Token["type"]);
      return ok(code);
    }

    function tokenizeTrailingSpaceAndClose(
      subEffects: Parameters<Tokenizer>[0],
      subOk: Parameters<Tokenizer>[1],
      subNok: Parameters<Tokenizer>[2],
    ): State {
      sawDoubleDollarMidLine = false;
      return spaceStart;

      function spaceStart(code: Code): State | undefined {
        if (!isHorizontalWhitespace(code)) {
          return subNok(code);
        }
        subEffects.enter("whitespace");
        return spaceMore(code);
      }

      function spaceMore(code: Code): State | undefined {
        if (isHorizontalWhitespace(code)) {
          subEffects.consume(code);
          return spaceMore;
        }
        subEffects.exit("whitespace");
        if (code !== 36) {
          return subNok(code);
        }
        return tokenizeClosingFenceOnly(subEffects, subOk, subNok)(code);
      }
    }

    function tokenizeClosingFenceOnly(
      subEffects: Parameters<Tokenizer>[0],
      subOk: Parameters<Tokenizer>[1],
      subNok: Parameters<Tokenizer>[2],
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
        if (isHorizontalWhitespace(code)) {
          subEffects.enter("whitespace");
          return trailingWhitespace(code);
        }
        return checkEnd(code);
      }

      function trailingWhitespace(code: Code): State | undefined {
        if (isHorizontalWhitespace(code)) {
          subEffects.consume(code);
          return trailingWhitespace;
        }
        subEffects.exit("whitespace");
        return checkEnd(code);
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
 * - Runs inside micromark's native single-pass CommonMark lexer, AFTER code
 *   blocks and inline code spans, with ZERO raw-string rewriting or `\$`
 *   injection.
 * - Captures `self.previous` before consuming the opening `$` so alphanumeric
 *   prefixes (`foo$bar$`) are rejected reliably.
 * - Probes backticks with CommonMark §6.1 `codeSpanProbe` so an opening `$` or
 *   `$$` never crosses into or swallows an inline code span (e.g. ``Price $5 and $10, check `$?` ``).
 */
function currencySafeMathText(): Construct {
  const tokenize: Tokenizer = function tokenizeCurrencySafeMath(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const charBeforeOpen: Code = self.previous;
    let sizeOpen = 0;
    let hasNonSpace = false;
    let prevCode: Code = null;
    let closeSize = 0;
    let closeToken: Token | undefined;

    return start;

    function start(code: Code): State | undefined {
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
          isHorizontalWhitespace(code) ||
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
          codeSpanProbe,
          nok,
          singleUnmatchedBackticks,
        )(code);
      }
      if (code === 36) {
        if (isHorizontalWhitespace(prevCode) || !hasNonSpace) {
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
      if (code !== 9) {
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
          codeSpanProbe,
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
      if (code !== 9) {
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
 * Registers `remark-math`'s flow math + mdast handlers, prepends
 * `singleLineMathFlow` to `flow[36]` so standalone single-line `$$...$$` ends
 * its block at EOL, and swaps inline `text[36]` for `currencySafeMathText`.
 */
export const remarkSafeMath: Plugin = function remarkSafeMath() {
  const data = this.data() as unknown as ParserData;
  const beforeCount = data.micromarkExtensions?.length ?? 0;

  (
    remarkMath as unknown as (
      this: unknown,
      options: { singleDollarTextMath: boolean },
    ) => void
  ).call(this, { singleDollarTextMath: true });

  const extensions = data.micromarkExtensions;
  if (!extensions) return;

  for (let i = beforeCount; i < extensions.length; i += 1) {
    const ext = extensions[i];
    if (ext?.flow && 36 in ext.flow) {
      const existingFlow = ext.flow[36];
      const existingList = Array.isArray(existingFlow)
        ? existingFlow
        : existingFlow
          ? [existingFlow]
          : [];
      ext.flow = {
        ...ext.flow,
        36: [singleLineMathFlow(), ...existingList],
      };
    }
    if (ext?.text && 36 in ext.text) {
      ext.text = {
        ...ext.text,
        36: currencySafeMathText(),
      };
    }
  }
};

function mapCodeClassName(
  tree: HastElementNode,
  transform: (classes: unknown[]) => unknown[] | null,
): void {
  const visit = (node: HastElementNode): void => {
    if (
      node.type === "element" &&
      node.tagName === "code" &&
      Array.isArray(node.properties?.className)
    ) {
      const replaced = transform(node.properties.className);
      if (replaced) {
        node.properties.className = replaced;
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  visit(tree);
}

/**
 * Shields ordinary fenced ```` ```math ```` code blocks (`language-math`
 * without `math-display` or `math-inline`) from `rehype-katex` so KaTeX only
 * converts genuine mdast `math` / `inlineMath` nodes.
 */
export const rehypeProtectFencedMathCode: Plugin =
  function rehypeProtectFencedMathCode() {
    return (tree) => {
      mapCodeClassName(tree, (classes) => {
        if (
          !classes.includes("language-math") ||
          classes.includes("math-display") ||
          classes.includes("math-inline")
        ) {
          return null;
        }
        return classes.map((item) =>
          item === "language-math" ? FENCED_MATH_CODE_CLASS_PLACEHOLDER : item,
        );
      });
    };
  };

/**
 * Restores `language-math` on shielded fenced ```` ```math ```` code blocks
 * after `rehype-katex` finishes so the code-block component renders its normal
 * header, copy button, and download action.
 */
export const rehypeRestoreFencedMathCode: Plugin =
  function rehypeRestoreFencedMathCode() {
    return (tree) => {
      mapCodeClassName(tree, (classes) => {
        if (!classes.includes(FENCED_MATH_CODE_CLASS_PLACEHOLDER)) {
          return null;
        }
        return classes.map((item) =>
          item === FENCED_MATH_CODE_CLASS_PLACEHOLDER ? "language-math" : item,
        );
      });
    };
  };
