import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MessageMarkdown } from "../message-markdown";
import { analyzeMathMarkdown, containsMathSyntax } from "./math-detection";

describe("math-detection currency and code safety", () => {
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
    "~~~\n$a + b = c$\n~~~",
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
  ])("detects genuine math in: %s", (input) => {
    expect(containsMathSyntax(input)).toBe(true);
  });

  it("escapes stray currency dollars while preserving real inline math in mixed prose", () => {
    const result = analyzeMathMarkdown(
      "Plan costs $5 and $10 (USD $20), while $E = mc^2$ holds.",
    );
    expect(result.hasMath).toBe(true);
    expect(result.preparedMarkdown).toBe(
      "Plan costs \\$5 and \\$10 (USD \\$20), while $E = mc^2$ holds.",
    );
  });
});

describe("MessageMarkdown offline lazy KaTeX rendering", () => {
  it("does not mount the lazy KaTeX renderer for plain text or currency-only messages", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body="Starter plan is $5 and Pro plan is $10 (USD $20)."
      />,
    );

    expect(container.querySelector('[data-math-rendered="true"]')).toBeNull();
    expect(container.querySelector(".katex")).toBeNull();
    expect(container).toHaveTextContent(
      "Starter plan is $5 and Pro plan is $10 (USD $20).",
    );
  });

  it("renders inline and block LaTeX equations with KaTeX while preserving nearby currency amounts", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={[
          "Energy is $E = mc^2$, and tickets cost $5 and $10.",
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
    expect(container).toHaveTextContent("and tickets cost $5 and $10.");
  });

  it("degrades invalid LaTeX gracefully without crashing", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"Broken inline $\\nonexistentmacro{x}$ and block $$\\frac{1}{$$"}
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
