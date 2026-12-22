import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";

import {
  applyInlineMarkdownFormat,
  fromTextareaSourceValue,
  hasUnescapedTrailingPipe,
  isAllowedInsertLinkUrl,
  isExternalImageUrl,
  isSafeLinkHref,
  parseInlineTokens,
  parseMarkdownBlocks,
  replaceBodyLineRange,
  replaceTableRowCells,
  resolveSafeMarkdownImageUrl,
  splitMarkdownTableRow,
  splitMarkdownTableRowRaw,
  toggleTaskCheckboxAtLine,
  toTextareaSourceValue,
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

  it("P1-6: maps CRLF + BOM documents cleanly to/from LF textarea coordinates without selection drift", () => {
    const raw = "\uFEFF# Title\r\n\r\nLine two\r\nTarget word here\r\n";
    const lf = toTextareaSourceValue(raw);
    expect(lf).toBe("# Title\n\nLine two\nTarget word here\n");
    const wordStart = lf.indexOf("word");
    const wordEnd = wordStart + 4;
    const formatted = applyInlineMarkdownFormat(lf, wordStart, wordEnd, "bold");
    const restored = fromTextareaSourceValue(formatted.text, raw);
    expect(restored).toBe(
      "\uFEFF# Title\r\n\r\nLine two\r\nTarget **word** here\r\n",
    );
  });

  it("P1-10: preserves trailing spaces in headings and table cells when trim is disabled during live typing", () => {
    const body = "# Hello\n\n| Name | Value |\n| --- | --- |\n| A | B |";
    const blocks = parseMarkdownBlocks(body);
    const heading = blocks.find(
      (b): b is MarkdownHeadingBlock => b.kind === "heading",
    )!;
    const table = blocks.find(
      (b): b is MarkdownTableBlock => b.kind === "table",
    )!;

    const liveHeading = updateHeadingBlockText(body, heading, "Hello ", {
      trim: false,
    });
    expect(liveHeading.split("\n")[0]).toBe("# Hello ");

    const liveTable = updateMarkdownTableCell(body, table, 0, 0, "A ", {
      trim: false,
    });
    expect(liveTable.split("\n")[4]).toBe("| A  | B |");
  });

  it("P1-11: tracks unclosed fenced code blocks without duplicating the last line on repeated edits", () => {
    const unclosed = "```ts\nconst a = 1;\nconst b = 2;";
    const blocks = parseMarkdownBlocks(unclosed);
    const codeBlock = blocks.find(
      (b): b is MarkdownFencedCodeBlock => b.kind === "fenced-code",
    )!;
    expect(codeBlock.closed).toBe(false);

    const edit1 = updateFencedCodeBlock(
      unclosed,
      codeBlock,
      "const a = 1;\nconst b = 2;\nconst c = 3;",
    );
    expect(edit1).toBe("```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;");

    const reparsed = parseMarkdownBlocks(edit1).find(
      (b): b is MarkdownFencedCodeBlock => b.kind === "fenced-code",
    )!;
    expect(reparsed.closed).toBe(false);
    const edit2 = updateFencedCodeBlock(
      edit1,
      reparsed,
      "const a = 1;\nconst b = 2;\nconst c = 34;",
    );
    expect(edit2).toBe("```ts\nconst a = 1;\nconst b = 2;\nconst c = 34;");
  });

  it("P1-12 & P2-2: blocks external http(s) image auto-loading and enforces strict link protocol allowlist", () => {
    const baseUrl =
      "https://preview.example.test/v0/document-previews/token-1/readme.md";
    expect(
      resolveSafeMarkdownImageUrl(
        "https://tracker.example.test/pixel.png",
        baseUrl,
      ),
    ).toBeUndefined();
    expect(
      resolveSafeMarkdownImageUrl(
        "http://tracker.example.test/pixel.png",
        baseUrl,
      ),
    ).toBeUndefined();
    expect(
      resolveSafeMarkdownImageUrl("//tracker.example.test/pixel.png", baseUrl),
    ).toBeUndefined();
    expect(isExternalImageUrl("https://tracker.example.test/pixel.png")).toBe(
      true,
    );
    expect(
      resolveSafeMarkdownImageUrl("data:image/png;base64,aGVsbG8=", baseUrl),
    ).toBe("data:image/png;base64,aGVsbG8=");
    expect(
      resolveSafeMarkdownImageUrl(
        "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        baseUrl,
      ),
    ).toBeUndefined();

    // Strict link allowlist
    expect(isAllowedInsertLinkUrl("https://example.com/path")).toBe(true);
    expect(isAllowedInsertLinkUrl("http://example.com")).toBe(true);
    expect(isAllowedInsertLinkUrl("mailto:team@example.com")).toBe(true);
    expect(isAllowedInsertLinkUrl("#section-1")).toBe(true);
    expect(isAllowedInsertLinkUrl("./guide.md")).toBe(true);

    expect(isAllowedInsertLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedInsertLinkUrl("JAVA\u0000SCRIPT:alert(1)")).toBe(false);
    expect(isAllowedInsertLinkUrl("data:text/html,<script>")).toBe(false);
    expect(isAllowedInsertLinkUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isAllowedInsertLinkUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedInsertLinkUrl("//evil.example/path")).toBe(false);
    expect(isAllowedInsertLinkUrl("https://")).toBe(false);

    // Programmatic link insertion rejects unsafe protocols without mutating text.
    const unchanged = applyInlineMarkdownFormat(
      "click here",
      6,
      10,
      "link",
      "javascript:alert(1)",
    );
    expect(unchanged.text).toBe("click here");
  });

  it("Round 2 P1-6/10: honors explicit CRLF preferredLineEnding on single-line body edits", () => {
    const singleLineBody = "Single line";
    const withNewline = replaceBodyLineRange(
      singleLineBody,
      0,
      1,
      ["Single line", "Second line"],
      "\r\n",
    );
    expect(withNewline).toBe("Single line\r\nSecond line");
  });

  it("Round 2–8 GFM §4.10 table splitting: strict O(n) unescaped-pipe rules, backslash parity, overflow preservation, and remark-gfm parity", () => {
    // 1. Strict GFM backslash-parity rules:
    //    - odd backslashes (`\|`, `\\\|`) stay inside the cell
    //    - even backslashes (`|`, `\\|`) split columns
    expect(splitMarkdownTableRowRaw("| a \\| b | c |")).toEqual([
      "a \\| b",
      "c",
    ]);
    expect(splitMarkdownTableRow("| a \\| b | c |")).toEqual(["a | b", "c"]);

    expect(splitMarkdownTableRowRaw("| a \\\\| b |")).toEqual(["a \\\\", "b"]);
    expect(splitMarkdownTableRow("| a \\\\| b |")).toEqual(["a \\\\", "b"]);

    expect(splitMarkdownTableRowRaw("| a \\\\\\| b | c |")).toEqual([
      "a \\\\\\| b",
      "c",
    ]);
    expect(splitMarkdownTableRow("| a \\\\\\| b | c |")).toEqual([
      "a \\\\| b",
      "c",
    ]);

    expect(hasUnescapedTrailingPipe("| a | b |")).toBe(true);
    expect(hasUnescapedTrailingPipe("| a | b \\|")).toBe(false);
    expect(hasUnescapedTrailingPipe("| a | b \\\\|")).toBe(true);
    expect(hasUnescapedTrailingPipe("| a | b \\\\\\|")).toBe(false);
    expect(splitMarkdownTableRowRaw("| a | b \\\\|")).toEqual(["a", "b \\\\"]);
    expect(splitMarkdownTableRowRaw("| a | b \\|")).toEqual(["a", "b \\|"]);

    // 2. Unclosed backticks (leading or trailing) NEVER cross an unescaped `|`
    //    or corrupt sibling cells (`Beta`, `B\|eta`).
    const initialRow = "| alpha | `beta` |";
    const initialCells = splitMarkdownTableRowRaw(initialRow);
    expect(initialCells).toEqual(["alpha", "`beta`"]);

    const body = ["| Col1 | Col2 |", "| --- | --- |", initialRow].join("\n");
    const step1 = replaceTableRowCells(
      body,
      2,
      initialCells,
      0,
      "alpha`",
      true,
      true,
      { trim: false },
    );
    expect(step1.split("\n")[2]).toBe("| alpha` | `beta` |");
    const step2 = replaceTableRowCells(
      step1,
      2,
      initialCells,
      0,
      "alpha`x",
      true,
      true,
      { trim: false },
    );
    expect(step2.split("\n")[2]).toBe("| alpha`x | `beta` |");

    expect(splitMarkdownTableRow("| Alpha` | `Beta` |")).toEqual([
      "Alpha`",
      "`Beta`",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | `Beta` |")).toEqual([
      "`Alpha",
      "`Beta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | Beta` |")).toEqual([
      "Alpha`",
      "Beta`",
    ]);

    // 3. Valid GFM escaped pipes inside inline code spans round-trip verbatim.
    expect(splitMarkdownTableRowRaw("| Alpha | `B\\|eta` |")).toEqual([
      "Alpha",
      "`B\\|eta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha | `B\\|eta` |")).toEqual([
      "Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRowRaw("| `foo\\|`bar | (`c\\|d`) |")).toEqual([
      "`foo\\|`bar",
      "(`c\\|d`)",
    ]);
    expect(splitMarkdownTableRow("| `foo\\|`bar | (`c\\|d`) |")).toEqual([
      "`foo|`bar",
      "(`c|d`)",
    ]);
    expect(splitMarkdownTableRowRaw("| `foo\\|`. | Beta |")).toEqual([
      "`foo\\|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("| `foo\\|`. | Beta |")).toEqual([
      "`foo|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRowRaw("| ``a\\|b`` | c |")).toEqual([
      "``a\\|b``",
      "c",
    ]);
    expect(splitMarkdownTableRow("| ``a\\|b`` | c |")).toEqual([
      "``a|b``",
      "c",
    ]);

    // Reopen left cell after adding leading/trailing unclosed backtick next to `B\|eta` -> lossless.
    const bodyEscaped = "| Col1 | Col2 |\n| --- | --- |\n| Alpha | `B\\|eta` |";
    const afterTick = replaceTableRowCells(
      bodyEscaped,
      2,
      splitMarkdownTableRowRaw("| Alpha | `B\\|eta` |"),
      0,
      "`Alpha",
      true,
      true,
      { trim: true },
    );
    expect(afterTick.split("\n")[2]).toBe("| `Alpha | `B\\|eta` |");
    const afterGamma = replaceTableRowCells(
      afterTick,
      2,
      splitMarkdownTableRowRaw(afterTick.split("\n")[2]!),
      0,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(afterGamma.split("\n")[2]).toBe("| Gamma | `B\\|eta` |");

    // 4. Editing a cell to enter literal `|` (including inside inline code spans
    //    or after an even number of backslashes `\\|`) auto-escapes cleanly.
    const editedPipeInCode = replaceTableRowCells(
      bodyEscaped,
      2,
      splitMarkdownTableRowRaw("| Alpha | `B\\|eta` |"),
      1,
      "`B|eta2`",
      true,
      true,
      { trim: true },
    );
    expect(editedPipeInCode.split("\n")[2]).toBe("| Alpha | `B\\|eta2` |");

    const editedEvenBackslashPipe = replaceTableRowCells(
      bodyEscaped,
      2,
      splitMarkdownTableRowRaw("| Alpha | `B\\|eta` |"),
      0,
      "a \\\\| b",
      true,
      true,
      { trim: true },
    );
    expect(editedEvenBackslashPipe.split("\n")[2]).toBe(
      "| a \\\\\\| b | `B\\|eta` |",
    );
    expect(
      splitMarkdownTableRow(editedEvenBackslashPipe.split("\n")[2]!),
    ).toEqual(["a \\\\| b", "`B|eta`"]);

    // 5. Malformed row with extra unescaped `|` (`rawCells.length > header.length`):
    //    editing visible cells preserves unrendered trailing cells verbatim!
    const malformedBody = "| Col1 | Col2 |\n| --- | --- |\n| Alpha | `B|eta` |";
    const malformedBlocks = parseMarkdownBlocks(malformedBody);
    const malformedTable = malformedBlocks.find(
      (b): b is MarkdownTableBlock => b.kind === "table",
    )!;
    expect(malformedTable.headers).toEqual(["Col1", "Col2"]);
    expect(malformedTable.rows[0]).toEqual(["Alpha", "`B", "eta`"]);
    const malformedUpdated = updateMarkdownTableCell(
      malformedBody,
      malformedTable,
      0,
      0,
      "Gamma",
    );
    expect(malformedUpdated.split("\n")[2]).toBe("| Gamma | `B | eta` |");

    // 6. Strict O(n) scaling: 135-column wide row and multi-length backtick runs (1..40).
    const wideCells = Array.from({ length: 135 }, (_, idx) =>
      idx === 10 ? "`x\\|y`" : `c${idx}`,
    );
    const wideLine = `| ${wideCells.join(" | ")} |`;
    const parsedWide = splitMarkdownTableRow(wideLine);
    expect(parsedWide).toHaveLength(135);
    expect(parsedWide[10]).toBe("`x|y`");
    expect(parsedWide[0]).toBe("c0");
    expect(parsedWide[134]).toBe("c134");

    const multiRunSegments = Array.from(
      { length: 40 },
      (_, idx) => `${"`".repeat(idx + 1)}cell${idx}`,
    );
    const multiRunLine = `| ${multiRunSegments.join(" | ")} |`;
    expect(splitMarkdownTableRowRaw(multiRunLine)).toEqual(multiRunSegments);

    // 7. Direct parity against LingerX's own `react-markdown` + `remark-gfm` renderer.
    const parityCases: readonly {
      readonly row: string;
      readonly expectedVisibleCells: readonly string[];
    }[] = [
      { row: "| a \\| b | c |", expectedVisibleCells: ["a | b", "c"] },
      { row: "| a \\\\| b |", expectedVisibleCells: ["a \\", "b"] },
      { row: "| a \\\\\\| b | c |", expectedVisibleCells: ["a \\| b", "c"] },
      {
        row: "| `foo\\|`bar | (`c\\|d`) |",
        expectedVisibleCells: ["foo|bar", "(c|d)"],
      },
      { row: "| `foo\\|`. | Beta |", expectedVisibleCells: ["foo|.", "Beta"] },
      { row: "| ``a\\|b`` | c |", expectedVisibleCells: ["a|b", "c"] },
      {
        row: "| `Alpha | `B|eta` |",
        expectedVisibleCells: ["`Alpha", "`B"],
      },
      {
        row: "| `foo|`bar | Alpha` |",
        expectedVisibleCells: ["`foo", "`bar"],
      },
      { row: "| a | b \\\\|", expectedVisibleCells: ["a", "b \\"] },
      { row: "| a | b \\|", expectedVisibleCells: ["a", "b |"] },
    ];
    for (const testCase of parityCases) {
      const md = `| H1 | H2 |\n| --- | --- |\n${testCase.row}`;
      const html = renderToStaticMarkup(
        createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, md),
      );
      const tdMatches = Array.from(
        html.matchAll(/<td>([\s\S]*?)<\/td>/gu),
        (match) => match[1]!.replace(/<[^>]+>/gu, ""),
      );
      expect(tdMatches).toEqual(testCase.expectedVisibleCells);

      // Verify our table parser's first 2 columns produce the exact same plain text!
      const parsedTable = parseMarkdownBlocks(md).find(
        (b): b is MarkdownTableBlock => b.kind === "table",
      )!;
      const ourVisibleText = parsedTable.rows[0]!.slice(0, 2).map((cell) =>
        parseInlineTokens(cell)
          .map((token) =>
            token.kind === "code"
              ? token.code
              : token.kind === "text"
                ? token.text
                : "",
          )
          .join(""),
      );
      expect(ourVisibleText).toEqual(tdMatches);
    }
  });
});
