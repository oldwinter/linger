import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type Plugin, unified } from "unified";

import { safeMathMicromarkExtension } from "./math-micromark-constructs";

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

interface MdastNode {
  children?: MdastNode[];
  type: string;
  value?: string;
}

interface ParserData {
  fromMarkdownExtensions?: unknown[];
  micromarkExtensions?: unknown[];
}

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

const remarkSentinelMath: Plugin = function remarkSentinelMath() {
  const data = this.data() as unknown as ParserData;
  const micromarkExtensions =
    data.micromarkExtensions ?? (data.micromarkExtensions = []);
  const fromMarkdownExtensions =
    data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = []);
  micromarkExtensions.push(safeMathMicromarkExtension());
  fromMarkdownExtensions.push(sentinelMathFromMarkdown());
};

/**
 * Reuses the exact CommonMark + GFM parser (`unified` + `remark-parse` +
 * `remark-gfm`) already statically bundled by `react-markdown`, paired with
 * `safeMathMicromarkExtension` (zero `remark-math` / `katex` / `rehype-katex`
 * imports) so the sentinel and the lazy KaTeX renderer can never drift on
 * Setext headings, lone `\r`, ordered/unordered lists, lazy continuations,
 * indented/fenced code, or CommonMark §6.1 backtick spans.
 */
const sentinelParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkSentinelMath)
  .freeze();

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
 * with `$` run the real CommonMark + GFM parser with the exact same math
 * constructs used by `MathMarkdownRenderer`.
 */
export function containsMathSyntax(markdown: string): boolean {
  if (!markdown.includes("$")) {
    return false;
  }
  const tree = sentinelParser.parse(markdown) as unknown as MdastNode;
  return treeContainsMathNode(tree);
}
