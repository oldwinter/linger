// A single # before text is a tag or issue number such as #1, not a heading.
const streamedHeadingWithoutSpace = /^([ \t]{0,3})(#{2,6})(?=[^\s#!])/;
const fencedCodeBlock = /^[ \t]{0,3}(```|~~~)/;

/**
 * Normalizes streamed agent Markdown headings missing a space after `##`..`######`
 * outside fenced code blocks so `MessageMarkdown` and read-aloud share the exact
 * same pre-parse structure.
 */
export function normalizeAgentReplyMarkdown(content: string): string {
  let inFence = false;
  return content
    .split("\n")
    .map((line) => {
      if (fencedCodeBlock.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line.replace(streamedHeadingWithoutSpace, "$1$2 ");
    })
    .join("\n");
}
