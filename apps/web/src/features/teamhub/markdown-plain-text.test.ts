import { describe, expect, it } from "vitest";

import { markdownPlainText, stripMarkdownForTts } from "./markdown-plain-text";

describe("markdownPlainText", () => {
  it.each([
    [
      "## Conclusion\n\n**Fixed**, see [MR](https://example.com/1).",
      "Conclusion\n\nFixed, see MR.",
    ],
    [
      "> Quote *emphasis* and ~~deleted~~ and __bold__",
      "Quote emphasis and deleted and bold",
    ],
    ["- [x] Done\n- Todo\n1. Step one", "Done\nTodo\n1. Step one"],
    ["##6. Launch plan", "6. Launch plan"],
    ["Above\n\n---\n\nBelow", "Above\n\nBelow"],
    [
      "![Screenshot](a.png) <https://example.com>",
      "Screenshot https://example.com",
    ],
  ])("drops Markdown syntax from %j", (markdown, plain) => {
    expect(markdownPlainText(markdown)).toBe(plain);
  });

  it("drops web-search citation markers", () => {
    expect(
      markdownPlainText(
        "First source\u3002\uE200cite\uE202turn3search9\uE201 Second\uE200cite\uE202turn0search0\uE202turn0search3\uE201",
      ),
    ).toBe("First source\u3002 Second");
  });

  it("flattens tables into cells without pipes or delimiter rows", () => {
    expect(
      markdownPlainText(
        "| Item | Status |\n| --- | :-: |\n| **A** | Done |\n\nEnd",
      ),
    ).toBe("Item · Status\nA · Done\n\nEnd");
  });

  it("keeps code, escapes, identifiers and issue numbers literal", () => {
    expect(
      markdownPlainText("Run `**a**` and \\*stars\\* snake_case_name 2*3"),
    ).toBe("Run **a** and *stars* snake_case_name 2*3");
    expect(markdownPlainText("#1 top priority\n#tag")).toBe(
      "#1 top priority\n#tag",
    );
    expect(markdownPlainText("```ts\nconst a = **b**;\n```")).toBe(
      "const a = **b**;",
    );
  });

  it("strips emphasis and link syntax around inline code spans", () => {
    expect(
      markdownPlainText(
        "**`#2175` \u521a\u63a8\u5165\u65b0\u63d0\u4ea4**\uff0c~~\u5220\u9664 `old_fn()` \u8c03\u7528~~\uff0c__\u4fdd\u7559 `new_fn()` \u5165\u53e3__",
      ),
    ).toBe(
      "#2175 \u521a\u63a8\u5165\u65b0\u63d0\u4ea4\uff0c\u5220\u9664 old_fn() \u8c03\u7528\uff0c\u4fdd\u7559 new_fn() \u5165\u53e3",
    );
    expect(
      markdownPlainText(
        "*`one`* and **`two` `three`** and [`PR #2175`](https://example.com/pr/2175)",
      ),
    ).toBe("one and two three and PR #2175");
    expect(
      markdownPlainText("![`diagram`](https://example.com/image.png)"),
    ).toBe("diagram");
  });

  it("does not leave emphasis markers for multiple bold code spans on one line", () => {
    expect(
      markdownPlainText(
        "**\u76f4\u63a5\u8df3\u8fc7\u65e7 `#2175` \u5361**\uff0c\u5148\u6279 **`#2265`\uff08\u9501 B\uff09** \u4e0e **`#2277`\uff08\u9501 A\uff09**",
      ),
    ).toBe(
      "\u76f4\u63a5\u8df3\u8fc7\u65e7 #2175 \u5361\uff0c\u5148\u6279 #2265\uff08\u9501 B\uff09 \u4e0e #2277\uff08\u9501 A\uff09",
    );
  });

  it("keeps multi-backtick code contents literal", () => {
    expect(
      markdownPlainText(
        "Use ``a ` b`` and `**a** <a> https://example.com/x` safely",
      ),
    ).toBe("Use a ` b and **a** <a> https://example.com/x safely");
  });

  it("keeps private-use input characters literal while protecting code", () => {
    expect(markdownPlainText("before \uE002 and **`inside`** after")).toBe(
      "before \uE002 and inside after",
    );
  });

  it("does not pair emphasis across inline code spans", () => {
    expect(markdownPlainText("**A** (`x`) **B**")).toBe("A (x) B");
    expect(markdownPlainText("*A*`x`*B*")).toBe("AxB");
    expect(markdownPlainText("~~A~~`x`~~B~~")).toBe("AxB");
    expect(markdownPlainText("__A__`x`__B__")).toBe("AxB");
    expect(markdownPlainText("**A** and **B**")).toBe("A and B");
  });

  it("preserves long private-use input and remains linear with many code spans", () => {
    const input =
      "\uE000".repeat(12_000) +
      "\uE001".repeat(12_000) +
      "\uE002".repeat(12_000) +
      "`x`".repeat(4_000);
    const started = performance.now();
    const plain = markdownPlainText(input);
    const elapsed = performance.now() - started;

    expect(plain).toBe(
      "\uE000".repeat(12_000) +
        "\uE001".repeat(12_000) +
        "\uE002".repeat(12_000) +
        "x".repeat(4_000),
    );
    expect(elapsed).toBeLessThan(1_000);
  });

  it("returns empty string for null or undefined inputs (#999)", () => {
    expect(markdownPlainText(null)).toBe("");
    expect(markdownPlainText(undefined)).toBe("");
    expect(stripMarkdownForTts(null)).toBe("");
    expect(stripMarkdownForTts(undefined)).toBe("");
  });

  it("strips Point & Chat comment envelopes so sidebar previews never expose raw JSON metadata (#1101)", () => {
    const withBody =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"Chrome","windowTitle":"Docs","browserUrl":"https://secret.example/internal","label":"Submit"} -->\n\n@codex why is this disabled?';
    expect(markdownPlainText(withBody)).toBe("@codex why is this disabled?");
    expect(markdownPlainText(withBody)).not.toContain("lingerx:point-chat:v1");
    expect(markdownPlainText(withBody)).not.toContain("secret.example");

    const contextOnly =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"Chrome","label":"Submit"} -->\n\n';
    expect(markdownPlainText(contextOnly)).toBe("Chrome · Submit");
  });
});

describe("stripMarkdownForTts", () => {
  it("strips private-use citations, fenced code (closed and unclosed), tables, HTML, rules, and checkboxes", () => {
    const input = [
      "<!-- hidden comment -->",
      "## Release Summary",
      "> - [x] Verified **build** and _latency_\uE200cite\uE202turn0search1\uE201",
      "- [ ] Next item with <details><summary>note</summary><br/>detail</details>",
      "---",
      "| Metric | Value |",
      "| :--- | ---: |",
      "| Latency | 120ms |",
      "~~~bash",
      "echo ignored",
      "~~~",
      "Trailing code follows:",
      "```ts",
      "const unclosed = true;",
    ].join("\n");

    expect(stripMarkdownForTts(input)).toBe(
      "Release Summary Verified build and latency Next item with note detail Metric, Value. Latency, 120ms. Trailing code follows:",
    );
  });

  it("collapses bare URLs to hostnames without spelling query strings and preserves snake_case identifiers", () => {
    const input =
      "Review https://www.github.com/simplexai-labs/linger/pull/1062?tab=files#diff-1. Also check <https://docs.example.com/v2/guide?ref=top> and tts_auto_read_reply with foo__bar__baz and __bold__.";
    expect(stripMarkdownForTts(input)).toBe(
      "Review github.com. Also check docs.example.com and tts_auto_read_reply with foo__bar__baz and bold.",
    );
  });

  it("strips outer inline syntax while preserving code literals and snake_case", () => {
    const sample =
      "**`old_fn()`** and ~~`new_fn()`~~ with __`snake_case`__ and foo_`bar`_baz";
    expect(stripMarkdownForTts(sample)).toBe(
      "old_fn() and new_fn() with snake_case and foo_bar_baz",
    );
  });

  it("keeps code immediately after a collapsed URL", () => {
    expect(stripMarkdownForTts("See https://example.com/`foo` now")).toBe(
      "See example.comfoo now",
    );
    expect(stripMarkdownForTts("Run https://example.com/`old_fn()`.")).toBe(
      "Run example.comold_fn().",
    );
  });

  it("returns empty string for code-only messages", () => {
    expect(
      stripMarkdownForTts(
        "```ts\nexport const tts_auto_read_reply = true;\n```",
      ),
    ).toBe("");
    expect(stripMarkdownForTts("~~~\nonly fence\n~~~")).toBe("");
  });
});
