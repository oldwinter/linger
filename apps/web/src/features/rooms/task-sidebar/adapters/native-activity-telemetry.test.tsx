import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";

import { extractTurnTelemetry } from "./native-activity-records";
import { RuntimeTrajectoryView } from "./runtime-trajectory-view";

describe("native activity telemetry & trajectory milestones", () => {
  it("renders inline compaction milestones (collapsing consecutive records) and tool duration chips in RuntimeTrajectoryView", () => {
    const records: TeamHubMessageActivityRecord[] = [
      {
        category: "tool_call",
        native_type: "assistant.tool_use",
        ordinal: 0,
        redacted_fields: [],
        role: "assistant",
        timestamp: "2026-12-12T11:00:00.000Z",
        tool_call_id: "t1",
        tool_name: "Read",
        native_record: {
          type: "assistant",
          message: {
            role: "assistant",
            usage: {
              input_tokens: 1_500,
              cache_read_input_tokens: 8_500,
              cache_creation_input_tokens: 500,
              output_tokens: 300,
            },
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "Read",
                input: { file_path: "/repo/DESIGN.md" },
              },
            ],
          },
        },
      },
      {
        category: "tool_result",
        native_type: "user.tool_result",
        ordinal: 1,
        redacted_fields: [],
        role: "user",
        timestamp: "2026-12-12T11:00:00.085Z",
        tool_call_id: "t1",
        tool_name: "Read",
        native_record: {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: "# Town Design System",
              },
            ],
          },
        },
      },
      {
        category: "compaction",
        native_type: "system",
        ordinal: 2,
        redacted_fields: [],
        role: "system",
        timestamp: "2026-12-12T11:00:01.000Z",
        native_record: {
          type: "system",
          subtype: "compact_boundary",
          compactMetadata: { preTokens: 120_000 },
        },
      },
      {
        category: "compaction",
        native_type: "user",
        ordinal: 3,
        redacted_fields: [],
        role: "user",
        timestamp: "2026-12-12T11:00:01.100Z",
        native_record: {
          type: "user",
          isCompactSummary: true,
          message: { role: "user", content: "Summary of earlier messages" },
        },
      },
    ];

    const summary = extractTurnTelemetry(records);
    expect(summary.hasUsage).toBe(true);
    expect(summary.input).toBe(1_500);
    expect(summary.cacheRead).toBe(8_500);
    expect(summary.cacheWrite).toBe(500);
    expect(summary.output).toBe(300);
    expect(summary.compactionCount).toBe(1);
    expect(summary.toolTimings).toHaveLength(1);
    expect(summary.toolTimings[0]?.durationMs).toBe(85);

    render(<RuntimeTrajectoryView live={false} records={records} />);
    expect(screen.getByTestId("trajectory-tool-duration")).toHaveTextContent(
      "85ms",
    );
    const milestones = screen.getAllByTestId("trajectory-compaction-milestone");
    expect(milestones).toHaveLength(1);
    expect(milestones[0]).toHaveTextContent("Compacted context · 120K before");
  });
});
