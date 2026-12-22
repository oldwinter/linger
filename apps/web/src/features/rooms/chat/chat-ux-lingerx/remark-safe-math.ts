import type { Extension } from "micromark-util-types";
import remarkMath from "remark-math";
import type { Plugin } from "unified";

import { safeMathMicromarkExtension } from "./math-micromark-constructs";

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

/**
 * Registers `remark-math`'s mdast handlers and swaps its micromark `flow[36]`
 * and `text[36]` constructs for `safeMathMicromarkExtension()` so the lazy
 * renderer uses the exact same block/inline grammar as `math-detection.ts`.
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

  const safeExt = safeMathMicromarkExtension();
  for (let i = beforeCount; i < extensions.length; i += 1) {
    const ext = extensions[i];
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
      /[\r\n]/u.test(child.value)
    ) {
      const parts = child.value.split(/\r\n?|\n/u);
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
 * Promotes standalone single-line `$$...$$` genuine `inlineMath` nodes inside
 * paragraphs (e.g. `Loss function:\n$$\mathcal{L}...$$\nEnd.` where
 * `singleLineMathFlow` intentionally does not interrupt an open paragraph so
 * multi-line inline code spans stay intact) into block `math` (`math-display`)
 * nodes for horizontally scrollable 375px display rendering.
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
