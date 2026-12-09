import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type {
  ReadOnlyKnowledgeSource,
  ReadOnlyWikiLintWarning,
} from "./read-only-markdown-presentation";
import { WikiLintStrip } from "./wiki-lint-strip";

const sampleWarnings: ReadOnlyWikiLintWarning[] = [
  {
    id: "lint_high_1",
    claim: "Ships May 1 vs July 9",
    concern: "Two conflicting launch dates appear on this page",
    sourceRef: "projects/alpha.md:L18-27",
    sourceLine: 18,
    sourceEndLine: 27,
    severity: "high",
    checkedBy: "llama-3.3-8b (heterogeneous)",
  },
  {
    id: "lint_medium_2",
    claim: "Owner listed as both Alice and Bob",
    concern: "Summary and milestones assign different leads",
    sourceRef: "architecture-lessons.md:L9",
    sourceLine: 9,
    severity: "medium",
    checkedBy: "qwen3-14b (single-model fallback)",
  },
  {
    id: "lint_overflow_3",
    claim: "Third overflow warning",
    concern: "Must never render due to defensive cap",
    sourceRef: "projects/alpha.md:L40",
    sourceLine: 40,
    severity: "medium",
    checkedBy: "llama-3.3-8b (heterogeneous)",
  },
];

const sampleSources: Record<string, ReadOnlyKnowledgeSource> = {
  R1: {
    id: "R1",
    label: "Architecture Lessons",
    href: "architecture-lessons.md#L9",
    line: 9,
  },
};

describe("WikiLintStrip", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("defensively caps displayed warnings to <= 2 and supports collapse/expand", () => {
    render(
      <WikiLintStrip
        documentTitle="Alpha"
        pageResource="projects/alpha.md"
        sources={sampleSources}
        warnings={sampleWarnings}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Nightly Wiki Lint" }),
    ).toBeVisible();
    expect(screen.getByText("2 checks")).toBeVisible();
    expect(screen.getByText("Ships May 1 vs July 9")).toBeVisible();
    expect(
      screen.getByText("Owner listed as both Alice and Bob"),
    ).toBeVisible();
    expect(screen.queryByText("Third overflow warning")).toBeNull();
    expect(
      screen.getByText("Checked by llama-3.3-8b (heterogeneous)"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Hide checks" }));
    expect(screen.queryByText("Ships May 1 vs July 9")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show checks" }));
    expect(screen.getByText("Ships May 1 vs July 9")).toBeVisible();
  });

  it("jumps in-page for same-page resource references and resolves safe cross-page links while rejecting unsafe resolveLink URLs", () => {
    const onJumpToLine = vi.fn(() => true);
    const resolveLink = vi.fn((reference: string) => {
      if (reference.startsWith("architecture-lessons.md")) {
        return "/t/t1/documents/doc_lessons#L9";
      }
      return "javascript:alert(1)";
    });

    render(
      <WikiLintStrip
        documentTitle="Alpha"
        onJumpToLine={onJumpToLine}
        pageResource="projects/alpha.md"
        resolveLink={resolveLink}
        sources={sampleSources}
        warnings={sampleWarnings.slice(0, 2)}
      />,
    );

    // Same-page `projects/alpha.md:L18-27` jumps directly via onJumpToLine.
    const inPageJump = screen.getByRole("button", {
      name: /Jump to source.*projects\/alpha\.md:L18-27/u,
    });
    fireEvent.click(inPageJump);
    expect(onJumpToLine).toHaveBeenCalledWith(18, 27);

    // Cross-page safe link renders as an anchor with resolved href.
    const crossPageLink = screen.getByRole("link", {
      name: /Jump to source.*architecture-lessons\.md:L9/u,
    });
    expect(crossPageLink).toHaveAttribute(
      "href",
      "/t/t1/documents/doc_lessons#L9",
    );

    // Unsafe resolveLink output must never appear in any href or turn into a jump control.
    cleanup();
    render(
      <WikiLintStrip
        documentTitle="Alpha"
        onJumpToLine={onJumpToLine}
        resolveLink={() => "javascript:alert(1)"}
        sources={{}}
        warnings={[sampleWarnings[1]!]}
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Jump to source/u }),
    ).toBeNull();
  });

  it("persists dismissed warnings in localStorage and allows restoring them", () => {
    const { unmount } = render(
      <WikiLintStrip
        documentTitle="Alpha"
        sources={sampleSources}
        warnings={[sampleWarnings[0]!]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByText("All lint items dismissed")).toBeVisible();
    expect(screen.queryByText("Ships May 1 vs July 9")).toBeNull();

    // Remounting reads persisted dismissal from localStorage.
    unmount();
    render(
      <WikiLintStrip
        documentTitle="Alpha"
        sources={sampleSources}
        warnings={[sampleWarnings[0]!]}
      />,
    );
    expect(screen.getByText("All lint items dismissed")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Restore dismissed" }));
    expect(screen.getByText("Ships May 1 vs July 9")).toBeVisible();
  });

  it("invokes onRequestFix or copies a concise correction prompt cleanly without mutating files", async () => {
    const onRequestFix = vi.fn();
    render(
      <WikiLintStrip
        documentTitle="Alpha"
        onRequestFix={onRequestFix}
        sources={sampleSources}
        warnings={[sampleWarnings[0]!]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Request fix" }));
    await waitFor(() => {
      expect(onRequestFix).toHaveBeenCalledTimes(1);
    });
    expect(onRequestFix).toHaveBeenCalledWith(
      sampleWarnings[0],
      expect.stringContaining('Nightly Wiki Lint check on "Alpha"'),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Fix requested");

    cleanup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <WikiLintStrip
        documentTitle="Alpha"
        sources={sampleSources}
        warnings={[sampleWarnings[0]!]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Request fix" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Fix prompt copied");
  });

  it("renders governed zh-CN copy with zero exclamation marks", async () => {
    await setLanguage("zh-CN");
    render(
      <WikiLintStrip
        documentTitle="Alpha"
        pageResource="projects/alpha.md"
        onJumpToLine={() => true}
        sources={sampleSources}
        warnings={[sampleWarnings[0]!]}
      />,
    );

    expect(
      screen.getByRole("heading", { name: zhCN.wikiLint.title }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.wikiLint.requestFix }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.wikiLint.dismiss }),
    ).toBeVisible();
    expect(screen.getByText(zhCN.wikiLint.jumpToSource)).toBeVisible();

    for (const value of Object.values(zhCN.wikiLint)) {
      const texts = typeof value === "string" ? [value] : Object.values(value);
      for (const text of texts) {
        expect(text).not.toMatch(/[!\uFF01]/u);
      }
    }
  });
});
