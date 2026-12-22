import { describe, expect, it } from "vitest";

import {
  applyInlineMarkdownFormat,
  isSafeLinkHref,
  parseInlineTokens,
  parseMarkdownBlocks,
  resolveSafeMarkdownImageUrl,
  toggleTaskCheckboxAtLine,
  updateBlockquoteBlockText,
  updateFencedCodeBlock,
  updateHeadingBlockText,
  updateListItemTextAtLine,
  updateMarkdownTableCell,
  type MarkdownBlockquoteBlock,
  type MarkdownFencedCodeBlock,
  type MarkdownHeadingBlock,
  type MarkdownTableBlock,
} from "../markdown-block-codec";

const CJK_BOLD_SENTENCE =
  "**\u91cd\u8981\uff1a**\u4fdd\u7559\u53cc\u5411\u94fe\u63a5 [[Architecture/Note|\u67b6\u6784\u7b14\u8bb0]] \u4e0e\u4e2d\u6587\u6807\u70b9\u3002";

describe("markdown-block-codec surgical lossless fidelity", () => {
  it("parses headings, paragraphs, task lists, callouts, tables, and fenced code blocks while preserving untouched lines byte-for-byte", () => {
    const body = [
      "# Main Heading",
      "",
      CJK_BOLD_SENTENCE,
      "",
      "- [ ] First task",
      "  - [x] Nested done task",
      "* Regular bullet",
      "1. Numbered step",
      "",
      "> [!tip] Lossless Callout",
      "> Keep [[Backlink]] intact.",
      "",
      "> Classic quote line",
      "",
      "| Feature | Mode | Status |",
      "| :--- | :---: | ---: |",
      "| Properties | Visual | Ready |",
      "| Code | `a|b` | Preserved |",
      "",
      "```ts",
      "function greet(name: string) {",
      "    return `hi ${name}`;",
      "}",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(body);
    const kinds = blocks
      .filter((block) => block.kind !== "blank")
      .map((block) => block.kind);
    expect(kinds).toEqual([
      "heading",
      "paragraph",
      "list",
      "callout",
      "blockquote",
      "table",
      "fenced-code",
    ]);

    // Toggle first task `[ ]` -> `[x]` and nested `[x]` -> `[ ]`.
    const toggled1 = toggleTaskCheckboxAtLine(body, 4);
    expect(toggled1.split("\n")[4]).toBe("- [x] First task");
    expect(toggled1).toContain("    return `hi ${name}`;");
    expect(toggled1).toContain("> [!tip] Lossless Callout");
    expect(toggled1).toContain(CJK_BOLD_SENTENCE);

    const toggled2 = toggleTaskCheckboxAtLine(toggled1, 5);
    expect(toggled2.split("\n")[5]).toBe("  - [ ] Nested done task");

    // Edit one list item without disturbing checkbox prefix or indentation.
    const editedItem = updateListItemTextAtLine(
      toggled2,
      4,
      "Updated first task",
    );
    expect(editedItem.split("\n")[4]).toBe("- [x] Updated first task");

    // Edit heading without disturbing `#` prefix.
    const heading = blocks.find(
      (b): b is MarkdownHeadingBlock => b.kind === "heading",
    )!;
    const editedHeading = updateHeadingBlockText(
      editedItem,
      heading,
      "Renamed Heading",
    );
    expect(editedHeading.split("\n")[0]).toBe("# Renamed Heading");

    // Edit blockquote without disturbing callout or code block.
    const quote = blocks.find(
      (b): b is MarkdownBlockquoteBlock => b.kind === "blockquote",
    )!;
    const editedQuote = updateBlockquoteBlockText(
      editedHeading,
      quote,
      "Revised quote",
    );
    expect(editedQuote).toContain("> Revised quote");
    expect(editedQuote).toContain("> [!tip] Lossless Callout");

    // Edit one table cell while preserving alignment row and `a|b` inline code cell.
    const table = blocks.find(
      (b): b is MarkdownTableBlock => b.kind === "table",
    )!;
    const editedTable = updateMarkdownTableCell(
      editedQuote,
      table,
      0,
      2,
      "Shipped | v1",
    );
    expect(editedTable).toContain("| :--- | :---: | ---: |");
    expect(editedTable).toContain("| Properties | Visual | Shipped \\| v1 |");
    expect(editedTable).toContain("| Code | `a|b` | Preserved |");

    // Edit fenced code block while preserving fence and 4-space indentation.
    const codeBlock = blocks.find(
      (b): b is MarkdownFencedCodeBlock => b.kind === "fenced-code",
    )!;
    const editedCode = updateFencedCodeBlock(
      editedTable,
      codeBlock,
      "function greet(name: string) {\n    return `hello ${name}`;\n}",
    );
    expect(editedCode).toContain(
      "```ts\nfunction greet(name: string) {\n    return `hello ${name}`;\n}\n```",
    );
  });

  it("toggles inline Markdown formatting cleanly and inserts links", () => {
    const wrapped = applyInlineMarkdownFormat("hello world", 6, 11, "bold");
    expect(wrapped).toEqual({
      text: "hello **world**",
      selectionStart: 8,
      selectionEnd: 13,
    });

    const unwrapped = applyInlineMarkdownFormat(
      wrapped.text,
      wrapped.selectionStart,
      wrapped.selectionEnd,
      "bold",
    );
    expect(unwrapped).toEqual({
      text: "hello world",
      selectionStart: 6,
      selectionEnd: 11,
    });

    const linked = applyInlineMarkdownFormat(
      "read docs here",
      5,
      9,
      "link",
      "https://example.com/docs",
    );
    expect(linked.text).toBe("read [docs](https://example.com/docs) here");
    expect(linked.selectionStart).toBe(6);
    expect(linked.selectionEnd).toBe(10);
  });

  it("tokenizes CJK bold, wikilinks, inline code, links, strikethrough, and blocks unsafe URLs", () => {
    const tokens = parseInlineTokens(
      `${CJK_BOLD_SENTENCE} \`[[literal]]\` 1~2 ~~old~~ [ok](https://example.com) [bad](javascript:alert(1))`,
    );

    expect(tokens.some((token) => token.kind === "bold")).toBe(true);
    expect(
      tokens.some(
        (token) =>
          token.kind === "wikilink" &&
          token.target === "Architecture/Note" &&
          token.alias === "\u67b6\u6784\u7b14\u8bb0",
      ),
    ).toBe(true);
    expect(
      tokens.some(
        (token) => token.kind === "code" && token.code === "[[literal]]",
      ),
    ).toBe(true);
    expect(tokens.some((token) => token.kind === "strike")).toBe(true);
    expect(
      tokens.some(
        (token) => token.kind === "text" && token.text.includes("1~2"),
      ),
    ).toBe(true);

    expect(isSafeLinkHref("https://example.com")).toBe(true);
    expect(isSafeLinkHref("javascript:alert(1)")).toBe(false);
    expect(isSafeLinkHref("data:text/html,<script>")).toBe(false);
    expect(isSafeLinkHref("file:///etc/passwd")).toBe(false);

    expect(
      resolveSafeMarkdownImageUrl(
        "./logo.png",
        "https://preview.example.test/v0/document-previews/token-1/readme.md",
      ),
    ).toBe(
      "https://preview.example.test/v0/document-previews/token-1/logo.png",
    );
    expect(
      resolveSafeMarkdownImageUrl(
        "../../escape.png",
        "https://preview.example.test/v0/document-previews/token-1/readme.md",
      ),
    ).toBeUndefined();
  });
});
