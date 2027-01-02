import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CollapsibleUserPrompt } from "./collapsible-user-prompt";

// Keep the measured fold chunk loading forever to observe the first paint.
vi.mock("./collapsible-user-prompt-body", () => new Promise(() => undefined));

const LONG_PROMPT = Array.from(
  { length: 9 },
  (_, index) => `Line ${index + 1}: keep the first paint folded.`,
).join("\n");

describe("CollapsibleUserPrompt first paint", () => {
  it("renders a long prompt pre-folded while the fold chunk loads", () => {
    const { container } = render(
      <CollapsibleUserPrompt plainText={LONG_PROMPT}>
        <div className="message-row-body">{LONG_PROMPT}</div>
      </CollapsibleUserPrompt>,
    );
    const viewport = container.querySelector('[data-clamped="true"]');
    expect(viewport).not.toBeNull();
    expect(viewport).toHaveClass("overflow-hidden");
    expect(viewport).not.toHaveAttribute("inert");
    expect(screen.getByText(/Line 1: keep the first paint folded\./)).toBe(
      container.querySelector(".message-row-body"),
    );
  });

  it("renders short prompts untouched", () => {
    const { container } = render(
      <CollapsibleUserPrompt plainText="Summarize today's commits.">
        <div className="message-row-body">Summarize today's commits.</div>
      </CollapsibleUserPrompt>,
    );
    expect(container.querySelector("[data-clamped]")).toBeNull();
  });
});
