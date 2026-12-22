import type { ComponentProps } from "react";
import type ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";

import { remarkAutolinkCjkBoundary } from "../remark-autolink-cjk-boundary";

export type MarkdownAuthorKind = "agent" | "human";

type RemarkPlugins = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;

// Require GFM double tildes (~~deleted~~) so single-tilde numeric ranges such
// as 13~23℃ or 1~2 render as literal text instead of strikethrough.
export const remarkGfmPlugin: RemarkPlugins[number] = [
  remarkGfm,
  { singleTilde: false },
];

const AGENT_BASE_REMARK_PLUGINS: RemarkPlugins = [
  remarkBreaks,
  // CommonMark ignores ** next to CJK punctuation, such as a fullwidth colon
  // (U+FF1A) right before the closing ** that CJK text follows directly.
  remarkCjkFriendly,
  remarkGfmPlugin,
  remarkAutolinkCjkBoundary,
];

const HUMAN_BASE_REMARK_PLUGINS: RemarkPlugins = [
  remarkBreaks,
  remarkCjkFriendly,
];

/**
 * Shared CommonMark/GFM parse plugin set per `authorKind`, used identically by
 * `MessageMarkdown`, `math-detection.ts` (sentinel + protected code-range
 * extraction), and `MathMarkdownRenderer` so detection and rendering can never
 * drift on CJK autolink boundaries or Human vs Agent GFM tables.
 */
export function getBaseRemarkParsePlugins(
  authorKind: MarkdownAuthorKind,
): RemarkPlugins {
  return authorKind === "agent"
    ? AGENT_BASE_REMARK_PLUGINS
    : HUMAN_BASE_REMARK_PLUGINS;
}
