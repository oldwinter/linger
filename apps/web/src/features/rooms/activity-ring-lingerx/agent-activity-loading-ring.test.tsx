// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  AgentActivityLoadingRing,
  type AgentActivityLoadingRingProps,
} from "./agent-activity-loading-ring";

function renderRing(props: AgentActivityLoadingRingProps = {}) {
  return render(
    <AgentActivityLoadingRing data-testid="activity-ring" {...props} />,
  );
}

describe("AgentActivityLoadingRing", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("transitions cleanly across thinking -> shell -> python -> thinking without remounting the spinning ring", () => {
    const { rerender } = renderRing({ activity: "thinking", size: "sidebar" });

    const root = screen.getByTestId("activity-ring");
    const spinnerSvg = root.querySelector("[data-activity-ring-spinner]");
    const shellGlyph = root.querySelector('[data-activity-ring-glyph="shell"]');
    const pythonGlyph = root.querySelector(
      '[data-activity-ring-glyph="python"]',
    );

    expect(root).toHaveAttribute("role", "status");
    expect(root).toHaveAttribute("data-activity-ring-state", "thinking");
    expect(root).toHaveAttribute("data-expanded", "false");
    expect(root).toHaveAttribute("aria-label", "Thinking\u2026");
    expect(root).toHaveAttribute("title", "Thinking\u2026");
    expect(root).not.toHaveAttribute("data-voice-risk");
    expect(spinnerSvg).not.toBeNull();
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");

    rerender(
      <AgentActivityLoadingRing
        activity="shell"
        data-testid="activity-ring"
        size="sidebar"
      />,
    );
    expect(root).toHaveAttribute("data-activity-ring-state", "shell");
    expect(root).toHaveAttribute("data-expanded", "true");
    expect(root).toHaveAttribute("aria-label", "Running command");
    expect(root).toHaveAttribute("title", "Running command");
    expect(shellGlyph).toHaveAttribute("data-visible", "true");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");
    // Critical continuity invariant: outer spinning SVG is the exact same DOM node.
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);

    rerender(
      <AgentActivityLoadingRing
        activity="python"
        data-testid="activity-ring"
        size="sidebar"
      />,
    );
    expect(root).toHaveAttribute("data-activity-ring-state", "python");
    expect(root).toHaveAttribute("data-expanded", "true");
    expect(root).toHaveAttribute("aria-label", "Running Python script");
    expect(root).toHaveAttribute("title", "Running Python script");
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "true");
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);

    rerender(
      <AgentActivityLoadingRing
        activity="thinking"
        data-testid="activity-ring"
        size="sidebar"
      />,
    );
    expect(root).toHaveAttribute("data-activity-ring-state", "thinking");
    expect(root).toHaveAttribute("data-expanded", "false");
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);
  });

  it("renders localized zh-CN copy without developer jargon", async () => {
    await setLanguage("zh-CN");
    const { rerender } = renderRing({ activity: "thinking" });
    const root = screen.getByTestId("activity-ring");

    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u601d\u8003\u2026",
    );

    rerender(
      <AgentActivityLoadingRing activity="shell" data-testid="activity-ring" />,
    );
    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u8fd0\u884c\u547d\u4ee4",
    );
    expect(root.getAttribute("aria-label")?.toLowerCase()).not.toContain(
      "bash",
    );

    rerender(
      <AgentActivityLoadingRing
        activity="python"
        data-testid="activity-ring"
      />,
    );
    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u8fd0\u884c Python \u811a\u672c",
    );
  });

  it("applies reduced-motion, uninterrupted spin, and dark/light Python Tailwind classes", () => {
    renderRing({ activity: "python", size: "sidebar" });

    const root = screen.getByTestId("activity-ring");
    const spinnerSvg = root.querySelector("[data-activity-ring-spinner]");
    const pythonGlyph = root.querySelector(
      '[data-activity-ring-glyph="python"]',
    );
    const pythonPaths = pythonGlyph?.querySelectorAll("path") ?? [];

    expect(spinnerSvg?.getAttribute("class")).toContain(
      "motion-safe:animate-[spin_0.96s_linear_infinite]",
    );
    expect(spinnerSvg?.getAttribute("class")).toContain(
      "motion-reduce:animate-none",
    );
    expect(pythonGlyph?.getAttribute("class")).toContain(
      "motion-reduce:blur-none",
    );
    expect(pythonGlyph?.getAttribute("class")).toContain(
      "motion-reduce:transition-opacity",
    );
    expect(pythonPaths).toHaveLength(2);
    expect(pythonPaths[0]?.getAttribute("class")).toContain("fill-[#3b82c4]");
    expect(pythonPaths[0]?.getAttribute("class")).toContain(
      "dark:fill-[#4b8bbe]",
    );
    expect(pythonPaths[1]?.getAttribute("class")).toContain("fill-[#e5a910]");
    expect(pythonPaths[1]?.getAttribute("class")).toContain(
      "dark:fill-[#ffd43b]",
    );
  });
});
