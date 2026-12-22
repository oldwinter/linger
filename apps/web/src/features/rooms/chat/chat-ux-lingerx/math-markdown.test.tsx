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
    "> quote ``\n``echo $$ && echo $$``",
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
  ])("detects genuine math in: %s", (input) => {
    expect(containsMathSyntax(input)).toBe(true);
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

  it("renders a real formula after a Setext heading whose title ended with unmatched backticks", async () => {
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={"Title ``\n=====\n$x$\n``"} />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    expect(container.querySelector("h1")).toHaveTextContent("Title ``");
  });

  it("preserves exact display and clipboard copy text for $$x$$ or multiline display math followed by 4-space indented $HOME code", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // 1. Single-line $$x$$ followed immediately by 4-space line with $HOME.
    const single = render(
      <MessageMarkdown authorKind="agent" body={"$$x$$\n    echo $HOME"} />,
    );
    await waitFor(() =>
      expect(single.container.querySelector(".katex-display")).not.toBeNull(),
    );
    expect(single.container.textContent).toContain("echo $HOME");
    expect(single.container.textContent).not.toContain("\\$HOME");
    single.unmount();

    // 2. Multiline display math followed immediately by 4-space indented code block with $HOME.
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
});
