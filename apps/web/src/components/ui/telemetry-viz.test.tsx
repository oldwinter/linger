import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  ContextRingGauge,
  LatencyWaterfall,
  MicroSparkline,
  SegmentedBar,
  formatCompactTokens,
  formatDurationMs,
  hasValidExactContextOccupancy,
  isOverWindowContextUsage,
} from "./telemetry-viz";

describe("telemetry-viz primitives", () => {
  it("formats token counts and millisecond durations cleanly", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(850)).toBe("850");
    expect(formatCompactTokens(1_450)).toBe("1.4K");
    expect(formatCompactTokens(48_200)).toBe("48.2K");
    expect(formatCompactTokens(200_000)).toBe("200K");
    expect(formatCompactTokens(1_000_000)).toBe("1M");

    expect(formatDurationMs(42)).toBe("42ms");
    expect(formatDurationMs(1_840)).toBe("1.84s");
    expect(formatDurationMs(12_400)).toBe("12.4s");
    expect(formatDurationMs(134_000)).toBe("2m 14s");
  });

  it("renders ContextRingGauge states and semantic threshold tones", () => {
    const { container, rerender } = render(
      <ContextRingGauge ariaLabel="Context 24%" percent={24} state="exact" />,
    );
    let svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-state", "exact");
    expect(svg).toHaveAttribute("data-ring-tone", "normal");

    rerender(
      <ContextRingGauge ariaLabel="Context 72%" percent={72} state="exact" />,
    );
    svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-tone", "warn");

    rerender(
      <ContextRingGauge
        ariaLabel="Context approaching soft compaction"
        percent={58}
        state="exact"
        thresholdPct={62.5}
      />,
    );
    svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-tone", "warn");

    rerender(
      <ContextRingGauge ariaLabel="Context 91%" percent={91} state="exact" />,
    );
    svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-tone", "bad");

    rerender(
      <ContextRingGauge
        ariaLabel="Context unavailable"
        percent={null}
        state="unavailable"
      />,
    );
    svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-state", "unavailable");
    expect(svg.querySelector("circle")).toHaveAttribute(
      "stroke-dasharray",
      "2 2",
    );

    rerender(
      <ContextRingGauge
        ariaLabel="Context compacted"
        state="stale_post_compaction"
      />,
    );
    svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-ring-state", "stale_post_compaction");
    expect(svg.querySelectorAll("circle")).toHaveLength(2);
  });

  it("renders SegmentedBar with proportional widths, threshold marker, and legend", () => {
    const { container } = render(
      <SegmentedBar
        ariaLabel="Token breakdown"
        markers={[{ id: "compact", label: "Auto-compact 20K", value: 20_480 }]}
        segments={[
          {
            id: "cache",
            label: "Cache read",
            value: 12_000,
            color: "var(--telemetry-weights)",
            formattedValue: "12K",
          },
          {
            id: "input",
            label: "Uncached input",
            value: 4_000,
            color: "var(--telemetry-kv)",
            formattedValue: "4K",
          },
        ]}
        showLegend
        total={32_768}
      />,
    );

    expect(screen.getByRole("img", { name: "Token breakdown" })).toBeVisible();
    expect(
      container.querySelector('[data-segment-id="cache"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-segment-id="input"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-marker-id="compact"]'),
    ).toBeInTheDocument();
    expect(screen.getByText("Cache read")).toBeVisible();
    expect(screen.getByText("12K")).toBeVisible();
  });

  it("renders MicroSparkline only for >=2 values and includes threshold guide", () => {
    const { container, rerender } = render(<MicroSparkline values={[1000]} />);
    expect(container.querySelector("svg")).toBeNull();

    rerender(
      <MicroSparkline
        ariaLabel="Context growth"
        maxValue={32_768}
        thresholdValue={20_480}
        values={[4000, 9500, 16200]}
      />,
    );
    const svg = screen.getByRole("img", { name: "Context growth" });
    expect(svg.querySelector("polyline")).toBeInTheDocument();
    expect(svg.querySelector("path")).toBeInTheDocument();
    expect(svg.querySelector("line")).toBeInTheDocument();
  });

  it("renders LatencyWaterfall rows with duration labels and failure highlight", () => {
    render(
      <LatencyWaterfall
        ariaLabel="Tool timings"
        rows={[
          { id: "r1", label: "Read file", offsetMs: 0, durationMs: 45 },
          {
            id: "r2",
            label: "Bash",
            offsetMs: 60,
            durationMs: 1850,
            failed: true,
          },
        ]}
        totalMs={2000}
      />,
    );

    expect(screen.getByRole("list", { name: "Tool timings" })).toBeVisible();
    expect(screen.getByText("Read file")).toBeVisible();
    expect(screen.getByText("45ms")).toBeVisible();
    expect(screen.getByText("Bash")).toHaveClass("text-app-danger");
    expect(screen.getByText("1.85s")).toBeVisible();
  });

  it("rejects over-window cumulative usage while allowing binary-vs-decimal headroom", () => {
    expect(
      isOverWindowContextUsage(
        {
          input: 489_000,
          cache_read: 13_000_000,
          cache_write: 0,
          output: 47_400,
        },
        1_000_000,
      ),
    ).toBe(true);

    expect(
      isOverWindowContextUsage(
        {
          input: 48_576,
          cache_read: 1_000_000,
          cache_write: 0,
          output: 16_000,
        },
        1_000_000,
      ),
    ).toBe(false);

    expect(
      hasValidExactContextOccupancy({
        availability: "exact",
        context_window: 1_000_000,
        last_usage: {
          input: 489_000,
          cache_read: 13_000_000,
          cache_write: 0,
          output: 47_400,
        },
      }),
    ).toBe(false);

    expect(
      hasValidExactContextOccupancy({
        availability: "exact",
        context_window: 1_000_000,
        last_usage: {
          input: 4_168,
          cache_read: 318_398,
          cache_write: 0,
          output: 701,
        },
      }),
    ).toBe(true);
  });
});
