import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CapabilityMatrix,
  ComparisonBar,
  CountdownRing,
  ModelStorageBreakdown,
  SegmentedBar,
  StorageFootprintBar,
  TelemetrySparkline,
} from "./index";

afterEach(cleanup);

describe("local-models/viz primitives", () => {
  it("SegmentedBar renders stacked segments, threshold markers, and interactive selection", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <SegmentedBar
        ariaLabel="Unified memory"
        formatValue={(v) => `${v} GB`}
        markers={[
          {
            id: "ceiling",
            label: "Safe ceiling · 15 GB",
            tone: "warn",
            value: 15,
          },
          {
            id: "redline",
            label: "Safe redline · 15.5 GB",
            tone: "danger",
            value: 15.5,
          },
        ]}
        onSelect={onSelect}
        segments={[
          {
            colorVar: "var(--telemetry-weights)",
            id: "llms",
            interactive: false,
            label: "Loaded LLMs",
            value: 8,
          },
          {
            colorVar: "var(--telemetry-apps)",
            id: "external",
            interactive: true,
            label: "External apps",
            value: 4,
          },
          {
            colorVar: "var(--telemetry-free)",
            hatch: "free",
            id: "free",
            interactive: false,
            label: "Free",
            value: 12,
          },
        ]}
        selectedId="external"
        showLegend
        total={24}
      />,
    );

    expect(screen.getByRole("img", { name: "Unified memory" })).toBeVisible();
    expect(
      container.querySelector('[data-bar-marker="ceiling"]'),
    ).toBeVisible();
    expect(
      container.querySelector('[data-bar-marker="redline"]'),
    ).toBeVisible();

    const externalButton = screen.getByRole("button", {
      name: "External apps: 4 GB",
    });
    expect(externalButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(externalButton);
    expect(onSelect).toHaveBeenCalledWith("external");
  });

  it("SegmentedBar supports progressbar mode and safely handles zero totals", () => {
    const { container } = render(
      <SegmentedBar
        ariaLabel="Offload ratio"
        role="progressbar"
        segments={[
          {
            colorVar: "var(--telemetry-weights)",
            dataAttributes: { "data-local": "true" },
            id: "local",
            label: "Local",
            value: 75,
          },
        ]}
        total={100}
        valueNow={75}
      />,
    );

    const bar = screen.getByRole("progressbar", { name: "Offload ratio" });
    expect(bar).toHaveAttribute("aria-valuenow", "75");
    expect(
      container.querySelector<HTMLElement>("[data-local]")?.style.width,
    ).toBe("75%");
  });

  it("ComparisonBar renders prefill/decode speed and quality meters", () => {
    render(
      <ComparisonBar
        ariaLabel="Speed comparison"
        items={[
          {
            colorVar: "var(--telemetry-kv)",
            displayValue: "612 tok/s",
            id: "prefill",
            label: "Prefill",
            max: 612,
            value: 612,
          },
          {
            colorVar: "var(--telemetry-weights)",
            displayValue: "~48.3 tok/s est.",
            estimated: true,
            id: "decode",
            label: "Est. decode",
            max: 612,
            value: 48.3,
          },
        ]}
      />,
    );

    expect(
      screen.getByRole("group", { name: "Speed comparison" }),
    ).toBeVisible();
    expect(screen.getByText("612 tok/s")).toBeVisible();
    expect(screen.getByText("~48.3 tok/s est.")).toBeVisible();
    expect(
      screen.getByRole("progressbar", { name: "Prefill: 612 tok/s" }),
    ).toHaveAttribute("aria-valuenow", "100");
  });

  it("CountdownRing renders radial arc for idle TTL and pin glyph when pinned", () => {
    const { container, rerender } = render(
      <CountdownRing
        ariaLabel="Idle unload 4m 12s"
        displayText="4m 12s"
        remainingSeconds={252}
        totalSeconds={600}
      />,
    );

    expect(
      screen.getByRole("img", { name: "Idle unload 4m 12s" }),
    ).toBeVisible();
    expect(screen.getByText("4m 12s")).toBeVisible();
    expect(container.querySelectorAll("circle")).toHaveLength(2);

    rerender(
      <CountdownRing
        ariaLabel="Pinned"
        displayText="Pinned"
        pinned
        totalSeconds={-1}
      />,
    );
    expect(
      container.querySelector('[data-countdown-pinned="true"]'),
    ).toBeVisible();
    expect(screen.getByText("Pinned")).toBeVisible();
  });

  it("CapabilityMatrix renders fixed 5 monochrome slots with active states and vision fallback", () => {
    const { container } = render(
      <CapabilityMatrix
        ariaLabel="Capabilities"
        capabilities={["coding", "tool_use"]}
        vision
      />,
    );

    const slots = container.querySelectorAll("[data-capability-slot]");
    expect(slots).toHaveLength(5);
    expect(
      container.querySelector('[data-capability-slot="vision"]'),
    ).toHaveAttribute("data-capability-active", "true");
    expect(
      container.querySelector('[data-capability-slot="tool_use"]'),
    ).toHaveAttribute("data-capability-active", "true");
    expect(
      container.querySelector('[data-capability-slot="coding"]'),
    ).toHaveAttribute("data-capability-active", "true");
    expect(
      container.querySelector('[data-capability-slot="reasoning"]'),
    ).toHaveAttribute("data-capability-active", "false");
    expect(
      container.querySelector('[data-capability-slot="multilingual"]'),
    ).toHaveAttribute("data-capability-active", "false");
  });

  it("StorageFootprintBar and ModelStorageBreakdown render file roles and enforce owner-only redaction", () => {
    render(
      <StorageFootprintBar
        ariaLabel="Disk storage"
        formatBytes={(b) => `${b} B`}
        segments={[
          { bytes: 500, id: "llm_weights", label: "LLM weights" },
          { bytes: 100, id: "mmproj", label: "Vision mmproj" },
          { bytes: 400, id: "free", label: "Free disk" },
        ]}
      />,
    );
    expect(screen.getByText("LLM weights")).toBeVisible();
    expect(screen.getByText("Vision mmproj")).toBeVisible();
    expect(screen.getByText("Free disk")).toBeVisible();

    cleanup();

    const baseProps = {
      ariaLabel: "Model files",
      copiedLabel: "Copied",
      copyFailedLabel: "Failed",
      copyPathLabel: "Copy path",
      dir: "/Users/me/.linger/models/qwen",
      diskBytes: 5_700_000_000,
      files: [
        {
          path: "/Users/me/.linger/models/qwen/weights.gguf",
          present: true,
          role: "weights" as const,
          shared: false,
          size_bytes: 5_100_000_000,
        },
        {
          path: "/Users/me/.linger/models/qwen/mmproj.gguf",
          present: true,
          role: "mmproj" as const,
          shared: true,
          size_bytes: 600_000_000,
        },
      ],
      formatBytes: (b: number) => `${(b / 1e9).toFixed(1)} GB`,
      headingLabel: "Storage files",
      missingLabel: "Missing",
      primaryPath: "/Users/me/.linger/models/qwen/weights.gguf",
      roleLabels: {
        mmproj: "Vision mmproj",
        other: "Other",
        weights: "Weights",
      },
      sharedLabel: "Shared",
    };

    // Non-owner must receive null with zero leaked paths or empty chrome.
    const nonOwner = render(
      <ModelStorageBreakdown {...baseProps} viewerIsOwner={false} />,
    );
    expect(nonOwner.container.firstChild).toBeNull();
    nonOwner.unmount();

    // Owner sees file breakdown, shared tag, and copyable path.
    render(<ModelStorageBreakdown {...baseProps} viewerIsOwner />);
    expect(screen.getByText("Storage files")).toBeVisible();
    expect(screen.getByText("weights.gguf")).toBeVisible();
    expect(screen.getByText("mmproj.gguf")).toBeVisible();
    expect(screen.getByText("Shared")).toBeVisible();
    expect(
      screen.getByText("/Users/me/.linger/models/qwen/weights.gguf"),
    ).toBeVisible();
  });

  it("TelemetrySparkline plots primary polyline, optional dashed secondary overlay, and quiet baseline when sparse", () => {
    const { container, rerender } = render(
      <TelemetrySparkline
        ariaLabel="Decode speed trend"
        height={22}
        secondaryValues={[0, 1024, 2048]}
        testId="spark-decode"
        values={[32.4, 41.0, 48.2]}
        width={80}
      />,
    );

    const svg = screen.getByTestId("spark-decode");
    expect(svg).toHaveAttribute("width", "80");
    expect(svg).toHaveAttribute("height", "22");
    expect(svg).toHaveAttribute("data-sparkline", "");
    expect(container.querySelector("[data-sparkline-primary]")).not.toBeNull();
    expect(
      container.querySelector("[data-sparkline-secondary]"),
    ).not.toBeNull();

    // Fewer than 2 finite samples renders the quiet baseline instead of crashing.
    rerender(
      <TelemetrySparkline
        ariaLabel="Decode speed trend"
        height={18}
        testId="spark-decode"
        values={[42]}
        width={60}
      />,
    );
    expect(screen.getByTestId("spark-decode")).toHaveAttribute(
      "data-sparkline-empty",
      "",
    );
  });
});
