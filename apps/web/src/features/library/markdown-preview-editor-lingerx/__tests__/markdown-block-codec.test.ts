import { describe, expect, it } from "vitest";

import {
  applyInlineMarkdownFormat,
  fromTextareaSourceValue,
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

  it("Round 2 P1-10: handles unpaired backticks in table cells without merging or overwriting sibling cells", () => {
    const initialRow = "| alpha | `beta` |";
    const initialCells = splitMarkdownTableRow(initialRow);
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

    // Unpaired backtick in splitMarkdownTableRow does not swallow sibling cell.
    expect(splitMarkdownTableRow("| alpha` | beta |")).toEqual([
      "alpha`",
      "beta",
    ]);
    // Paired inline code span containing a pipe stays inside a single cell.
    expect(splitMarkdownTableRow("| `a|b` | beta |")).toEqual([
      "`a|b`",
      "beta",
    ]);

    // Round 3 P1-4: An unclosed backtick in cell 0 must NEVER cross an
    // unescaped `|` to steal the opening backtick of `` `Beta` `` in cell 1.
    expect(splitMarkdownTableRow("| Alpha` | `Beta` |")).toEqual([
      "Alpha`",
      "`Beta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | `Beta` |", 2)).toEqual([
      "Alpha`",
      "`Beta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | Beta` |", 2)).toEqual([
      "Alpha`",
      "Beta`",
    ]);
    expect(splitMarkdownTableRow("| Code | `a|b` | Preserved |", 3)).toEqual([
      "Code",
      "`a|b`",
      "Preserved",
    ]);
  });

  it("Round 4 P1-4: preserves raw escaped pipes inside untouched table cells (`B\\|eta`) across lone-backtick edits and reopens", () => {
    const rawRow = "| Alpha | `B\\|eta` |";
    const rawCells = splitMarkdownTableRowRaw(rawRow, 2);
    expect(rawCells).toEqual(["Alpha", "`B\\|eta`"]);
    expect(splitMarkdownTableRow(rawRow, 2)).toEqual(["Alpha", "`B|eta`"]);

    const body = ["| Col1 | Col2 |", "| --- | --- |", rawRow].join("\n");
    const afterBacktick = replaceTableRowCells(
      body,
      2,
      rawCells,
      0,
      "Alpha`",
      true,
      true,
      { trim: true },
    );
    expect(afterBacktick.split("\n")[2]).toBe("| Alpha` | `B\\|eta` |");

    // Re-splitting after blur preserves both columns and raw escaping.
    const rawCellsAfterBlur = splitMarkdownTableRowRaw(
      afterBacktick.split("\n")[2]!,
      2,
    );
    expect(rawCellsAfterBlur).toEqual(["Alpha`", "`B\\|eta`"]);

    const afterReplace = replaceTableRowCells(
      afterBacktick,
      2,
      rawCellsAfterBlur,
      0,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(afterReplace.split("\n")[2]).toBe("| Gamma | `B\\|eta` |");

    // Even if input already contained an unescaped pipe inside inline code,
    // a lone backtick in cell 0 never steals the opening backtick of cell 1.
    expect(splitMarkdownTableRow("| Alpha` | `B|eta` |", 2)).toEqual([
      "Alpha`",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("|Alpha`|`B|eta`|", 2)).toEqual([
      "Alpha`",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("| Code | `foo|` bar |", 2)).toEqual([
      "Code",
      "`foo|` bar",
    ]);
  });

  it("Round 5 P2: keeps closed inline code spans followed by punctuation (`| `foo|`. | Beta |`) in a single cell", () => {
    expect(splitMarkdownTableRow("| `foo|`. | Beta |", 2)).toEqual([
      "`foo|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("| `foo|`. | Beta |")).toEqual([
      "`foo|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRowRaw("| `foo|`. | Beta |", 2)).toEqual([
      "`foo|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("|`foo|`.|Beta|", 2)).toEqual([
      "`foo|`.",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("| (`foo|`) | Beta |", 2)).toEqual([
      "(`foo|`)",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("| `foo|`. | `bar|baz` |", 2)).toEqual([
      "`foo|`.",
      "`bar|baz`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | text `B|eta` |", 2)).toEqual([
      "Alpha`",
      "text `B|eta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | `B|eta` | Gamma` |", 3)).toEqual([
      "Alpha`",
      "`B|eta`",
      "Gamma`",
    ]);

    const blocks = parseMarkdownBlocks(
      "| Col1 | Col2 |\n| --- | --- |\n| `foo|`. | Beta |",
    );
    const table = blocks.find(
      (b): b is MarkdownTableBlock => b.kind === "table",
    )!;
    expect(table.headers).toEqual(["Col1", "Col2"]);
    expect(table.rows).toEqual([["`foo|`.", "Beta"]]);
  });

  it("Round 6 P1: protects sibling code-span boundaries even when left cell starts with an unclosed backtick (`| `Alpha | `B|eta` |`)", () => {
    // Invariant 1: `| `Alpha | `B|eta` |` -> 2 cells (`Alpha, `B|eta`)
    expect(splitMarkdownTableRow("| `Alpha | `B|eta` |", 2)).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | `B|eta` |")).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRowRaw("| `Alpha | `B|eta` |", 2)).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("|`Alpha|`B|eta`|", 2)).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | `foo|`. |", 2)).toEqual([
      "`Alpha",
      "`foo|`.",
    ]);
    expect(splitMarkdownTableRow("| `foo|`bar | `c|d` |", 2)).toEqual([
      "`foo|`bar",
      "`c|d`",
    ]);

    const body1 = "| Col1 | Col2 |\n| --- | --- |\n| `Alpha | `B|eta` |";
    const rawCells1 = splitMarkdownTableRowRaw("| `Alpha | `B|eta` |", 2);
    const updated1 = replaceTableRowCells(
      body1,
      2,
      rawCells1,
      0,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(updated1.split("\n")[2]).toBe("| Gamma | `B|eta` |");

    // Invariant 2: `| `foo|`. | Beta |` -> 2 cells (`foo|`., Beta)
    expect(splitMarkdownTableRow("| `foo|`. | Beta |", 2)).toEqual([
      "`foo|`.",
      "Beta",
    ]);

    // Invariant 3: `| Alpha | `B\|eta` |` -> left cell backtick -> reopen -> Gamma preserves `B\|eta`
    const body3 = "| Col1 | Col2 |\n| --- | --- |\n| Alpha | `B\\|eta` |";
    const step3a = replaceTableRowCells(
      body3,
      2,
      splitMarkdownTableRowRaw("| Alpha | `B\\|eta` |", 2),
      0,
      "`Alpha",
      true,
      true,
      { trim: true },
    );
    expect(step3a.split("\n")[2]).toBe("| `Alpha | `B\\|eta` |");
    const step3b = replaceTableRowCells(
      step3a,
      2,
      splitMarkdownTableRowRaw(step3a.split("\n")[2]!, 2),
      0,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(step3b.split("\n")[2]).toBe("| Gamma | `B\\|eta` |");

    // Invariant 4: `| Alpha | `Beta` |` -> left cell backtick -> reopen -> Gamma preserves `Beta`
    const body4 = "| Col1 | Col2 |\n| --- | --- |\n| Alpha | `Beta` |";
    const step4a = replaceTableRowCells(
      body4,
      2,
      splitMarkdownTableRowRaw("| Alpha | `Beta` |", 2),
      0,
      "`Alpha",
      true,
      true,
      { trim: true },
    );
    expect(step4a.split("\n")[2]).toBe("| `Alpha | `Beta` |");
    const step4b = replaceTableRowCells(
      step4a,
      2,
      splitMarkdownTableRowRaw(step4a.split("\n")[2]!, 2),
      0,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(step4b.split("\n")[2]).toBe("| Gamma | `Beta` |");
  });

  it("Round 7 global DP solver: solves all 6 matrix invariants, nested/multi-span rows, and wide-row linear fallback cleanly", () => {
    // 1. Compact multi-span row: |`foo|`bar|(`c|d`)| -> ["`foo|`bar", "(`c|d`)"]
    expect(splitMarkdownTableRow("|`foo|`bar|(`c|d`)|", 2)).toEqual([
      "`foo|`bar",
      "(`c|d`)",
    ]);
    expect(splitMarkdownTableRow("|`foo|`bar|(`c|d`)|")).toEqual([
      "`foo|`bar",
      "(`c|d`)",
    ]);
    const compactBody = "| Col1 | Col2 |\n| --- | --- |\n|`foo|`bar|(`c|d`)|";
    const compactUpdated = replaceTableRowCells(
      compactBody,
      2,
      splitMarkdownTableRowRaw("|`foo|`bar|(`c|d`)|", 2),
      1,
      "Gamma",
      true,
      true,
      { trim: true },
    );
    expect(compactUpdated.split("\n")[2]).toBe("| `foo|`bar | Gamma |");

    // 2. Leading unclosed backtick next to piped code span: | `Alpha | `B|eta` |
    expect(splitMarkdownTableRow("| `Alpha | `B|eta` |", 2)).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | `B|eta` |")).toEqual([
      "`Alpha",
      "`B|eta`",
    ]);

    // 3. Closed piped code span followed by punctuation: | `foo|`. | Beta |
    expect(splitMarkdownTableRow("| `foo|`. | Beta |", 2)).toEqual([
      "`foo|`.",
      "Beta",
    ]);

    // 4. Escaped pipe inside sibling code span: | Alpha | `B\|eta` |
    expect(splitMarkdownTableRowRaw("| Alpha` | `B\\|eta` |", 2)).toEqual([
      "Alpha`",
      "`B\\|eta`",
    ]);

    // 5. Balanced sibling code span: | Alpha` | `Beta` |
    expect(splitMarkdownTableRow("| Alpha` | `Beta` |", 2)).toEqual([
      "Alpha`",
      "`Beta`",
    ]);
    expect(splitMarkdownTableRow("| Alpha` | `Beta` | Extra |", 2)).toEqual([
      "Alpha`",
      "`Beta`",
      "Extra",
    ]);

    // 6. Multi-backtick code spans (including nested single backticks)
    expect(splitMarkdownTableRow("| ``a|b`` | c |", 2)).toEqual([
      "``a|b``",
      "c",
    ]);
    expect(splitMarkdownTableRow("| ``a|b`` | c |")).toEqual(["``a|b``", "c"]);
    expect(splitMarkdownTableRow("| ``a`|`b`` | c |", 2)).toEqual([
      "``a`|`b``",
      "c",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | ``B|eta`` |", 2)).toEqual([
      "`Alpha",
      "``B|eta``",
    ]);

    // Multiple piped code spans inside one cell and odd-backtick tie-breaks
    expect(splitMarkdownTableRow("| `a|b` and `c|d` | Beta |", 2)).toEqual([
      "`a|b` and `c|d`",
      "Beta",
    ]);
    expect(splitMarkdownTableRow("| `foo|`. | Gamma` |", 2)).toEqual([
      "`foo|`.",
      "Gamma`",
    ]);
    expect(splitMarkdownTableRow("| `Alpha | (`B|eta`) |", 2)).toEqual([
      "`Alpha",
      "(`B|eta`)",
    ]);

    // Pathological >128-segment row triggers strict O(n) linear fallback safely
    const wideCells = Array.from({ length: 135 }, (_, idx) =>
      idx === 10 ? "`x|y`" : `c${idx}`,
    );
    const wideLine = `| ${wideCells.join(" | ")} |`;
    const parsedWide = splitMarkdownTableRow(wideLine, 135);
    expect(parsedWide).toHaveLength(135);
    expect(parsedWide[10]).toBe("`x|y`");
    expect(parsedWide[0]).toBe("c0");
    expect(parsedWide[134]).toBe("c134");
  });
});
