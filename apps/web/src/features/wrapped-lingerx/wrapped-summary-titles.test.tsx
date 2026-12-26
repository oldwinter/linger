import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { buildSampleWrappedSummary } from "./wrapped-model";
import { Act5SummaryStage } from "./wrapped-stages-finale";

it("keeps full summary titles available until Privacy Blur is enabled", () => {
  const summary = buildSampleWrappedSummary(2026, "year");
  const agent = "ReleaseCoordinator" + "W".repeat(58);
  const room = "QuarterlyResearch" + "Q".repeat(70);
  const top = summary.crew.topAgents[0];
  const highlight = summary.crew.highlightRoom;
  if (!top || !highlight) throw new Error("Expected sample agent and room");

  top.name = agent;
  highlight.title = room;
  const props = { active: false, onSummaryRendererReady: vi.fn(), summary };
  const { rerender } = render(<Act5SummaryStage {...props} privacy={false} />);
  for (const name of [agent, room]) {
    expect(screen.getByTitle(name)).toHaveClass("truncate");
    expect(screen.getByText(name)).toBeInTheDocument();
  }

  rerender(<Act5SummaryStage {...props} privacy />);
  for (const name of [agent, room]) {
    expect(screen.queryByTitle(name)).toBeNull();
    expect(screen.queryByText(name)).toBeNull();
  }
});
