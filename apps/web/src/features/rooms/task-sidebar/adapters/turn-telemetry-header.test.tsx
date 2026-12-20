import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TeamHubUsageUpdatedEvent } from "@/features/teamhub/teamhub-types";

import {
  TurnTelemetryHeader,
  turnTelemetryFromUsageEvent,
} from "./turn-telemetry-header";

function makeUsageEvent(
  overrides: Partial<TeamHubUsageUpdatedEvent> = {},
): TeamHubUsageUpdatedEvent {
  return {
    type: "usage.updated",
    request_count: 2,
    tool_count: 3,
    tool_error_count: 1,
    tool_total_ms: 1_200,
    started_at_unix_ms: 1_700_000_000_500,
    first_item_at_unix_ms: 1_700_000_001_100,
    responded_at_unix_ms: 1_700_000_004_500,
    granularity: "delta",
    last_usage: {
      input: 1_800,
      cache_read: 9_200,
      cache_write: 400,
      output: 600,
      reasoning: 150,
    },
    cumulative_usage: {
      input: 3_000,
      cache_read: 16_000,
      cache_write: 1_000,
      output: 1_200,
      reasoning: 300,
    },
    steps: [
      {
        sequence: 1,
        granularity: "delta",
        started_at_unix_ms: 1_700_000_000_500,
        first_item_at_unix_ms: 1_700_000_001_100,
        responded_at_unix_ms: 1_700_000_002_200,
        usage: {
          input: 1_200,
          cache_read: 6_800,
          cache_write: 600,
          output: 600,
          reasoning: 150,
        },
      },
      {
        sequence: 2,
        granularity: "delta",
        started_at_unix_ms: 1_700_000_003_200,
        first_item_at_unix_ms: 1_700_000_003_500,
        responded_at_unix_ms: 1_700_000_004_500,
        usage: {
          input: 1_800,
          cache_read: 9_200,
          cache_write: 400,
          output: 600,
          reasoning: 150,
        },
      },
    ],
    final: true,
    ...overrides,
  };
}

describe("TurnTelemetryHeader phase waterfall & Pi KV diagnostics", () => {
  it("renders Queue/Prep, honest TTFT/First block/First item labels, Model decode, and Tool calls", () => {
    const runCreatedAt = new Date(1_700_000_000_000).toISOString();

    const deltaEvent = makeUsageEvent({ granularity: "delta" });
    const { rerender } = render(
      <TurnTelemetryHeader
        liveUsage={deltaEvent}
        runCreatedAt={runCreatedAt}
        telemetry={turnTelemetryFromUsageEvent(deltaEvent, { runCreatedAt })}
      />,
    );

    const waterfall = screen.getByTestId("turn-phase-waterfall");
    expect(waterfall).toHaveTextContent("Startup / Prep");
    expect(waterfall).toHaveTextContent("TTFT");
    expect(waterfall).toHaveTextContent("Model decode");
    expect(waterfall).toHaveTextContent("Tool calls");
    expect(screen.getByTestId("turn-telemetry-header")).toHaveTextContent(
      "21.2K tok",
    );
    expect(screen.getByTestId("turn-telemetry-header")).toHaveTextContent(
      "3 tools",
    );
    expect(screen.getByTestId("turn-telemetry-header")).toHaveTextContent(
      "1 failed",
    );

    const blockEvent = makeUsageEvent({ granularity: "block" });
    rerender(
      <TurnTelemetryHeader
        liveUsage={blockEvent}
        runCreatedAt={runCreatedAt}
        telemetry={turnTelemetryFromUsageEvent(blockEvent, { runCreatedAt })}
      />,
    );
    expect(screen.getByTestId("turn-phase-waterfall")).toHaveTextContent(
      "First block",
    );

    const itemEvent = makeUsageEvent({ granularity: "item" });
    rerender(
      <TurnTelemetryHeader
        liveUsage={itemEvent}
        runCreatedAt={runCreatedAt}
        telemetry={turnTelemetryFromUsageEvent(itemEvent, { runCreatedAt })}
      />,
    );
    expect(screen.getByTestId("turn-phase-waterfall")).toHaveTextContent(
      "First item",
    );
  });

  it("surfaces Pi KV eviction warning and healthy KV hit ratio badges", () => {
    const evictedEvent = makeUsageEvent({
      kv_hit_ratio: 0.14,
      kv_degraded_reason: "kv_cache_evicted",
    });
    const { rerender } = render(
      <TurnTelemetryHeader liveUsage={evictedEvent} />,
    );

    expect(screen.getByTestId("turn-kv-warning-badge")).toHaveTextContent(
      "KV evicted · 14%",
    );

    const healthyEvent = makeUsageEvent({
      kv_hit_ratio: 0.93,
      kv_degraded_reason: undefined,
    });
    rerender(<TurnTelemetryHeader liveUsage={healthyEvent} />);
    expect(screen.queryByTestId("turn-kv-warning-badge")).toBeNull();
    expect(screen.getByTestId("turn-kv-hit-badge")).toHaveTextContent("KV 93%");
  });
});
