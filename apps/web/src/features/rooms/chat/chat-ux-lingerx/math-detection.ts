import remarkParse from "remark-parse";
import { type Plugin, unified } from "unified";

import {
  getBaseRemarkParsePlugins,
  type MarkdownAuthorKind,
} from "./math-markdown-parse-plugins";
import {
  type ProtectedCodeRangesRef,
  safeMathMicromarkExtension,
  type SourceRange,
} from "./math-micromark-constructs";

interface CompileContextLike {
  buffer(): void;
  config: {
    enter: { data: (this: CompileContextLike, token: unknown) => void };
    exit: { data: (this: CompileContextLike, token: unknown) => void };
  };
  data: Record<string, unknown>;
  enter(node: MdastNode, token: unknown): void;
  exit(token: unknown): void;
  resume(): string;
  stack: MdastNode[];
}

interface MdastPositionOffset {
  readonly column?: number;
  readonly offset?: number;
}

interface MdastNode {
  children?: MdastNode[];
  position?: {
    readonly end?: MdastPositionOffset;
    readonly start?: MdastPositionOffset;
  };
  type: string;
  value?: string;
}

interface ParserData {
  fromMarkdownExtensions?: unknown[];
  micromarkExtensions?: unknown[];
}

const EMPTY_RANGES: readonly SourceRange[] = [];
const EMPTY_LIST_ITEM_WIDTHS: ReadonlyMap<number, number> = new Map();

function sentinelMathFromMarkdown() {
  return {
    enter: {
      mathFlow(this: CompileContextLike, token: unknown) {
        this.enter({ type: "math", value: "" }, token);
      },
      mathFlowFenceMeta(this: CompileContextLike) {
        this.buffer();
      },
      mathText(this: CompileContextLike, token: unknown) {
        this.enter({ type: "inlineMath", value: "" }, token);
        this.buffer();
      },
    },
    exit: {
      mathFlow(this: CompileContextLike, token: unknown) {
        const data = this.resume().replace(/^(\r?\n|\r)|(\r?\n|\r)$/gu, "");
        const node = this.stack[this.stack.length - 1];
        this.exit(token);
        if (node) node.value = data;
        this.data.mathFlowInside = undefined;
      },
      mathFlowFence(this: CompileContextLike) {
        if (this.data.mathFlowInside) return;
        this.buffer();
        this.data.mathFlowInside = true;
      },
      mathFlowFenceMeta(this: CompileContextLike) {
        this.resume();
      },
      mathFlowValue(this: CompileContextLike, token: unknown) {
        this.config.enter.data.call(this, token);
        this.config.exit.data.call(this, token);
      },
      mathText(this: CompileContextLike, token: unknown) {
        const data = this.resume();
        const node = this.stack[this.stack.length - 1];
        this.exit(token);
        if (node) node.value = data;
      },
      mathTextData(this: CompileContextLike, token: unknown) {
        this.config.enter.data.call(this, token);
        this.config.exit.data.call(this, token);
      },
    },
  };
}

function createRemarkSentinelMath(
  protectedRangesRef: ProtectedCodeRangesRef,
): Plugin {
  return function remarkSentinelMath() {
    const data = this.data() as unknown as ParserData;
    const micromarkExtensions =
      data.micromarkExtensions ?? (data.micromarkExtensions = []);
    const fromMarkdownExtensions =
      data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = []);
    micromarkExtensions.push(safeMathMicromarkExtension(protectedRangesRef));
    fromMarkdownExtensions.push(sentinelMathFromMarkdown());
  };
}

function createBaseParser(authorKind: MarkdownAuthorKind) {
  return unified().use(remarkParse).use(getBaseRemarkParsePlugins(authorKind));
}

const activeProtectedRangesRef: ProtectedCodeRangesRef = {
  authorKind: "agent",
  confirmListItemWidths: (source, authorKind) =>
    extractListItemWidthsInBlockContext(source, authorKind),
  current: EMPTY_RANGES,
  listItemWidths: EMPTY_LIST_ITEM_WIDTHS,
  rejectedFenceOffsets: new Set<number>(),
  source: "",
};

const plainParsers = {
  agent: createBaseParser("agent").freeze(),
  human: createBaseParser("human").freeze(),
} as const;

const sentinelParsers = {
  agent: createBaseParser("agent")
    .use(createRemarkSentinelMath(activeProtectedRangesRef))
    .freeze(),
  human: createBaseParser("human")
    .use(createRemarkSentinelMath(activeProtectedRangesRef))
    .freeze(),
} as const;

function computeListItemMarkerAndPadding(
  source: string,
  markerOffset: number,
  markerColumn: number | undefined,
): number | null {
  const markerMatch = /^([-*+]|\d{1,9}[.)])/.exec(
    source.slice(markerOffset, markerOffset + 12),
  );
  if (!markerMatch) return null;
  const markerWidth = markerMatch[0].length;
  let col = (markerColumn ?? 1) - 1 + markerWidth;
  const markerEndCol = col;
  let index = markerOffset + markerWidth;
  while (
    index < source.length &&
    (source[index] === " " || source[index] === "\t")
  ) {
    col += source[index] === "\t" ? 4 - (col % 4) : 1;
    index += 1;
  }
  const whitespaceColumns = col - markerEndCol;
  const restIsEmpty =
    index >= source.length || source[index] === "\n" || source[index] === "\r";
  const padding = restIsEmpty || whitespaceColumns > 4 ? 1 : whitespaceColumns;
  return markerWidth + padding;
}

export interface MathScanContextRanges {
  readonly listItemWidths: ReadonlyMap<number, number>;
  readonly protectedRanges: readonly SourceRange[];
}

/**
 * Single plain-AST walk (exact `authorKind` pipeline as `MessageMarkdown`,
 * without math) extracting both the protected `code`/`inlineCode` ranges and
 * the AST-confirmed `listItem` marker widths (marker start offset ->
 * marker width + CommonMark padding), so container tracking never guesses
 * list markers from text alone.
 */
export function extractListItemWidthsInBlockContext(
  source: string,
  authorKind: MarkdownAuthorKind = "agent",
): ReadonlyMap<number, number> {
  const tree = plainParsers[authorKind].parse(source) as unknown as MdastNode;
  const widths = new Map<number, number>();
  const visit = (node: MdastNode): void => {
    if (node.type === "listItem") {
      const start = node.position?.start?.offset;
      if (typeof start === "number") {
        const width = computeListItemMarkerAndPadding(
          source,
          start,
          node.position?.start?.column,
        );
        if (width !== null) widths.set(start, width);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  visit(tree);
  return widths;
}

export function extractMathScanContext(
  markdown: string,
  authorKind: MarkdownAuthorKind = "agent",
): MathScanContextRanges {
  if (!markdown.includes("$")) {
    return {
      listItemWidths: EMPTY_LIST_ITEM_WIDTHS,
      protectedRanges: EMPTY_RANGES,
    };
  }
  const tree = plainParsers[authorKind].parse(markdown) as unknown as MdastNode;
  const ranges: SourceRange[] = [];
  const listItemWidths = new Map<number, number>();

  const visit = (node: MdastNode): void => {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) {
        ranges.push({ end, kind: node.type, start });
      }
      return;
    }
    if (node.type === "listItem") {
      const start = node.position?.start?.offset;
      if (typeof start === "number") {
        const width = computeListItemMarkerAndPadding(
          markdown,
          start,
          node.position?.start?.column,
        );
        if (width !== null) listItemWidths.set(start, width);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(tree);
  return { listItemWidths, protectedRanges: ranges };
}

/**
 * Pre-extracts exact sorted CommonMark `code` and `inlineCode` source offset
 * ranges using the exact same `authorKind` parse pipeline as `MessageMarkdown`
 * (without math), so neither single-line nor multiline flow math can interrupt
 * or close inside a code span or code block.
 */
export function extractProtectedCodeRanges(
  markdown: string,
  authorKind: MarkdownAuthorKind = "agent",
): readonly SourceRange[] {
  return extractMathScanContext(markdown, authorKind).protectedRanges;
}

function treeContainsMathNode(node: MdastNode): boolean {
  if (node.type === "math" || node.type === "inlineMath") {
    return typeof node.value === "string" && node.value.trim().length > 0;
  }
  if (
    node.type === "code" ||
    node.type === "inlineCode" ||
    node.type === "html"
  ) {
    return false;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (treeContainsMathNode(child)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Decides whether `markdown` contains genuine math syntax that requires loading
 * the offline KaTeX renderer chunk. Messages without `$` exit in O(1); messages
 * with `$` run the exact `authorKind` CommonMark/GFM parser and shared micromark
 * math constructs used by `MathMarkdownRenderer`.
 */
export function containsMathSyntax(
  markdown: string,
  authorKind: MarkdownAuthorKind = "agent",
): boolean {
  if (!markdown.includes("$")) {
    return false;
  }
  const scanContext = extractMathScanContext(markdown, authorKind);
  activeProtectedRangesRef.authorKind = authorKind;
  activeProtectedRangesRef.current = scanContext.protectedRanges;
  activeProtectedRangesRef.listItemWidths = scanContext.listItemWidths;
  activeProtectedRangesRef.rejectedFenceOffsets.clear();
  activeProtectedRangesRef.source = markdown;
  try {
    const tree = sentinelParsers[authorKind].parse(
      markdown,
    ) as unknown as MdastNode;
    return treeContainsMathNode(tree);
  } finally {
    activeProtectedRangesRef.current = EMPTY_RANGES;
    activeProtectedRangesRef.listItemWidths = EMPTY_LIST_ITEM_WIDTHS;
    activeProtectedRangesRef.rejectedFenceOffsets.clear();
    activeProtectedRangesRef.source = "";
  }
}
