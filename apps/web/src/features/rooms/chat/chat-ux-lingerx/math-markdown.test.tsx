import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageMarkdown } from "../message-markdown";
import { containsMathSyntax } from "./math-detection";

describe("math-detection CommonMark sentinel", () => {
  it.each([
    "Plain message without any dollar sign",
    "This costs $5 and $10 respectively.",
    "Budget range is $5-$10 per seat.",
    "USD $20 and EUR $30 total.",
    "Price jumped from $1,200.50 to $3,400.00.",
    "Totals: $5 + $10 = $15",
    "Shell path $HOME/$USER and $PATH",
    "Inline code `$E = mc^2$` stays literal",
    "```tex\n$$\\int_0^\\infty e^{-x^2}\\,dx$$\n```",
    "```math\nE = mc^2\n```",
    "~~~\n$a + b = c$\n~~~",
    "    echo $$ && echo $$\n    echo $HOME",
    "\techo $$ && echo $$\n\techo $USER",
    "> ```sh\n> echo $$ && echo $$\n> echo $HOME\n> ```",
    "> > ~~~bash\n> > echo $a + $b = $$\n> > ~~~",
    ">     echo $$ && echo $$\n>     echo $HOME",
    "- Item\n\n  ```sh\n  echo $$ && echo $$\n  ```",
    "- ```sh\n  echo $$ && echo $$\n  ```",
    "Shell \\\n=====\n    echo $HOME && echo $$ && echo $$",
    "Shell heading\n-----\n    echo $HOME && echo $$",
    "- > ```sh\n  > echo $HOME\n  > echo $$ && echo $$\n  > ```",
    "> - ```sh\n>   echo $HOME\n>   echo $$ && echo $$\n>   ```",
    "1. > - > ~~~bash\n   >   > echo $HOME && echo $$\n   >   > ~~~",
    "`` foo `echo $HOME` bar",
    "`` foo `echo $$ && echo $$` bar",
    "```` prefix ``echo $$ && echo $$`` suffix",
    "Title ``\n=====\n``echo $$ && echo $$``",
    "# Title ``\n``echo $$ && echo $$``",
    "- item ``\n- ``echo $$ && echo $$``",
    "> quote ``\n\n``echo $$ && echo $$``",
    "> quote ``\n---\n``echo $$ && echo $$``",
    "> Type ``echo\n$$ && echo $$``",
    "> Type ``echo\n> $$ && echo $$\n> ok``",
    "> Type ``echo\n> $$\n> ok``",
    "> Type ``echo\n> $$\n> ok``\n\n```sh\necho $HOME\n```",
    "Intro\n$$\nno close\n\n```sh\necho $HOME\n```",
    "- Type ``echo\n$$ && echo $$``",
    "$$ see `$?` $$",
    "$$\nsee `$?`\n$$",
    "$$\nsee `$?`\n$$\n\n## Result",
    "$$\nsee `$?`\n$$\n\n## Result\n\n$$",
    "$$\n~~~\n$?\n~~~\n$$\n## Result\n$$",
    "$$\n## Sample\n~~~\n$?\n~~~\n$$\n## Result",
    "$$\nsee `$?`\n$$\nResult\n$$",
    '   echo "$HOME" && echo "$?"',
    "   echo '$HOME' && echo '$?'",
    "> - $$\n>   x\n>\n> $$",
    "1. Type `foo\n2. `echo $x$`",
    "Price $5 and $10, check `$?`",
    "Price $5 and $10, check ``echo $HOME``",
    "Cost $10, run `$?` and $",
    "foo$bar$",
    "| col `` | other |\n| --- | --- |\n| ``echo $$ && echo $$`` | ok |",
    "Escaped \\$x\\$ stays literal",
    "Unclosed $$\\int_0^\\infty",
    "Empty $$$$ and $   $",
  ])("does not falsely detect math in: %s", (input) => {
    expect(containsMathSyntax(input)).toBe(false);
  });

  it.each([
    "Energy is $E = mc^2$.",
    "Multi-symbol $\\alpha + \\beta = \\gamma$ inline",
    "CJK adjacent: \u3042$E = mc^2$\u3044",
    "Block math:\n\n$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$",
    "Single-line display $$a^2 + b^2 = c^2$$",
    "Mixed currency $5 and $10 with formula $E = mc^2$.",
    "1. First item\n\n    $E = mc^2$",
    "Title ``\n=====\n$x$\n``",
    "Title ``\n=====\n$x$\n``foo``",
    "Title ``\r=====\r$x$\r``",
    "1. Type `foo\n2. $x$ plus `bar",
    "\u53c2\u8003 https://example.com\uff0c\u7ed3\u679c\u4e3a$x$\u3002",
    '> - $$\n>   x\n>   $$\n>       echo "$HOME" && echo "$?"',
    '> - Item\n>\n>     $$\n>   x\n>   $$\n>       echo "$HOME" && echo "$?"',
    "- - > $$\n    > x\n    > $$",
    "$$\nsee `$?`\n$$\n\n## Result\n\n$$\nx\n$$",
    "$$\nsee `$?`\n\n## Result\n$$\nx\n$$",
    "$$\n~~~\n$?\n~~~\n$$\n## Result\n$$\nx\n$$",
    "$$\n## Sample\n~~~\n$?\n~~~\n$$\n## Result\n$$\nx\n$$",
    "$$\nsee `$?`\n\nResult\n$$\nx\n$$\nNext\n$$\ny\n$$",
    "$$\nsee `$?`\n$$\nResult\n$$\nx\n$$",
    "$$\na = 1\n\nb = 2\n$$",
    "What is $f'$?",
  ])("detects genuine math in: %s", (input) => {
    expect(containsMathSyntax(input)).toBe(true);
  });

  it("uses human parse rules (no GFM table splitting) for human messages", () => {
    expect(
      containsMathSyntax("| `a | $x$ | b` |\n| --- | --- | --- |", "human"),
    ).toBe(false);
  });

  it("detects adjacent display blocks and list-scoped display blocks without losing the second block", () => {
    expect(containsMathSyntax("$$\nx\n$$\n$$\ny\n$$")).toBe(true);
    expect(containsMathSyntax("$$\nx\n$$\nsee `$?`\n$$\ny\n$$")).toBe(true);
    expect(
      containsMathSyntax("- $$\n  a\n  $$\n\nResult\n$$\nb\n\nc\n$$"),
    ).toBe(true);
  });

  it('does not detect quoted shell "$-" as math closing "$HOME"', () => {
    expect(containsMathSyntax('echo "$HOME" && echo "$-"')).toBe(false);
    expect(containsMathSyntax('$$x$$\n   echo "$HOME" && echo "$-"')).toBe(
      true,
    );
  });

  it("scales linearly when scanning repeated display math blocks", () => {
    const measure = (n: number): number => {
      const input = "$$\nx\n$$\n\n".repeat(n);
      const start = performance.now();
      expect(containsMathSyntax(input)).toBe(true);
      return performance.now() - start;
    };
    measure(100);
    measure(1250);
    const t1250 = measure(1250);
    const t2500 = measure(2500);
    const t5000 = measure(5000);
    expect(t5000).toBeLessThan(2500);
    expect(t5000).toBeLessThan(t1250 * 8 + 750);
    expect(t5000).toBeLessThan(t2500 * 4 + 750);
  });
});

describe("MessageMarkdown offline lazy KaTeX rendering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not mount the lazy KaTeX renderer for plain text, currency-only, fenced math code, or cross-Setext backticks", () => {
    const samples = [
      "Starter plan is $5 and Pro plan is $10 (USD $20).",
      "    echo $$ && echo $$\n    echo $HOME",
      "> ```sh\n> echo $$ && echo $$\n> echo $HOME\n> ```",
      "```math\nE = mc^2\n```",
      "Shell \\\n=====\n    echo $HOME && echo $$ && echo $$",
      "- > ```sh\n  > echo $HOME\n  > echo $$ && echo $$\n  > ```",
      "`` foo `echo $HOME` bar `echo $$ && echo $$`",
      "Title ``\n=====\n``echo $$ && echo $$``",
      "> Type ``echo\n$$ && echo $$``",
      "> Type ``echo\n> $$ && echo $$\n> ok``",
      "> Type ``echo\n> $$\n> ok``",
      "> Type ``echo\n> $$\n> ok``\n\n```sh\necho $HOME\n```",
      "$$ see `$?` $$",
      "$$\nsee `$?`\n$$",
      "$$\nsee `$?`\n$$\n\n## Result\n\n$$",
      "$$\n~~~\n$?\n~~~\n$$\n## Result\n$$",
      "$$\n## Sample\n~~~\n$?\n~~~\n$$\n## Result",
      "$$\nsee `$?`\n$$\nResult\n$$",
      '   echo "$HOME" && echo "$?"',
      "1. Type `foo\n2. `echo $x$`",
      "Price $5 and $10, check `$?`",
      "foo$bar$",
    ];
    for (const body of samples) {
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      expect(container.querySelector('[data-math-rendered="true"]')).toBeNull();
      expect(container.querySelector(".katex")).toBeNull();
      unmount();
    }
  });

  it("renders a real formula after a Setext heading whose title ended with unmatched backticks (LF and lone CR)", async () => {
    for (const body of [
      "Title ``\n=====\n$x$\n``",
      "Title ``\r=====\r$x$\r``",
    ]) {
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );

      await waitFor(() =>
        expect(container.querySelector(".katex")).not.toBeNull(),
      );
      expect(container.querySelector("h1")).toHaveTextContent("Title ``");
      unmount();
    }
  });

  it("terminates standalone $$x$$ at flow level so following 4-space indented code keeps <pre><code>, Copy button, and exact $HOME/$? clipboard text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // 1. Single-line $$x$$ (with or without Intro paragraph / trailing tab) followed immediately by 4-space indented code with "$HOME" and "$?".
    for (const body of [
      '$$x$$\n    echo "$HOME" && echo "$?"',
      '$$x$$\t\n    echo "$HOME" && echo "$?"',
      'Intro\n$$x$$\n    echo "$HOME" && echo "$?"',
      'Intro\n$$x$$\t\n    echo "$HOME" && echo "$?"',
    ]) {
      writeText.mockClear();
      const quotedShell = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(
          quotedShell.container.querySelector(".katex-display"),
        ).not.toBeNull(),
      );
      expect(quotedShell.container.querySelector(".katex-error")).toBeNull();
      const quotedCode = quotedShell.container.querySelector("pre code");
      expect(quotedCode).not.toBeNull();
      expect(quotedCode?.textContent?.trim()).toBe('echo "$HOME" && echo "$?"');
      expect(quotedCode?.textContent).not.toContain("\\$");

      const quotedCopyBtn =
        quotedShell.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Copy code"]',
        );
      expect(quotedCopyBtn).not.toBeNull();
      fireEvent.click(quotedCopyBtn!);
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith('echo "$HOME" && echo "$?"'),
      );
      quotedShell.unmount();
    }

    // 2. Single-line $$x$$ followed immediately by 4-space indented `echo $HOME`.
    writeText.mockClear();
    const single = render(
      <MessageMarkdown authorKind="agent" body={"$$x$$\n    echo $HOME"} />,
    );
    await waitFor(() =>
      expect(single.container.querySelector(".katex-display")).not.toBeNull(),
    );
    const singleCode = single.container.querySelector("pre code");
    expect(singleCode).not.toBeNull();
    expect(singleCode?.textContent?.trim()).toBe("echo $HOME");
    expect(singleCode?.textContent).not.toContain("\\$HOME");
    const singleCopyBtn = single.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(singleCopyBtn).not.toBeNull();
    fireEvent.click(singleCopyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("echo $HOME"));
    single.unmount();

    // 3. Multiline display math followed immediately by 4-space indented code block with $HOME.
    writeText.mockClear();
    const multi = render(
      <MessageMarkdown authorKind="agent" body={"$$\nx\n$$\n    echo $HOME"} />,
    );
    await waitFor(() =>
      expect(multi.container.querySelector(".katex-display")).not.toBeNull(),
    );
    const code = multi.container.querySelector("pre code");
    expect(code?.textContent?.trim()).toBe("echo $HOME");
    expect(code?.textContent).not.toContain("\\$HOME");

    const copyBtn = multi.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("echo $HOME"));
  });

  it("rejects foo$bar$ and prevents $ from pairing across inline code spans like `$?` when real math is present", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Formula $x$ and Price $5 and $10, check `$?`.",
          "",
          "Identifier foo$bar$ stays literal while $y^2$ renders.",
          "",
          "Two inline double-dollar blocks $$a$$ and $$b$$ stay inline.",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex")).toHaveLength(4),
    );
    expect(container.querySelector(".katex-display")).toBeNull();

    const inlineCode = container.querySelector("code");
    expect(inlineCode?.textContent).toBe("$?");
    expect(container).toHaveTextContent("Price $5 and $10, check $?.");
    expect(container).toHaveTextContent("Identifier foo$bar$ stays literal");
  });

  it("preserves multiline blockquote inline code containing $$ and rejects $$ see `$?` $$ even when real math is present", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Real formula $x$:",
          "",
          "> Type ``echo",
          "> $$ && echo $$",
          "> ok``",
          "",
          "$$ see `$?` $$",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector(".katex-display")).toBeNull();

    const codes = Array.from(container.querySelectorAll("code")).map(
      (el) => el.textContent ?? "",
    );
    expect(
      codes.some(
        (text) =>
          text.includes("echo") &&
          text.includes("$$ && echo $$") &&
          text.includes("ok"),
      ),
    ).toBe(true);
    expect(codes).toContain("$?");
  });

  it("protects multiline blockquote inlineCode containing bare $$ and preserves following fenced code blocks", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Formula $x$:",
          "",
          "> Type ``echo",
          "> $$",
          "> ok``",
          "",
          "```sh",
          "echo $HOME",
          "```",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector(".katex-display")).toBeNull();

    const quoteCode =
      container.querySelector("blockquote code")?.textContent ?? "";
    expect(quoteCode).toContain("echo");
    expect(quoteCode).toContain("$$");
    expect(quoteCode).toContain("ok");

    const preCode = container.querySelector("pre code");
    expect(preCode?.textContent?.trim()).toBe("echo $HOME");
    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("echo $HOME"));
  });

  it("prevents an unclosed $$ from pairing with a later valid $$ block across protected blockquote/fenced code and keeps $$\\nsee `$?`\\n$$ literal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Intro",
          "$$",
          "no close",
          "",
          "> Type ``echo",
          "> $$",
          "> ok``",
          "",
          "```sh",
          "echo $HOME",
          "```",
          "",
          "$$",
          "see `$?`",
          "$$",
          "",
          "$$",
          "x",
          "$$",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();

    const quoteCode =
      container.querySelector("blockquote code")?.textContent ?? "";
    expect(quoteCode).toContain("echo");
    expect(quoteCode).toContain("$$");
    expect(quoteCode).toContain("ok");

    const allInlineCodes = Array.from(container.querySelectorAll("code")).map(
      (el) => el.textContent ?? "",
    );
    expect(allInlineCodes).toContain("$?");

    const preCode = container.querySelector("pre code");
    expect(preCode?.textContent?.trim()).toBe("echo $HOME");
    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("echo $HOME"));
  });

  it("matches relative list indent inside nested blockquote-list containers and preserves following indented code and Copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container, unmount } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "> - $$",
          ">   x",
          ">   $$",
          '>       echo "$HOME" && echo "$?"',
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");

    const nestedCode = container.querySelector("blockquote ul li pre code");
    expect(nestedCode).not.toBeNull();
    expect(nestedCode?.textContent?.trim()).toBe('echo "$HOME" && echo "$?"');
    expect(nestedCode?.textContent).not.toContain("\\$");

    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('echo "$HOME" && echo "$?"'),
    );
    unmount();

    // Also verify blockquote nested inside multi-level lists (`- - > $$`).
    const listQuote = render(
      <MessageMarkdown
        authorKind="agent"
        body={["- - > $$", "    > y", "    > $$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        listQuote.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(listQuote.container.querySelector(".katex-error")).toBeNull();
    expect(
      listQuote.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("y");
    listQuote.unmount();
  });

  it("never lets a rejected closing $$ hijack following headings or subsequent display math blocks", async () => {
    const cases = [
      ["$$", "see `$?`", "$$", "", "## Result", "", "$$", "x", "$$"].join("\n"),
      ["$$", "see `$?`", "$$", "## Result", "$$", "x", "$$"].join("\n"),
      [
        "> $$",
        "> see `$?`",
        "> $$",
        ">",
        "> ## Result",
        ">",
        "> $$",
        "> x",
        "> $$",
      ].join("\n"),
      [
        "> - $$",
        ">   see `$?`",
        ">   $$",
        ">",
        ">   ## Result",
        ">",
        ">   $$",
        ">   x",
        ">   $$",
      ].join("\n"),
    ];

    for (const body of cases) {
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );

      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelector(".katex-error")).toBeNull();

      const heading = container.querySelector("h2");
      expect(heading?.textContent).toBe("Result");

      const inlineCodes = Array.from(container.querySelectorAll("code")).map(
        (el) => el.textContent ?? "",
      );
      expect(inlineCodes).toContain("$?");

      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");
      unmount();
    }

    // Empty `$$\n$$` pair before a heading and real display math must also not hijack `## Result`.
    const emptyPair = render(
      <MessageMarkdown
        authorKind="agent"
        body={["$$", "$$", "", "## Result", "", "$$", "x", "$$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        emptyPair.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(emptyPair.container.querySelector(".katex-error")).toBeNull();
    expect(emptyPair.container.querySelector("h2")?.textContent).toBe("Result");
    expect(
      emptyPair.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    emptyPair.unmount();

    // Rejected closing `$$` must also not pair via inline mathText with later `$$y$$` in the same paragraph.
    const sameParagraph = render(
      <MessageMarkdown
        authorKind="agent"
        body={["$$", "see `$?`", "$$", "Same paragraph $$y$$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(sameParagraph.container.querySelectorAll(".katex")).toHaveLength(
        1,
      ),
    );
    expect(sameParagraph.container.querySelector(".katex-error")).toBeNull();
    expect(
      sameParagraph.container.querySelector(
        '.katex annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("y");
    expect(sameParagraph.container.querySelector("code")?.textContent).toBe(
      "$?",
    );
    sameParagraph.unmount();
  });

  it("separates active list container width from optional 0..3 opening-line indent spaces in nested blockquote-list continuations", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // Exact Round-9 Finding 1 repro: `>     $$` has `> ` (2) + list width (2) + 2 optional line-level spaces.
    const { container, unmount } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "> - Item",
          ">",
          ">     $$",
          ">   x",
          ">   $$",
          '>       echo "$HOME" && echo "$?"',
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");

    const preCode = container.querySelector("blockquote ul li pre code");
    expect(preCode).not.toBeNull();
    expect(preCode?.textContent?.trim()).toBe('echo "$HOME" && echo "$?"');
    expect(preCode?.textContent).not.toContain("\\$");

    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('echo "$HOME" && echo "$?"'),
    );
    unmount();

    // Two-level nested list continuation inside blockquote with 2 extra opening spaces.
    writeText.mockClear();
    const nested = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "> - Item",
          ">   - Sub",
          ">       $$",
          ">     y",
          ">     $$",
          '>         echo "$HOME"',
        ].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(nested.container.querySelectorAll(".katex-display")).toHaveLength(
        1,
      ),
    );
    expect(nested.container.querySelector(".katex-error")).toBeNull();
    expect(
      nested.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("y");
    expect(
      nested.container.querySelector("pre code")?.textContent?.trim(),
    ).toBe('echo "$HOME"');
    nested.unmount();

    // Tab continuation inside blockquote-list (`>\t$$`).
    const tabbed = render(
      <MessageMarkdown
        authorKind="agent"
        body={["> - Item", ">", ">\t$$", ">   z", ">   $$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(tabbed.container.querySelectorAll(".katex-display")).toHaveLength(
        1,
      ),
    );
    expect(tabbed.container.querySelector(".katex-error")).toBeNull();
    expect(
      tabbed.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("z");
    tabbed.unmount();

    // Inner blockquote with 2 optional spaces inside a blockquote-list continuation (`>     > $$`).
    const innerQuote = render(
      <MessageMarkdown
        authorKind="agent"
        body={["> - Item", ">", ">     > $$", ">   > w", ">   > $$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        innerQuote.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(innerQuote.container.querySelector(".katex-error")).toBeNull();
    expect(
      innerQuote.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("w");
    innerQuote.unmount();
  });

  it("handles blank-line/block-boundary unclosed $$ openers (Case 2A) and post-code-block closing $$ fences (Case 2B) cleanly", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // Case 2A (and variants): unclosed `$$` separated by blank line + block boundary must NOT reject the later real opener.
    const case2aVariants = [
      {
        body: ["$$", "see `$?`", "", "## Result", "$$", "x", "$$"].join("\n"),
        expectHeading: true,
      },
      {
        body: ["$$", "see `$?`", "## Result", "$$", "x", "$$"].join("\n"),
        expectHeading: true,
      },
      {
        body: ["$$", "see `$?`", "", "Result", "$$", "x", "$$"].join("\n"),
        expectHeading: false,
      },
      {
        body: ["$$", "see `$?`", "", "---", "$$", "x", "$$"].join("\n"),
        expectHeading: false,
      },
    ];

    for (const { body, expectHeading } of case2aVariants) {
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");
      expect(
        Array.from(container.querySelectorAll("code")).map(
          (el) => el.textContent ?? "",
        ),
      ).toContain("$?");
      if (expectHeading) {
        expect(container.querySelector("h2")?.textContent).toBe("Result");
      }
      unmount();
    }

    // Case 2B (and variants): closing `$$` right after a fenced code block must be rejected so it never swallows `## Result` or breaks `$$\nx\n$$`.
    const case2bVariants = [
      {
        body: [
          "$$",
          "~~~",
          "$?",
          "~~~",
          "$$",
          "## Result",
          "$$",
          "x",
          "$$",
        ].join("\n"),
        expectedCode: "$?",
        expectHeading: true,
      },
      {
        body: [
          "$$",
          "~~~",
          "# comment",
          "",
          "$$",
          "$?",
          "~~~",
          "$$",
          "## Result",
          "$$",
          "x",
          "$$",
        ].join("\n"),
        expectedCode: "# comment\n\n$$\n$?",
        expectHeading: true,
      },
      {
        body: ["$$", "~~~", "$?", "~~~", "$$", "Result:", "$$", "x", "$$"].join(
          "\n",
        ),
        expectedCode: "$?",
        expectHeading: false,
      },
      {
        body: [
          "> $$",
          "> ~~~",
          "> $?",
          "> ~~~",
          "> $$",
          "> ## Result",
          "> $$",
          "> x",
          "> $$",
        ].join("\n"),
        expectedCode: "$?",
        expectHeading: true,
      },
    ];

    for (const { body, expectedCode, expectHeading } of case2bVariants) {
      writeText.mockClear();
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");

      const preCode = container.querySelector("pre code");
      expect(preCode).not.toBeNull();
      expect(preCode?.textContent?.trim()).toBe(expectedCode);

      const copyBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy code"]',
      );
      expect(copyBtn).not.toBeNull();
      fireEvent.click(copyBtn!);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedCode));

      if (expectHeading) {
        expect(container.querySelector("h2")?.textContent).toBe("Result");
      } else {
        expect(container).toHaveTextContent("Result:");
      }
      unmount();
    }
  });

  it("matches maximum non-overlapping valid math pairs via 1-D Interval DP across headings, fenced code, tainted closers, and internal blank lines", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // 1. Round-10 P1-1: `## Sample` + fenced code inside rejected `$$...$$`, followed by `## Result` and valid `$$\nx\n$$`.
    const p1One = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "$$",
          "## Sample",
          "~~~",
          "$?",
          "~~~",
          "$$",
          "## Result",
          "$$",
          "x",
          "$$",
        ].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(p1One.container.querySelectorAll(".katex-display")).toHaveLength(
        1,
      ),
    );
    expect(p1One.container.querySelector(".katex-error")).toBeNull();
    expect(
      p1One.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    expect(
      Array.from(p1One.container.querySelectorAll("h2")).map(
        (h) => h.textContent,
      ),
    ).toEqual(["Sample", "Result"]);
    expect(p1One.container.querySelector("pre code")?.textContent?.trim()).toBe(
      "$?",
    );
    const p1Copy = p1One.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(p1Copy).not.toBeNull();
    fireEvent.click(p1Copy!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("$?"));
    p1One.unmount();

    // Also verify soft-tainted closer preference when `Result:` has no `##` heading.
    const p1OnePlain = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "$$",
          "## Sample",
          "~~~",
          "$?",
          "~~~",
          "$$",
          "Result:",
          "$$",
          "x",
          "$$",
        ].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        p1OnePlain.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(p1OnePlain.container.querySelector(".katex-error")).toBeNull();
    expect(
      p1OnePlain.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    expect(p1OnePlain.container.querySelector("h2")?.textContent).toBe(
      "Sample",
    );
    expect(p1OnePlain.container).toHaveTextContent("Result:");
    p1OnePlain.unmount();

    // 2. Round-10 P1-2: DP maximizes valid matched pairs (`{(x), (y)}` = 2 > `{(Next)}` = 1).
    const p1Two = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "$$",
          "see `$?`",
          "",
          "Result",
          "$$",
          "x",
          "$$",
          "Next",
          "$$",
          "y",
          "$$",
        ].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(p1Two.container.querySelectorAll(".katex-display")).toHaveLength(
        2,
      ),
    );
    expect(p1Two.container.querySelector(".katex-error")).toBeNull();
    expect(
      Array.from(
        p1Two.container.querySelectorAll(
          '.katex-display annotation[encoding="application/x-tex"]',
        ),
      ).map((el) => el.textContent),
    ).toEqual(["x", "y"]);
    expect(p1Two.container.querySelector("code")?.textContent).toBe("$?");
    expect(p1Two.container).toHaveTextContent("Result");
    expect(p1Two.container).toHaveTextContent("Next");
    p1Two.unmount();

    // 3. Tainted closer tie-break: `$$\nsee \`$?\`\n$$\nResult\n$$\nx\n$$` picks `(x)` over `(Result)`.
    const taintedTie = render(
      <MessageMarkdown
        authorKind="agent"
        body={["$$", "see `$?`", "$$", "Result", "$$", "x", "$$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        taintedTie.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(taintedTie.container.querySelector(".katex-error")).toBeNull();
    expect(
      taintedTie.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    expect(taintedTie.container.querySelector("code")?.textContent).toBe("$?");
    expect(taintedTie.container).toHaveTextContent("Result");
    taintedTie.unmount();

    // 4. Normal multiline display math with an internal blank line still renders cleanly.
    const internalBlank = render(
      <MessageMarkdown
        authorKind="agent"
        body={["$$", "a = 1", "", "b = 2", "$$"].join("\n")}
      />,
    );
    await waitFor(() =>
      expect(
        internalBlank.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(internalBlank.container.querySelector(".katex-error")).toBeNull();
    const blankTex =
      internalBlank.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent ?? "";
    expect(blankTex).toContain("a = 1");
    expect(blankTex).toContain("b = 2");
    internalBlank.unmount();
  });

  it('never lets quoted shell parameters like "$?" close "$HOME" in 3-space indented paragraphs while preserving Lagrange prime math like $f\'$?', async () => {
    // Round-10 P2 exact repro (3 leading spaces = paragraph, not 4-space code block).
    const doubleQuoted = render(
      <MessageMarkdown
        authorKind="agent"
        body={'$$x$$\n   echo "$HOME" && echo "$?"'}
      />,
    );
    await waitFor(() =>
      expect(
        doubleQuoted.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(doubleQuoted.container.querySelectorAll(".katex")).toHaveLength(1);
    expect(doubleQuoted.container.querySelector(".katex-error")).toBeNull();
    expect(doubleQuoted.container).toHaveTextContent(
      'echo "$HOME" && echo "$?"',
    );
    doubleQuoted.unmount();

    // Single-quoted shell variables stay literal too.
    const singleQuoted = render(
      <MessageMarkdown
        authorKind="agent"
        body={"$$x$$\n   echo '$HOME' && echo '$?'"}
      />,
    );
    await waitFor(() =>
      expect(
        singleQuoted.container.querySelectorAll(".katex-display"),
      ).toHaveLength(1),
    );
    expect(singleQuoted.container.querySelectorAll(".katex")).toHaveLength(1);
    expect(singleQuoted.container.querySelector(".katex-error")).toBeNull();
    expect(singleQuoted.container).toHaveTextContent(
      "echo '$HOME' && echo '$?'",
    );
    singleQuoted.unmount();

    // Legitimate Lagrange prime `$f'$?` and quoted `"$x$"` still render as KaTeX.
    const primeMath = render(
      <MessageMarkdown
        authorKind="agent"
        body={'What is $f\'$? Compare with "$x$".'}
      />,
    );
    await waitFor(() =>
      expect(primeMath.container.querySelectorAll(".katex")).toHaveLength(2),
    );
    expect(primeMath.container.querySelector(".katex-error")).toBeNull();
    primeMath.unmount();
  });

  it("matches authorKind parse plugins for agent CJK autolink boundary and human non-GFM tables", async () => {
    // 1. Agent message: CJK punctuation terminates bare URL so `$x$` renders.
    const agent = render(
      <MessageMarkdown
        authorKind="agent"
        body={
          "\u53c2\u8003 https://example.com\uff0c\u7ed3\u679c\u4e3a$x$\u3002"
        }
      />,
    );
    await waitFor(() =>
      expect(agent.container.querySelectorAll(".katex")).toHaveLength(1),
    );
    expect(agent.container.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com",
    );
    agent.unmount();

    // 2. Human message: GFM tables are disabled so inlineCode is not split and lazy math never loads.
    const human = render(
      <MessageMarkdown
        authorKind="human"
        body={"| `a | $x$ | b` |\n| --- | --- | --- |"}
      />,
    );
    expect(
      human.container.querySelector('[data-math-rendered="true"]'),
    ).toBeNull();
    expect(human.container.querySelector(".katex")).toBeNull();
    expect(human.container.querySelector("code")?.textContent).toBe(
      "a | $x$ | b",
    );
  });

  it("isolates ordered list items so unmatched backticks in item 1 do not suppress $x$ in item 2", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"1. Type `foo\n2. $x$ plus `bar"}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex")).toHaveLength(1),
    );
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container).toHaveTextContent("Type `foo");
  });

  it("keeps fenced ```math code blocks as ordinary copyable code blocks even when real $x$ math appears in the same message", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={["Inline $x$ stays math:", "", "```math", "E = mc^2", "```"].join(
          "\n",
        )}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    // Only `$x$` becomes KaTeX; the fenced ```math block remains a real `<pre><code>` block.
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
    expect(container.querySelector(".katex-display")).toBeNull();

    const code = container.querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code?.textContent?.trim()).toBe("E = mc^2");

    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("E = mc^2"));
  });

  it("never mutates $HOME or $$ inside Setext-adjacent indented code, list-nested blockquote fences, or inline code after unmatched backticks when mixed with real math", async () => {
    const body = [
      "Energy $E = mc^2$ and cost $5.",
      "",
      "Shell \\",
      "=====",
      "    echo $HOME && echo $$ && echo $$",
      "",
      "- > ```sh",
      "  > echo $HOME",
      "  > echo $$ && echo $$",
      "  > ```",
      "",
      "`` foo `echo $HOME` and [link](https://example.com/?a=$1&b=$2)",
    ].join("\n");

    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );

    const codeElements = Array.from(container.querySelectorAll("code"));
    const codeTexts = codeElements.map((el) => el.textContent ?? "");
    expect(
      codeTexts.some((text) =>
        text.includes("echo $HOME && echo $$ && echo $$"),
      ),
    ).toBe(true);
    expect(
      codeTexts.some(
        (text) =>
          text.includes("echo $HOME") && text.includes("echo $$ && echo $$"),
      ),
    ).toBe(true);
    expect(codeTexts.some((text) => text === "echo $HOME")).toBe(true);
    for (const text of codeTexts) {
      expect(text).not.toContain("\\$HOME");
      expect(text).not.toContain("\\$");
    }

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/?a=$1&b=$2");
    expect(container).toHaveTextContent("and cost $5.");
  });

  it("renders inline and block LaTeX equations with KaTeX while preserving nearby currency amounts and verbatim indented code", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Energy is $E = mc^2$, and tickets cost $5 and $10 (USD $20, $5-$10).",
          "",
          "    echo $HOME && echo $$",
          "",
          "$$",
          "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
          "$$",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(
        container.querySelectorAll(".katex").length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(container.querySelector(".katex-display")).not.toBeNull();
    const scope = container.querySelector('[data-math-rendered="true"]');
    expect(scope?.className).toContain("[&_.katex-display]:overflow-x-auto");
    expect(container).toHaveTextContent(
      "and tickets cost $5 and $10 (USD $20, $5-$10).",
    );
    const codeText = container.querySelector("pre code")?.textContent ?? "";
    expect(codeText).toContain("echo $HOME && echo $$");
    expect(codeText).not.toContain("\\$HOME");
  });

  it("renders standalone single-line $$...$$ (plain, quoted, and listed) as .katex-display while keeping mid-sentence $$...$$ inline", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Loss function:",
          "$$\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} y_i \\log \\hat{y}_i(\\theta) + (1-y_i)\\log(1-\\hat{y}_i(\\theta))$$",
          "End.",
          "",
          "> $$a^2 + b^2 = c^2$$",
          "",
          "- $$F = ma$$",
          "",
          "Inline $$p + q$$ here.",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(3),
    );
    expect(container.querySelectorAll(".katex")).toHaveLength(4);
    const scope = container.querySelector('[data-math-rendered="true"]');
    expect(scope?.className).toContain("[&_.katex-display]:overflow-x-auto");
  });

  it("degrades invalid LaTeX and macro-expansion DoS bombs gracefully without crashing", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Broken inline $\\nonexistentmacro{x}$ and block $$\\frac{1}{$$",
          "",
          "Macro bomb: $\\def\\x{\\x\\x}\\x$",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(
        container.querySelector('[data-math-rendered="true"]'),
      ).not.toBeNull(),
    );
    expect(container.querySelector(".katex-error")).not.toBeNull();
  });

  it("blocks unsafe KaTeX macros (trust: false) and raw HTML XSS alongside valid math", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Valid $x^2 + 1$",
          "Href $\\href{javascript:alert(1)}{click}$",
          "HtmlClass $\\htmlClass{evil-injected}{y}$",
          "<script>window.__xss = true</script>",
          '<img src="x" onerror="alert(1)" />',
        ].join("\n\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("[href]")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".evil-injected")).toBeNull();
    expect(container.innerHTML).not.toMatch(/\bhref\s*=/iu);
    expect(container.innerHTML).not.toContain("onerror");
  });

  it("renders both adjacent display blocks and both blocks separated by inline code (Round-11 P1-1)", async () => {
    for (const [body, expectedTex] of [
      ["$$\nx\n$$\n$$\ny\n$$", ["x", "y"]],
      ["$$\nx\n$$\nsee `$?`\n$$\ny\n$$", ["x", "y"]],
    ] as const) {
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(2),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(expectedTex);
      if (body.includes("`$?`")) {
        expect(container.querySelector("code")?.textContent).toBe("$?");
      }
      unmount();
    }
  });

  it("scopes list-item display math to its container and still renders the following root display block (Round-11 P1-2)", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"- $$\n  a\n  $$\n\nResult\n$$\nb\n\nc\n$$"}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(2),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    const texValues = Array.from(
      container.querySelectorAll(
        '.katex-display annotation[encoding="application/x-tex"]',
      ),
    ).map((el) => el.textContent ?? "");
    expect(texValues[0]).toBe("a");
    expect(texValues[1]).toContain("b");
    expect(texValues[1]).toContain("c");
    expect(container).toHaveTextContent("Result");
  });

  it('never lets quoted shell "$-" close "$HOME" while preserving real "$x$" math (Round-11 P2)', async () => {
    const flow = render(
      <MessageMarkdown
        authorKind="agent"
        body={'$$x$$\n   echo "$HOME" && echo "$-"'}
      />,
    );
    await waitFor(() =>
      expect(flow.container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(flow.container.querySelectorAll(".katex")).toHaveLength(1);
    expect(flow.container.querySelector(".katex-error")).toBeNull();
    expect(flow.container).toHaveTextContent('echo "$HOME" && echo "$-"');
    flow.unmount();

    const plain = render(
      <MessageMarkdown
        authorKind="agent"
        body={'$x$ and echo "$HOME" && echo "$-"'}
      />,
    );
    await waitFor(() =>
      expect(plain.container.querySelectorAll(".katex")).toHaveLength(1),
    );
    expect(plain.container.querySelector(".katex-error")).toBeNull();
    expect(
      plain.container.querySelector(
        '.katex annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    expect(plain.container).toHaveTextContent('echo "$HOME" && echo "$-"');
    plain.unmount();
  });

  it("keeps list-like arithmetic lines inside an open display block from stealing its indented closer (Round-12 P1-1)", async () => {
    const { container, unmount } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"$$\nx\n- y\n  $$\nResult\n$$\nz\n$$"}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(2),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    const texValues = Array.from(
      container.querySelectorAll(
        '.katex-display annotation[encoding="application/x-tex"]',
      ),
    ).map((el) => el.textContent ?? "");
    expect(texValues[0]).toContain("x");
    expect(texValues[0]).toContain("- y");
    expect(texValues[1]).toBe("z");
    expect(container).toHaveTextContent("Result");
    unmount();

    const listFirst = render(
      <MessageMarkdown
        authorKind="agent"
        body={"- $$\n  a\n  $$\n\nResult\n$$\nb\n\nc\n$$"}
      />,
    );
    await waitFor(() =>
      expect(
        listFirst.container.querySelectorAll(".katex-display"),
      ).toHaveLength(2),
    );
    expect(listFirst.container.querySelector(".katex-error")).toBeNull();
    listFirst.unmount();
  });

  it("shares one list-then-blockquote container identity between opener and continuation fences (Round-12 P1-2)", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"- > $$\n  > a\n  > $$\n  > $$\n  > b\n  > $$"}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(2),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      Array.from(
        container.querySelectorAll(
          '.katex-display annotation[encoding="application/x-tex"]',
        ),
      ).map((el) => el.textContent),
    ).toEqual(["a", "b"]);
  });

  it("does not let a rejected closer taint the next independent opener (Round-12 P2)", async () => {
    const { container, unmount } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"$$\nsee `$?`\n$$\n$$\nx\n$$"}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    expect(container.querySelector("code")?.textContent).toBe("$?");
    unmount();

    for (const body of [
      ["$$", "see `$?`", "$$", "Result", "$$", "x", "$$"].join("\n"),
      [
        "$$",
        "see `$?`",
        "",
        "Result",
        "$$",
        "x",
        "$$",
        "Next",
        "$$",
        "y",
        "$$",
      ].join("\n"),
      [
        "$$",
        "## Sample",
        "~~~",
        "$?",
        "~~~",
        "$$",
        "## Result",
        "$$",
        "x",
        "$$",
      ].join("\n"),
    ]) {
      const preserved = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(
          preserved.container.querySelectorAll(".katex-display").length,
        ).toBeGreaterThanOrEqual(1),
      );
      expect(preserved.container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          preserved.container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toContain("x");
      preserved.unmount();
    }
  });

  it.each([
    {
      body: [
        "$$",
        "see `$?`",
        "$$",
        "",
        "- $$",
        "  a",
        "  $$",
        "",
        "Result",
        "$$",
        "b",
        "",
        "c",
        "$$",
      ].join("\n"),
      name: "rejectedList",
      tex: ["a", "b\n\nc"],
    },
    {
      body: [
        "$$",
        "`x`",
        "$$",
        "",
        "- $$",
        "  a",
        "  $$",
        "Result",
        "$$",
        "b",
        "$$",
      ].join("\n"),
      name: "inline-nonblank",
      tex: ["a", "b"],
    },
    {
      body: ["$$", "see `$?`", "$$", "Result", "$$", "x", "- y", "  $$"].join(
        "\n",
      ),
      name: "rejectedone",
      tex: ["x\n- y"],
    },
    {
      body: [
        "$$",
        "see `$?`",
        "$$",
        "Result",
        "$$",
        "x",
        "- y",
        "  $$",
        "Result",
        "$$",
        "z",
        "$$",
      ].join("\n"),
      name: "rejectedtwo",
      tex: ["x\n- y", "z"],
    },
    {
      body: [
        "- > $$",
        "   > a",
        "   > $$",
        "   > $$",
        "   > b",
        "   > $$",
      ].join("\n"),
      name: "quote3",
      tex: ["a", "b"],
    },
  ])(
    "renders $name display math without errors (Round-13)",
    async ({ body, tex }) => {
      const { container } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(
          tex.length,
        ),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(tex);
    },
  );

  it.each([12, 20])(
    "renders deeply nested quote display math in linear time at depth %s (Round-14)",
    async (depth) => {
      const body = ["$$", "x", "$$"]
        .map((part) => "   > ".repeat(depth) + part)
        .join("\n");
      expect(
        containsMathSyntax(
          ["$$", "x", "$$"].map((part) => "   > ".repeat(2) + part).join("\n"),
        ),
      ).toBe(true);
      const start = performance.now();
      const detected = containsMathSyntax(body);
      const elapsed = performance.now() - start;
      expect(detected).toBe(true);
      expect(elapsed).toBeLessThan(50);

      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");
      unmount();
    },
  );

  it("keeps list-quote identity across blank quote lines and preserves the verbatim indented code block (Round-15)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={'- > a\n    >\n  > $$\n  > x\n    > $$\n  >     echo "$x$"'}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("x");
    const code = container.querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code?.textContent?.trim()).toBe('echo "$x$"');
    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('echo "$x$"'));
  });

  it.each([
    {
      body: '$$\n- y\n  $$\n  > $$\n> b\n> $$\n>     echo "$x$"',
      name: "confirmed-math-span",
      tex: ["- y", "b"],
    },
    {
      body: '- a\nb\n  > $$\n  > x\n    > $$\n  >     echo "$x$"',
      name: "lazy-continuation",
      tex: ["x"],
    },
  ])(
    "preserves container frames and verbatim code after $name (Round-16)",
    async ({ body, tex }) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(
          tex.length,
        ),
      );
      expect(container.querySelectorAll(".katex")).toHaveLength(tex.length);
      expect(container.querySelector(".katex-error")).toBeNull();
      const texValues = Array.from(
        container.querySelectorAll(
          '.katex-display annotation[encoding="application/x-tex"]',
        ),
      ).map((el) => el.textContent ?? "");
      tex.forEach((expected, index) => {
        if (expected.includes("\n")) {
          expect(texValues[index]).toContain(expected.split("\n")[0]);
          expect(texValues[index]).toContain(expected.split("\n")[1]);
        } else {
          expect(texValues[index]).toBe(expected);
        }
      });
      const code = container.querySelector("pre code");
      expect(code).not.toBeNull();
      expect(code?.textContent?.trim()).toBe('echo "$x$"');
      const copyBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy code"]',
      );
      expect(copyBtn).not.toBeNull();
      fireEvent.click(copyBtn!);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('echo "$x$"'));
      unmount();
    },
  );

  it.each([
    {
      body: '-\n  > $$\n  > x\n    > $$\n  >     echo "$x$"',
      name: "bare-dash",
    },
    {
      body: '1.\n   > $$\n   > x\n     > $$\n   >     echo "$x$"',
      name: "bare-ordered",
    },
    {
      body: '-     echo hi\n  > $$\n  > x\n    > $$\n  >     echo "$x$"',
      name: "overpadded",
    },
    {
      body: 'a\n2. b\n   > $$\n> x\n> $$\n>     echo "$x$"',
      name: "paragraph-continuation",
    },
    {
      body: 'a\n\n2. b\n   > $$\n   > x\n     > $$\n   >     echo "$x$"',
      name: "blank-line-ordered",
    },
  ])(
    "gates list discovery on real listItems rendering $name (Round-17)",
    async ({ body }) => {
      expect(containsMathSyntax(body)).toBe(true);
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelectorAll(".katex")).toHaveLength(1);
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");
      const codeTexts = Array.from(container.querySelectorAll("pre code")).map(
        (code) => code.textContent?.trim(),
      );
      expect(codeTexts).toContain('echo "$x$"');
      const copyBtns = container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Copy code"]',
      );
      const copyBtn = copyBtns[codeTexts.indexOf('echo "$x$"')] ?? copyBtns[0];
      expect(copyBtn).not.toBeNull();
      fireEvent.click(copyBtn!);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('echo "$x$"'));
      unmount();
    },
  );

  it("records live listItemPrefix widths after a math block so a following ordered list item parses as a list (Round-18)", async () => {
    const body = '$$a$$\n2. $$\n   x\n   $$\n       echo "$x$"';
    expect(containsMathSyntax(body)).toBe(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { container, unmount } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(2),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      Array.from(
        container.querySelectorAll(
          '.katex-display annotation[encoding="application/x-tex"]',
        ),
      ).map((el) => el.textContent),
    ).toEqual(["a", "x"]);
    const code = container.querySelector("pre code");
    expect(code?.textContent?.trim()).toBe('echo "$x$"');
    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy code"]',
    );
    expect(copyBtn).not.toBeNull();
    fireEvent.click(copyBtn!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('echo "$x$"'));
    unmount();
  });

  it("scans deeply nested list markers in linear time (Round-18 perf)", async () => {
    const body = "- ".repeat(200) + "$x$";
    expect(containsMathSyntax("- ".repeat(2) + "$x$")).toBe(true);
    const measureOnce = (): number => {
      const start = performance.now();
      expect(containsMathSyntax(body)).toBe(true);
      return performance.now() - start;
    };
    const elapsed = Math.min(measureOnce(), measureOnce());
    expect(elapsed).toBeLessThan(250);

    const { container, unmount } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    await waitFor(
      () => expect(container.querySelector(".katex")).not.toBeNull(),
      { timeout: 10_000 },
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    unmount();
  });

  it.each([
    {
      body: '-\t$$\n    x\n    $$\n        echo "$x$"',
      name: "tab-unordered",
    },
    {
      body: '1.\t$$\n    x\n    $$\n        echo "$x$"',
      name: "tab-ordered",
    },
    {
      body: '>\t-\t$$\n>\t    x\n>\t    $$\n>\t        echo "$x$"',
      name: "tab-nested",
    },
  ])(
    "uses tab-expanded list widths rendering $name (Round-19)",
    async ({ body }) => {
      expect(containsMathSyntax(body)).toBe(true);
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
      );
      expect(container.querySelectorAll(".katex")).toHaveLength(1);
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        container.querySelector(
          '.katex-display annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe("x");
      const code = container.querySelector("pre code");
      expect(code?.textContent?.trim()).toBe('echo "$x$"');
      const copyBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy code"]',
      );
      expect(copyBtn).not.toBeNull();
      fireEvent.click(copyBtn!);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('echo "$x$"'));
      unmount();
    },
  );

  it.each([
    {
      body: "- item\n\n$$\nx\n$$\n\n",
      name: "plain-list-repeat",
    },
    {
      body: "$$a$$\n2. $$\n   x\n   $$\n\n",
      name: "math-first-list-repeat",
    },
    {
      body: "$$\na\n$$\n2. $$\n   x\n   $$\n\n",
      name: "multiline-first-list-repeat",
    },
  ])("scales linearly for $name (Round-19 perf)", ({ body }) => {
    expect(containsMathSyntax(body.repeat(10))).toBe(true);
    const measure = (n: number): number => {
      const start = performance.now();
      expect(containsMathSyntax(body.repeat(n))).toBe(true);
      return performance.now() - start;
    };
    const t250 = measure(250);
    const t1000 = measure(1000);
    expect(t1000).toBeLessThan(2500);
    expect(t1000).toBeLessThan(t250 * 10 + 500);
  });

  it("does not crash on an empty suffix when a streaming update appends a trailing fence (Round-22)", async () => {
    const initial = "$$\na\n$$\n2. x";
    const appended = "$$\na\n$$\n2. x\n\n$$";
    expect(() => containsMathSyntax(appended)).not.toThrow();
    expect(containsMathSyntax(appended)).toBe(true);

    const cold = render(<MessageMarkdown authorKind="agent" body={appended} />);
    await waitFor(() =>
      expect(cold.container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(cold.container.querySelector(".katex-error")).toBeNull();
    expect(
      cold.container.querySelector(
        '.katex-display annotation[encoding="application/x-tex"]',
      )?.textContent,
    ).toBe("a");
    expect(cold.container.textContent).toContain("x");
    expect(cold.container.textContent).toContain("$$");
    cold.unmount();

    const view = render(<MessageMarkdown authorKind="agent" body={initial} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    view.rerender(<MessageMarkdown authorKind="agent" body={appended} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(view.container.querySelector(".katex-error")).toBeNull();
    view.rerender(
      <MessageMarkdown
        authorKind="agent"
        body={"$$\na\n$$\n2. x\n\n$$\nb\n$$"}
      />,
    );
    await waitFor(() =>
      expect(view.container.querySelectorAll(".katex-display")).toHaveLength(2),
    );
    expect(view.container.querySelector(".katex-error")).toBeNull();
    expect(
      Array.from(
        view.container.querySelectorAll(
          '.katex-display annotation[encoding="application/x-tex"]',
        ),
      ).map((el) => el.textContent),
    ).toEqual(["a", "b"]);
    view.unmount();
  });

  it.each(["agent", "human"] as const)(
    "confirms a post-display ordered list in fresh block context cold and streaming (%s, Round-23)",
    async (authorKind) => {
      const first = "$$\na\n$$\n2. $$\n   x\n   $$";
      const full = first + "\n   $$\n   y\n   $$";
      expect(containsMathSyntax(full, authorKind)).toBe(true);

      const cold = render(
        <MessageMarkdown authorKind={authorKind} body={full} />,
      );
      await waitFor(() =>
        expect(cold.container.querySelectorAll(".katex-display")).toHaveLength(
          3,
        ),
      );
      expect(cold.container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          cold.container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(["a", "x", "y"]);
      expect(cold.container.querySelectorAll("li")).toHaveLength(1);
      cold.unmount();

      const view = render(
        <MessageMarkdown authorKind={authorKind} body={first} />,
      );
      await waitFor(() =>
        expect(view.container.querySelectorAll(".katex-display")).toHaveLength(
          2,
        ),
      );
      view.rerender(<MessageMarkdown authorKind={authorKind} body={full} />);
      await waitFor(() =>
        expect(view.container.querySelectorAll(".katex-display")).toHaveLength(
          3,
        ),
      );
      expect(view.container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          view.container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(["a", "x", "y"]);
      expect(view.container.querySelectorAll("li")).toHaveLength(1);
      view.unmount();
    },
  );

  it("does not open a bogus list for an ordered marker in paragraph continuation (Round-23 negative control)", async () => {
    const body = 'a\n2. b\n   > $$\n> x\n> $$\n>     echo "$x$"';
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { container, unmount } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelectorAll("li")).toHaveLength(0);
    expect(container.querySelectorAll("ol")).toHaveLength(0);
    const code = container.querySelector("pre code");
    expect(code?.textContent?.trim()).toBe('echo "$x$"');
    unmount();
  });

  it.each(["agent", "human"] as const)(
    "confirms a nested post-display ordered list in parent-relative context cold and streaming (%s, Round-24)",
    async (authorKind) => {
      const nest = (s: string) => "10. " + s.replaceAll("\n", "\n    ");
      const first = nest("$$\na\n$$\n2. $$\n   x\n   $$");
      const full = nest("$$\na\n$$\n2. $$\n   x\n   $$\n   $$\n   y\n   $$");
      expect(containsMathSyntax(full, authorKind)).toBe(true);

      const cold = render(
        <MessageMarkdown authorKind={authorKind} body={full} />,
      );
      await waitFor(() =>
        expect(cold.container.querySelectorAll(".katex-display")).toHaveLength(
          3,
        ),
      );
      expect(cold.container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          cold.container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(["a", "x", "y"]);
      expect(cold.container.querySelectorAll("li")).toHaveLength(2);
      expect(cold.container.querySelectorAll("ol")).toHaveLength(2);
      cold.unmount();

      const view = render(
        <MessageMarkdown authorKind={authorKind} body={first} />,
      );
      await waitFor(() =>
        expect(view.container.querySelectorAll(".katex-display")).toHaveLength(
          2,
        ),
      );
      view.rerender(<MessageMarkdown authorKind={authorKind} body={full} />);
      await waitFor(() =>
        expect(view.container.querySelectorAll(".katex-display")).toHaveLength(
          3,
        ),
      );
      expect(view.container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          view.container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(["a", "x", "y"]);
      expect(view.container.querySelectorAll("li")).toHaveLength(2);
      view.unmount();
    },
  );

  it.each([
    {
      body: "10. $$\n    a\n    $$\n    2.\t$$\n        x\n        $$\n        $$\n        y\n        $$",
      liCount: 2,
      name: "nested-tab-ordered",
    },
    {
      body: ">\t$$\n>\ta\n>\t$$\n>\t2.\t$$\n>\t    x\n>\t    $$\n>\t    $$\n>\t    y\n>\t    $$",
      liCount: 1,
      name: "quote-tab-ordered",
    },
  ])(
    "preserves original visual tab columns for $name after display math (Round-24)",
    async ({ body, liCount }) => {
      expect(containsMathSyntax(body)).toBe(true);
      const { container, unmount } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      await waitFor(() =>
        expect(container.querySelectorAll(".katex-display")).toHaveLength(3),
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(
        Array.from(
          container.querySelectorAll(
            '.katex-display annotation[encoding="application/x-tex"]',
          ),
        ).map((el) => el.textContent),
      ).toEqual(["a", "x", "y"]);
      expect(container.querySelectorAll("li")).toHaveLength(liCount);
      unmount();
    },
  );
});
