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

interface MdastPositionOffset {
  readonly offset?: number;
}

interface MdastNode {
  children?: MdastNode[];
  data?: Record<string, unknown>;
  meta?: string | null;
  position?: {
    readonly end?: MdastPositionOffset;
    readonly start?: MdastPositionOffset;
  };
  type: string;
  value?: string;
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
 * Matches upstream `micromark-extension-math`'s padding-space trim and
 * adjacent data-token merging so `mdast-util-math` receives identical token
 * sequences.
 */
const MATH_TEXT_DATA_TOKEN = "mathTextData" as Token["type"];
const MATH_TEXT_PADDING_TOKEN = "mathTextPadding" as Token["type"];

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
 * - Rejects currency/shell patterns (`$5 and $10`, `$5-$10`, `USD $20`,
 *   `$HOME/$USER`, `$$$`, empty `$ $`) via `nok` so they remain untouched
 *   literal text while genuine math (`$E = mc^2$`, `$\$5$`, `$$a+b$$`) parses
 *   into standard `inlineMath` nodes.
 */
function currencySafeMathText(): Construct {
  const tokenize: Tokenizer = function tokenizeCurrencySafeMath(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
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
        if (isAsciiAlnum(self.previous)) {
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

    function singleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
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

    function doubleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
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
 * Registers `remark-math`'s flow math + mdast handlers and swaps its inline
 * `$` construct for `currencySafeMathText` so currency/shell dollars never
 * require raw-string `\$` preprocessing.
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
    if (ext?.text && 36 in ext.text) {
      ext.text = {
        ...ext.text,
        36: currencySafeMathText(),
      };
    }
  }
};

function isWhitespaceTextNode(node: MdastNode): boolean {
  return (
    node.type === "text" &&
    typeof node.value === "string" &&
    /^[ \t]*$/u.test(node.value)
  );
}

function isDoubleDollarInlineMath(node: MdastNode, source: string): boolean {
  if (node.type !== "inlineMath") return false;
  const start = node.position?.start?.offset;
  if (typeof start !== "number") return false;
  return source.startsWith("$$", start);
}

function makeDisplayMathNode(node: MdastNode): MdastNode {
  const trimmedValue = (node.value ?? "").trim();
  return {
    data: {
      hChildren: [
        {
          children: [{ type: "text", value: trimmedValue }],
          properties: { className: ["language-math", "math-display"] },
          tagName: "code",
          type: "element",
        },
      ],
      hName: "pre",
    },
    meta: null,
    position: node.position,
    type: "math",
    value: trimmedValue,
  };
}

/**
 * Splits `text` children containing raw newlines into `[text, break, text]`
 * segments so standalone single-line `$$...$$` detection works uniformly both
 * with and without `remark-breaks`.
 */
function splitParagraphIntoLogicalLines(
  children: readonly MdastNode[],
): MdastNode[][] {
  const lines: MdastNode[][] = [[]];

  for (const child of children) {
    if (child.type === "break") {
      lines.push([]);
      continue;
    }
    if (
      child.type === "text" &&
      typeof child.value === "string" &&
      child.value.includes("\n")
    ) {
      const parts = child.value.split(/\r?\n/u);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (part.length > 0) {
          lines[lines.length - 1]!.push({ type: "text", value: part });
        }
        if (i < parts.length - 1) {
          lines.push([]);
        }
      }
      continue;
    }
    lines[lines.length - 1]!.push(child);
  }

  return lines;
}

function extractStandaloneDoubleDollar(
  line: readonly MdastNode[],
  source: string,
): MdastNode | null {
  let candidate: MdastNode | null = null;
  for (const node of line) {
    if (isWhitespaceTextNode(node)) continue;
    if (candidate !== null || !isDoubleDollarInlineMath(node, source)) {
      return null;
    }
    candidate = node;
  }
  return candidate;
}

/**
 * Promotes standalone single-line `$$...$$` phrasing nodes inside paragraphs
 * directly into block `math` (`math-display`) nodes in the mdast tree — without
 * mutating the raw Markdown string — so wide single-line equations always render
 * inside horizontally scrollable `.katex-display` containers without altering
 * CommonMark block boundaries on following lines.
 */
export const remarkPromoteStandaloneDisplayMath: Plugin =
  function remarkPromoteStandaloneDisplayMath() {
    return (tree, file) => {
      const source = String(file.value ?? "");
      if (!source.includes("$$")) return;

      const visitBlockContainer = (container: MdastNode): void => {
        if (!Array.isArray(container.children)) return;

        const nextChildren: MdastNode[] = [];
        let changed = false;

        for (const child of container.children) {
          if (child.type === "paragraph" && Array.isArray(child.children)) {
            const hasDoubleDollar = child.children.some((node) =>
              isDoubleDollarInlineMath(node, source),
            );
            if (hasDoubleDollar) {
              const lines = splitParagraphIntoLogicalLines(child.children);
              const standaloneNodes = lines.map((line) =>
                extractStandaloneDoubleDollar(line, source),
              );
              if (standaloneNodes.some((node) => node !== null)) {
                changed = true;
                let bufferedLines: MdastNode[][] = [];

                const flushParagraph = () => {
                  const nonEmpty = bufferedLines.filter((line) =>
                    line.some((node) => !isWhitespaceTextNode(node)),
                  );
                  if (nonEmpty.length === 0) {
                    bufferedLines = [];
                    return;
                  }
                  const paragraphChildren: MdastNode[] = [];
                  for (let i = 0; i < nonEmpty.length; i += 1) {
                    if (i > 0) {
                      paragraphChildren.push({ type: "break" });
                    }
                    paragraphChildren.push(...nonEmpty[i]!);
                  }
                  nextChildren.push({
                    children: paragraphChildren,
                    type: "paragraph",
                  });
                  bufferedLines = [];
                };

                for (let i = 0; i < lines.length; i += 1) {
                  const promoted = standaloneNodes[i];
                  if (promoted) {
                    flushParagraph();
                    nextChildren.push(makeDisplayMathNode(promoted));
                  } else {
                    bufferedLines.push(lines[i]!);
                  }
                }
                flushParagraph();
                continue;
              }
            }
          }

          visitBlockContainer(child);
          nextChildren.push(child);
        }

        if (changed) {
          container.children = nextChildren;
        }
      };

      visitBlockContainer(tree as unknown as MdastNode);
    };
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
