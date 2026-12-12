import { describe, expect, it } from "vitest";

import {
  DEFAULT_MID_TURN_USAGE_THROTTLE_MS,
  RunTimeline,
  shouldCheckMidTurnUsage,
} from "../../../src/agent/executor/run-timeline.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";

function createTestLogger(): {
  logger: AgentLogger;
  entries: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }>;
} {
  const entries: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const logger: AgentLogger = {
    log(level, event, fields) {
      entries.push({ level, event, fields });
    },
    child() {
      return logger;
    },
  };
  return { entries, logger };
}

describe("RunTimeline turn metrics and Pi KV diagnostics", () => {
  it("aggregates multi-step turn timings, Pi KV cache degradation, and emits throttled mid-turn + final usage.updated snapshots", () => {
    const { logger } = createTestLogger();
    const timeline = new RunTimeline(logger, "run-1", 1, {
      midTurnThrottleMs: DEFAULT_MID_TURN_USAGE_THROTTLE_MS,
    });

    expect(timeline.takeMidTurnUsageUpdate(10_000)).toBeUndefined();

    const step1 = {
      type: "model.responded" as const,
      startedAtUnixMs: 10_000,
      firstItemAtUnixMs: 10_320,
      respondedAtUnixMs: 11_400,
      granularity: "delta" as const,
      model: "localmodels-lib-omlx-qwen/qwen3-32b",
      usage: { input: 400, cacheRead: 1600, cacheWrite: 0, output: 120 },
    };
    expect(shouldCheckMidTurnUsage(step1)).toBe(true);
    timeline.observe(step1);

    // First model response emits immediately.
    const firstEmit = timeline.takeMidTurnUsageUpdate(11_400);
    expect(firstEmit).toMatchObject({
      type: "usage.updated",
      granularity: "delta",
      requestCount: 1,
      lastUsage: { input: 400, cacheRead: 1600, cacheWrite: 0, output: 120 },
    });

    // Tool call within throttle window does not re-emit until throttle elapses.
    timeline.observe({
      type: "tool.called",
      callId: "tool-1",
      toolName: "bash",
      input: { command: "ls" },
      observedAtUnixMs: 11_450,
    });
    timeline.observe({
      type: "tool.returned",
      callId: "tool-1",
      toolName: "bash",
      output: "ok",
      isError: false,
      observedAtUnixMs: 11_950,
    });
    expect(timeline.takeMidTurnUsageUpdate(12_000)).toBeUndefined();

    // Second step before throttle still waits, until KV degradation bypasses throttle immediately.
    timeline.observe({
      type: "model.responded",
      startedAtUnixMs: 12_000,
      firstItemAtUnixMs: 12_500,
      respondedAtUnixMs: 13_000,
      granularity: "delta",
      model: "localmodels-lib-omlx-qwen/qwen3-32b",
      usage: { input: 2200, cacheRead: 300, cacheWrite: 0, output: 180 },
    });
    expect(timeline.takeMidTurnUsageUpdate(13_000)).toBeUndefined();

    const kvEvent = {
      type: "activity.started" as const,
      activityId: "act-kv-1",
      kind: "recovery" as const,
      title: "kv_cache_degraded",
      content: [
        {
          label: "KV Cache",
          format: "json" as const,
          content: JSON.stringify({
            kv_hit_ratio: 0.12,
            cumulative_kv_hit_ratio: 0.422222,
            kv_degraded_reason: "prefix_eviction",
          }),
        },
      ],
    };
    expect(shouldCheckMidTurnUsage(kvEvent)).toBe(true);
    timeline.observe(kvEvent);

    const kvEmit = timeline.takeMidTurnUsageUpdate(13_100);
    expect(kvEmit).toMatchObject({
      type: "usage.updated",
      requestCount: 2,
      toolCount: 1,
      toolErrorCount: 0,
      toolTotalMs: 500,
      kvHitRatio: 0.12,
      cumulativeKvHitRatio: 0.422222,
      kvDegradedReason: "prefix_eviction",
    });

    const finalEmit = timeline.takeFinalUsageUpdate();
    expect(finalEmit).toMatchObject({
      type: "usage.updated",
      final: true,
      startedAtUnixMs: 10_000,
      firstItemAtUnixMs: 10_320,
      respondedAtUnixMs: 13_000,
      requestCount: 2,
      toolCount: 1,
      toolErrorCount: 0,
      toolTotalMs: 500,
      kvHitRatio: 0.12,
      cumulativeKvHitRatio: 0.422222,
      kvDegradedReason: "prefix_eviction",
      lastUsage: { input: 2200, cacheRead: 300, cacheWrite: 0, output: 180 },
      cumulativeUsage: {
        input: 2600,
        cacheRead: 1900,
        cacheWrite: 0,
        output: 300,
      },
    });
    expect(finalEmit?.steps?.length).toBe(2);
    // Final emission is idempotent.
    expect(timeline.takeFinalUsageUpdate()).toBeUndefined();
  });

  it("caps retained turn steps at 32 while preserving cumulative usage totals", () => {
    const { logger } = createTestLogger();
    const timeline = new RunTimeline(logger, "run-cap", 1);
    for (let i = 0; i < 40; i++) {
      timeline.observe({
        type: "model.responded",
        startedAtUnixMs: 1_000 + i * 100,
        respondedAtUnixMs: 1_050 + i * 100,
        granularity: "block",
        usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 25 },
      });
    }
    const finalEmit = timeline.takeFinalUsageUpdate();
    expect(finalEmit?.requestCount).toBe(40);
    expect(finalEmit?.steps?.length).toBe(32);
    expect(finalEmit?.cumulativeUsage).toEqual({
      input: 4_000,
      cacheRead: 2_000,
      cacheWrite: 0,
      output: 1_000,
    });
  });
});
