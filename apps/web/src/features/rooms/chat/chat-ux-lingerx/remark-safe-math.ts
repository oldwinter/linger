import type { Extension } from "micromark-util-types";
import remarkMath from "remark-math";
import type { Plugin } from "unified";

import { confirmListItemWidthInBlockContext } from "./math-detection";
import type { MarkdownAuthorKind } from "./math-markdown-parse-plugins";
import {
  safeMathMicromarkExtension,
  type SourceRange,
} from "./math-micromark-constructs";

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

export interface RemarkSafeMathOptions {
  readonly authorKind?: MarkdownAuthorKind;
  readonly listItemWidths?: ReadonlyMap<number, number>;
  readonly protectedCodeRanges?: readonly SourceRange[];
  readonly source?: string;
}

const FENCED_MATH_CODE_CLASS_PLACEHOLDER = "__lingerx_fenced_math_code__";
const EMPTY_RANGES: readonly SourceRange[] = [];
const EMPTY_LIST_ITEM_WIDTHS: ReadonlyMap<number, number> = new Map();

/**
 * Registers `remark-math`'s mdast handlers and swaps its micromark `flow[36]`
 * and `text[36]` constructs for `safeMathMicromarkExtension()` using the exact
 * pre-extracted CommonMark `code`/`inlineCode` ranges for this message.
 */
export const remarkSafeMath: Plugin<[RemarkSafeMathOptions?]> =
  function remarkSafeMath(options) {
    const data = this.data() as unknown as ParserData;
    const beforeCount = data.micromarkExtensions?.length ?? 0;

    (
      remarkMath as unknown as (
        this: unknown,
        opts: { singleDollarTextMath: boolean },
      ) => void
    ).call(this, { singleDollarTextMath: true });

    const extensions = data.micromarkExtensions;
    if (!extensions) return;

    const safeExt = safeMathMicromarkExtension({
      authorKind: options?.authorKind ?? "agent",
      confirmListItemWidth: (lineSource, baseColumn, authorKind) =>
        confirmListItemWidthInBlockContext(lineSource, baseColumn, authorKind),
      current: options?.protectedCodeRanges ?? EMPTY_RANGES,
      listItemWidths: options?.listItemWidths ?? EMPTY_LIST_ITEM_WIDTHS,
      rejectedFenceOffsets: new Set<number>(),
      source: options?.source ?? "",
    });
    for (let i = beforeCount; i < extensions.length; i += 1) {
      const ext = extensions[i];
      if (ext && safeExt.document) {
        ext.document = { ...safeExt.document, ...(ext.document ?? {}) };
      }
      if (ext?.flow && 36 in ext.flow) {
        ext.flow = {
          ...ext.flow,
          36: safeExt.flow![36],
        };
      }
      if (ext?.text && 36 in ext.text) {
        ext.text = {
          ...ext.text,
          36: safeExt.text![36],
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
