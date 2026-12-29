import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { RoomBlockQuote } from "../room-drafts";
import { getBaseRemarkParsePlugins } from "./chat-ux-lingerx/math-markdown-parse-plugins";
import { messageBodyBlocks } from "./message-body-blocks";
import { messageQuoteAuthor, messageQuoteText } from "./message-quote";

const sourceParser = unified()
  .use(remarkParse)
  .use(getBaseRemarkParsePlugins("agent"))
  .freeze();
const sourceBlocks = new WeakMap<TeamHubMessage, Map<number, RoomBlockQuote>>();

export function canQuoteBlocks(message: TeamHubMessage) {
  return Boolean(
    message.id &&
    message.author.kind === "agent" &&
    message.message_kind === "conversation" &&
    !message.card &&
    !message.card_title &&
    typeof message.raw_message === "string",
  );
}

/** Independently verify the renderer range against the original top-level GFM
 * nodes. A concise card, a collapsed preview and a reloaded draft must all
 * resolve to exactly the same range, even for byte-identical siblings. */
export function sourceBlock(message: TeamHubMessage, start: number) {
  if (!canQuoteBlocks(message)) return;
  let blocks = sourceBlocks.get(message);
  if (!blocks) {
    if (!Array.isArray(message.segments) || !message.segments.every(Boolean))
      return;
    blocks = new Map();
    for (const run of messageBodyBlocks(
      message.segments,
      message.raw_message,
    )) {
      if (run.kind !== "text" || run.sourceStart === undefined) continue;
      const raw = message.raw_message.slice(run.sourceStart, run.sourceEnd);
      for (const node of sourceParser.parse(raw).children) {
        const offset = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (offset === undefined || end === undefined) continue;
        const lineStart = offset - node.position!.start.column + 1;
        const markdown = raw.slice(lineStart, end);
        let kind: RoomBlockQuote["kind"];
        if (node.type === "table") {
          // GFM accepts trailing prose as a one-cell row. Never guess where
          // that prose ends, or turn embedded image markup into a reference.
          if (
            markdown.split(/\r\n?|\n/).some((line) => !line.includes("|")) ||
            /!\[|<img\b/i.test(markdown)
          )
            continue;
          kind = "table";
        } else if (node.type === "code") {
          const fence = /^ {0,3}(`{3,}|~{3,})/.exec(markdown)?.[1];
          const closing = markdown
            .slice(
              Math.max(markdown.lastIndexOf("\n"), markdown.lastIndexOf("\r")) +
                1,
            )
            .trim();
          if (
            !fence ||
            !/[\r\n]/.test(markdown) ||
            !closing.startsWith(fence) ||
            ![...closing].every((char) => char === fence[0])
          )
            continue;
          const lang = node.lang?.toLowerCase();
          kind =
            lang === "mermaid" || lang === "infographic" ? "diagram" : "code";
        } else continue;
        const start = run.sourceStart + lineStart;
        blocks.set(start, {
          kind,
          messageId: message.id,
          start,
          markdown,
        });
      }
    }
    sourceBlocks.set(message, blocks);
  }
  return blocks.get(start);
}

export function quotedBlockText(quote: RoomBlockQuote) {
  return "> " + quote.markdown.replace(/\r\n?|\n/g, "$&> ");
}

/** How much of the Message's text the composer strip shows. */
const previewLength = 140;

export interface StagedQuoteReply {
  /** A persisted prefix may predate the current editor instance. */
  previousQuote?: string;
  /** Same-source conflict check in the composer only. */
  sourceMessageId?: string;
  /** The name the strip shows; the quote block carries the same name. */
  authorName: string;
  /** One line of the Message text for the strip. */
  preview: string;
  /** The Markdown blockquote the composer text starts with. */
  quote: string;
}

/**
 * A Message staged as a quoted reply. The quote is the text Copy as quote
 * writes, so the two cannot disagree; the preview is display only, because the
 * body already carries the quoted Message.
 */
export function quoteReplyFromMessage(input: {
  authorName?: string | null;
  createdAt: string;
  message: string;
}): StagedQuoteReply {
  const plain = markdownPlainText(input.message).replace(/\s+/gu, " ").trim();
  return {
    authorName: messageQuoteAuthor(input.authorName),
    preview:
      plain.length > previewLength
        ? `${plain.slice(0, previewLength - 1)}…`
        : plain,
    quote: messageQuoteText(input),
  };
}
