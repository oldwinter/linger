// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readReplyRhythm,
  rhythmStorageKey,
  writeReplyRhythm,
} from "../interface-mode/rhythm-preference";
import { analyzeConciseReply } from "./concise-reply-rhythm";
import { ConciseReplyCard } from "./concise-reply-card";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Simple Mode concise reply rhythm", () => {
  it("defaults to natural detailed reading per account and persists toggles cleanly", () => {
    expect(readReplyRhythm("acc-1")).toBe("detailed");
    writeReplyRhythm("acc-1", "concise");
    expect(localStorage.getItem(rhythmStorageKey("acc-1"))).toBe("concise");
    expect(readReplyRhythm("acc-1")).toBe("concise");
    expect(readReplyRhythm("acc-2")).toBe("detailed");
  });

  it("keeps short direct replies inline without unnecessary folding", () => {
    const result = analyzeConciseReply(
      "Shipped the fix. All 12 unit tests pass locally.",
    );
    expect(result.condensed).toBe(false);
    expect(result.visualCards).toHaveLength(0);
    expect(result.leadMarkdown).toContain("Shipped the fix.");
  });

  it("extracts short lead, diagram/table/code visual cards, folded details, and structural checklist chips", () => {
    const markdown = [
      "Migration is ready and verified locally.",
      "",
      "Here are the full benchmark numbers and architecture notes across all three environments so you can audit every step before rolling out.",
      "",
      "| Service | Latency | Status |",
      "| --- | --- | --- |",
      "| TeamHub | 12ms | OK |",
      "| Voice | 48ms | OK |",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Mic] --> B[Local ASR]",
      "  B --> C[Coach]",
      "```",
      "",
      "Next actions:",
      "- [ ] Review the canary metrics",
      "- [ ] Merge PR #1420 into main",
    ].join("\n");

    const structure = analyzeConciseReply(markdown);
    expect(structure.condensed).toBe(true);
    expect(structure.leadMarkdown).toBe(
      "Migration is ready and verified locally.",
    );
    expect(structure.visualCards.map((c) => c.kind)).toEqual([
      "table",
      "diagram",
    ]);
    expect(structure.actionChips.map((c) => c.label)).toEqual([
      "Review the canary metrics",
      "Merge PR #1420 into main",
    ]);
    expect(structure.detailSectionCount).toBeGreaterThanOrEqual(2);
  });

  it.each([false, true])(
    "constrains long CJK actions to the bubble when condensed is %s",
    (condensed) => {
      const label = "\u6838\u5bf9\u6e05\u5355".repeat(22);
      const body = [
        "Next steps",
        ...(condensed ? ["More detail. ".repeat(20)] : []),
        `- [ ] ${label}`,
      ].join("\n\n");
      const followUp = vi.fn();
      render(<ConciseReplyCard body={body} onQuickFollowUp={followUp} />);
      const card = screen.queryByTestId("concise-reply-card");
      if (condensed) expect(card).toHaveClass("min-w-0", "max-w-full");
      else expect(card).toBeNull();
      const chips = screen.getByTestId("concise-action-chips");
      expect(chips).toHaveClass("min-w-0", "max-w-full", "flex-wrap");
      const button = chips.querySelector("button")!;
      expect(button).toHaveClass("min-w-0", "max-w-full", "overflow-hidden");
      expect(button.querySelector("span.truncate")).toHaveClass("min-w-0");
      expect(button.textContent.length).toBeGreaterThan(50);
      fireEvent.click(button);
      expect(followUp).toHaveBeenCalledWith(button.textContent);
    },
  );

  it("renders folded cards, expands visual cards and full details, and fires action chip follow-up", () => {
    const onQuickFollowUp = vi.fn();
    const onSwitchToDetailed = vi.fn();
    const markdown = [
      "Done — the build passed cleanly.",
      "",
      "Here is the detailed breakdown across every workspace package along with timing diagnostics and cache hit rates for each target.",
      "",
      "| Package | Time |",
      "| --- | --- |",
      "| web | 4.2s |",
      "",
      "- [ ] Push the tag to origin",
    ].join("\n");

    render(
      <ConciseReplyCard
        body={markdown}
        onQuickFollowUp={onQuickFollowUp}
        onSwitchToDetailed={onSwitchToDetailed}
      />,
    );

    expect(screen.getByTestId("concise-reply-card")).toBeVisible();
    expect(screen.getByTestId("concise-reply-lead")).toHaveTextContent(
      "Done — the build passed cleanly.",
    );
    expect(screen.queryByText(/cache hit rates/i)).toBeNull();

    // Open the table card inline.
    const tableTrigger = screen.getByRole("button", { name: /Table card/i });
    fireEvent.click(tableTrigger);
    expect(screen.getByText("4.2s")).toBeVisible();

    // Click the structural action chip.
    fireEvent.click(
      screen.getByRole("button", { name: "Push the tag to origin" }),
    );
    expect(onQuickFollowUp).toHaveBeenCalledWith("Push the tag to origin");

    // Expand full reply, then switch to Detailed mode.
    fireEvent.click(screen.getByTestId("concise-expand-button"));
    expect(screen.getByTestId("concise-reply-expanded")).toBeVisible();
    expect(screen.getByText(/cache hit rates/i)).toBeVisible();

    fireEvent.click(screen.getByTestId("concise-switch-detailed"));
    expect(onSwitchToDetailed).toHaveBeenCalledTimes(1);
  });

  it("preserves clickable action chips in expanded full view, suppresses them while streaming, and aligns voice markers", () => {
    const onQuickFollowUp = vi.fn();
    const onSwitchToDetailed = vi.fn();
    const markdown = [
      "Build passed cleanly.",
      "",
      "Detailed diagnostic breakdown across every workspace package along with timing diagnostics and cache hit rates for each target.",
      "",
      "| Package | Time |",
      "| --- | --- |",
      "| web | 4.2s |",
      "",
      "- [ ] Push the release tag",
      "- [ ] Verify canary metrics",
    ].join("\n");

    const { rerender } = render(
      <ConciseReplyCard
        body={markdown}
        onQuickFollowUp={onQuickFollowUp}
        onSwitchToDetailed={onSwitchToDetailed}
      />,
    );

    const expandButton = screen.getByTestId("concise-expand-button");
    expect(expandButton).not.toHaveAttribute("data-voice-risk");

    const tableTrigger = screen.getByRole("button", { name: /Table card/i });
    expect(tableTrigger).not.toHaveAttribute("data-voice-risk");
    expect(tableTrigger).not.toHaveAttribute("data-voice-close");
    fireEvent.click(tableTrigger);
    expect(tableTrigger).toHaveAttribute("data-voice-close", "");

    const collapsedChips = screen.getByTestId("concise-action-chips");
    for (const button of collapsedChips.querySelectorAll("button")) {
      expect(button).not.toHaveAttribute("data-voice-risk");
    }

    fireEvent.click(expandButton);
    expect(screen.getByTestId("concise-reply-expanded")).toBeVisible();

    const expandedChips = screen.getByTestId("concise-action-chips");
    expect(expandedChips).toBeVisible();
    const firstExpandedChip = screen.getByRole("button", {
      name: "Push the release tag",
    });
    expect(firstExpandedChip).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(firstExpandedChip);
    expect(onQuickFollowUp).toHaveBeenCalledWith("Push the release tag");

    const collapseButton = screen.getByTestId("concise-collapse-button");
    expect(collapseButton).not.toHaveAttribute("data-voice-risk");
    expect(collapseButton).toHaveAttribute("data-voice-close", "");

    const switchDetailedButton = screen.getByTestId("concise-switch-detailed");
    expect(switchDetailedButton).not.toHaveAttribute("data-voice-risk");

    // Suppress action chips while streaming.
    rerender(
      <ConciseReplyCard
        body={markdown}
        onQuickFollowUp={onQuickFollowUp}
        onSwitchToDetailed={onSwitchToDetailed}
        streaming
      />,
    );
    expect(screen.queryByTestId("concise-action-chips")).toBeNull();
  });
});
