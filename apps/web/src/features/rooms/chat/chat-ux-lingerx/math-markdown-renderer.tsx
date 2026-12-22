import "katex/dist/katex.min.css";

import { type ComponentProps, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  type CodeOffsetRange,
  prepareMathExcludingRanges,
} from "./math-detection";

type RemarkPlugins = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;

interface MdastPositionOffset {
  readonly offset?: number;
}

interface MdastNodeLike {
  readonly children?: readonly MdastNodeLike[];
  readonly position?: {
    readonly end?: MdastPositionOffset;
    readonly start?: MdastPositionOffset;
  };
  readonly type: string;
}

const astParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false });

const remarkMathPlugin: RemarkPlugins[number] = [
  remarkMath,
  { singleDollarTextMath: true },
];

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

/**
 * Extracts exact CommonMark + GFM AST byte ranges for every `code`, `inlineCode`,
 * `html`, `definition`, `image`, autolink, and explicit link destination so
 * math normalization structurally can never touch or rewrite any code or URL.
 */
function collectAstExcludedRanges(markdown: string): CodeOffsetRange[] {
  const ranges: CodeOffsetRange[] = [];
  const tree = astParser.parse(markdown) as MdastNodeLike;

  const visit = (node: MdastNodeLike): void => {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;

    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "html" ||
      node.type === "definition" ||
      node.type === "image"
    ) {
      if (typeof start === "number" && typeof end === "number" && end > start) {
        ranges.push({ end, start });
      }
      return;
    }

    if (node.type === "link") {
      if (typeof start === "number" && typeof end === "number" && end > start) {
        const children = node.children ?? [];
        const singleChild = children.length === 1 ? children[0] : undefined;
        const isBareAutolink =
          singleChild?.type === "text" &&
          singleChild.position?.start?.offset === start &&
          singleChild.position?.end?.offset === end;
        const isAngleAutolink = markdown[start] === "<";
        if (isAngleAutolink || isBareAutolink || children.length === 0) {
          ranges.push({ end, start });
          return;
        }
        // Explicit `[label](url)` link: keep `label` eligible for math while
        // excluding the `](url)` destination suffix verbatim.
        for (const child of children) {
          visit(child);
        }
        const lastChildEnd = children.at(-1)?.position?.end?.offset;
        if (typeof lastChildEnd === "number" && end > lastChildEnd) {
          ranges.push({ end, start: lastChildEnd });
        }
        return;
      }
    }

    if (node.children) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(tree);
  return ranges;
}

export interface MathMarkdownRendererProps {
  readonly allowedElements: readonly string[];
  readonly components: Components;
  readonly markdown: string;
  readonly remarkPlugins: RemarkPlugins;
  readonly urlTransform: ComponentProps<typeof ReactMarkdown>["urlTransform"];
}

/**
 * Lazy-loaded Markdown renderer with offline bundled KaTeX support.
 * Loaded on demand only when `containsMathSyntax` detects real math syntax.
 */
export function MathMarkdownRenderer({
  allowedElements,
  components,
  markdown,
  remarkPlugins,
  urlTransform,
}: MathMarkdownRendererProps) {
  const { hasMath, preparedMarkdown } = useMemo(() => {
    const excludedRanges = collectAstExcludedRanges(markdown);
    return prepareMathExcludingRanges(markdown, excludedRanges);
  }, [markdown]);

  const mergedAllowedElements = useMemo(
    () =>
      hasMath
        ? [...new Set([...allowedElements, ...KATEX_ELEMENTS])]
        : [...allowedElements],
    [allowedElements, hasMath],
  );

  if (!hasMath) {
    return (
      <ReactMarkdown
        allowedElements={mergedAllowedElements}
        components={components}
        remarkPlugins={remarkPlugins}
        skipHtml
        unwrapDisallowed
        urlTransform={urlTransform}
      >
        {markdown}
      </ReactMarkdown>
    );
  }

  return (
    <div
      className="lingerx-katex-scope min-w-0 max-w-full [&_.katex]:text-[1.03em] [&_.katex]:text-inherit [&_.katex-display]:my-3 [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1 [&_.katex-display]:text-center [&_.katex-display>.katex]:inline-block [&_.katex-display>.katex]:max-w-none [&_.katex-error]:text-app-danger [&_.katex-error]:font-mono [&_.katex-error]:text-[0.875em]"
      data-math-rendered="true"
    >
      <ReactMarkdown
        allowedElements={mergedAllowedElements}
        components={components}
        rehypePlugins={[rehypeKatexPlugin]}
        remarkPlugins={[remarkMathPlugin, ...remarkPlugins]}
        skipHtml
        unwrapDisallowed
        urlTransform={urlTransform}
      >
        {preparedMarkdown}
      </ReactMarkdown>
    </div>
  );
}

export default MathMarkdownRenderer;
