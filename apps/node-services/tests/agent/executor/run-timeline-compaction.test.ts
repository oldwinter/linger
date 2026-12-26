import { expect, it, vi } from "vitest";
import { RunTimeline } from "../../../src/agent/executor/run-timeline.js";

it.each(["codex", "claude", "antigravity"])(
  "uses only the main %s response for idle compaction while counting all usage",
  (runtimeType) => {
    const timeline = new RunTimeline(
      { log: vi.fn(), child: vi.fn() },
      "run",
      1,
      {
        runtimeType,
      },
    );
    const child = {
      type: "model.responded",
      agent: { id: "child", parentCallId: "task" },
      granularity: "item",
      startedAtUnixMs: 10,
      respondedAtUnixMs: 20,
      usage: { input: 8000, cacheRead: 0, cacheWrite: 0, output: 15 },
    } as const;
    timeline.observe(child);
    expect(timeline.lastContextTokens()).toBeUndefined();
    timeline.observe({
      type: "model.responded",
      granularity: "item",
      startedAtUnixMs: 30,
      respondedAtUnixMs: 40,
      usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 10 },
    });
    timeline.observe({ ...child, startedAtUnixMs: 50, respondedAtUnixMs: 60 });
    expect(timeline.lastContextTokens()).toBe(135);
    expect(timeline.takeFinalUsageUpdate()?.cumulativeUsage).toEqual({
      input: 16100,
      cacheRead: 20,
      cacheWrite: 5,
      output: 40,
    });
  },
);
