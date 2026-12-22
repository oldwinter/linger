import "katex/dist/katex.min.css";

import { type ComponentProps, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";

import { extractMathScanContext } from "./math-detection";
import type { MarkdownAuthorKind } from "./math-markdown-parse-plugins";
import {
  rehypeProtectFencedMathCode,
  rehypeRestoreFencedMathCode,
  remarkSafeMath,
} from "./remark-safe-math";

type RemarkPlugins = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;

const rehypeKatexPlugin: NonNullable<
  ComponentProps<typeof ReactMarkdown>["rehypePlugins"]
>[number] = [
  rehypeKatex,
  {
    errorColor: "var(--app-danger)",
    maxExpand: 1000,
    maxSize: 10,
    strict: false,
    throwOnError: false,
    trust: false,
  },
];

// KaTeX HTML + MathML + SVG elements emitted by `rehype-katex` with `trust: false`.
// Authored raw HTML stays blocked because `skipHtml` is enabled and no `rehype-raw`
// plugin runs.
const KATEX_ELEMENTS: readonly string[] = [
  "annotation",
  "div",
  "g",
  "line",
  "math",
  "menclose",
  "mfrac",
  "mi",
  "mmultiscripts",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mphantom",
  "mprescripts",
  "mroot",
  "mrow",
  "ms",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
  "none",
  "path",
  "rect",
  "semantics",
  "span",
  "svg",
];

export interface MathMarkdownRendererProps {
  readonly allowedElements: readonly string[];
  readonly authorKind: MarkdownAuthorKind;
  readonly components: Components;
  readonly markdown: string;
  readonly remarkPlugins: RemarkPlugins;
  readonly urlTransform: ComponentProps<typeof ReactMarkdown>["urlTransform"];
}

/**
 * Lazy-loaded Markdown renderer with offline bundled KaTeX support.
 * Loaded on demand only when `containsMathSyntax` detects real math syntax.
 * Uses the exact same `authorKind` protected code-range extraction and
 * micromark math constructs as `math-detection.ts`.
 */
export function MathMarkdownRenderer({
  allowedElements,
  authorKind,
  components,
  markdown,
  remarkPlugins,
  urlTransform,
}: MathMarkdownRendererProps) {
  const mergedAllowedElements = useMemo(
    () => [...new Set([...allowedElements, ...KATEX_ELEMENTS])],
    [allowedElements],
  );
  const mergedRemarkPlugins = useMemo<RemarkPlugins>(() => {
    const scanContext = extractMathScanContext(markdown, authorKind);
    return [
      ...remarkPlugins,
      [
        remarkSafeMath,
        {
          authorKind,
          listItemWidths: scanContext.listItemWidths,
          protectedCodeRanges: scanContext.protectedRanges,
          source: markdown,
        },
      ],
    ];
  }, [authorKind, markdown, remarkPlugins]);
  const mergedRehypePlugins = useMemo(
    () => [
      rehypeProtectFencedMathCode,
      rehypeKatexPlugin,
      rehypeRestoreFencedMathCode,
    ],
    [],
  );

  return (
    <div
      className="lingerx-katex-scope min-w-0 max-w-full [&_.katex]:text-[1.03em] [&_.katex]:text-inherit [&_.katex-display]:my-3 [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1 [&_.katex-display]:text-center [&_.katex-display>.katex]:inline-block [&_.katex-display>.katex]:max-w-none [&_.katex-error]:text-app-danger [&_.katex-error]:font-mono [&_.katex-error]:text-[0.875em]"
      data-math-rendered="true"
    >
      <ReactMarkdown
        allowedElements={mergedAllowedElements}
        components={components}
        rehypePlugins={mergedRehypePlugins}
        remarkPlugins={mergedRemarkPlugins}
        skipHtml
        unwrapDisallowed
        urlTransform={urlTransform}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

export default MathMarkdownRenderer;
