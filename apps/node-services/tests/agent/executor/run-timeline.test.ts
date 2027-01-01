import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { RunEvent } from "../../../src/agent/executor/provider.js";
import {
  DEFAULT_MID_TURN_USAGE_THROTTLE_MS,
  RunTimeline,
  shouldCheckMidTurnUsage,
} from "../../../src/agent/executor/run-timeline.js";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import type { TeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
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

  it("scrubs lastUsage for 2-request 6-tool Antigravity cumulative sample while preserving 1204K cumulativeUsage", () => {
    const { logger } = createTestLogger();
    const timeline = new RunTimeline(logger, "run-agy-2req-6tool", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "antigravity",
    });

    // Prompt 1: 3 tools run, then one legacy cumulative model.responded (400K).
    for (let i = 1; i <= 3; i++) {
      timeline.observe({
        type: "tool.called",
        callId: `p1-tool-${i}`,
        toolName: "read_file",
        input: {},
        observedAtUnixMs: 1_000 + i * 10,
      });
      timeline.observe({
        type: "tool.returned",
        callId: `p1-tool-${i}`,
        toolName: "read_file",
        output: "ok",
        isError: false,
        observedAtUnixMs: 1_005 + i * 10,
      });
    }
    timeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "gemini-4-neon",
      usage: { input: 20_000, cacheRead: 380_000, cacheWrite: 0, output: 0 },
    });

    const mid1 = timeline.takeMidTurnUsageUpdate(2_000);
    expect(mid1).toMatchObject({
      requestCount: 1,
      toolCount: 3,
      lastUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      cumulativeUsage: {
        input: 20_000,
        cacheRead: 380_000,
        cacheWrite: 0,
        output: 0,
      },
    });

    // Prompt 2: 3 more tools run, then one legacy cumulative model.responded (804K).
    for (let i = 1; i <= 3; i++) {
      timeline.observe({
        type: "tool.called",
        callId: `p2-tool-${i}`,
        toolName: "read_file",
        input: {},
        observedAtUnixMs: 3_000 + i * 10,
      });
    }
    for (let i = 1; i <= 3; i++) {
      timeline.observe({
        type: "tool.returned",
        callId: `p2-tool-${i}`,
        toolName: "read_file",
        output: "ok",
        isError: false,
        observedAtUnixMs: 3_100 + i * 10,
      });
    }
    timeline.observe({
      type: "model.responded",
      startedAtUnixMs: 3_000,
      respondedAtUnixMs: 5_000,
      granularity: "delta",
      model: "gemini-4-neon",
      usage: {
        input: 40_000,
        cacheRead: 760_000,
        cacheWrite: 0,
        output: 4_000,
      },
    });

    const mid2 = timeline.takeMidTurnUsageUpdate(5_000);
    const finalEmit = timeline.takeFinalUsageUpdate();
    for (const snapshot of [mid2, finalEmit]) {
      expect(snapshot).toMatchObject({
        type: "usage.updated",
        model: "gemini-4-neon",
        requestCount: 2,
        toolCount: 6,
        lastUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        cumulativeUsage: {
          input: 60_000,
          cacheRead: 1_140_000,
          cacheWrite: 0,
          output: 4_000,
        },
      });
    }
  });

  it("preserves legitimate single-step parallel multi-tool calls for non-ACP, transcript-verified ACP, and BYOR used-only", () => {
    const { logger } = createTestLogger();

    // 1. Non-ACP (Claude): 1 LLM response triggers 3 parallel tools, then 2nd response triggers 3 more.
    const claudeTimeline = new RunTimeline(logger, "run-claude-parallel", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "claude",
    });
    for (let i = 1; i <= 3; i++) {
      claudeTimeline.observe({
        type: "tool.called",
        callId: `c1-${i}`,
        toolName: "grep",
        input: {},
        observedAtUnixMs: 1_000,
      });
    }
    for (let i = 1; i <= 3; i++) {
      claudeTimeline.observe({
        type: "tool.returned",
        callId: `c1-${i}`,
        toolName: "grep",
        output: "ok",
        isError: false,
        observedAtUnixMs: 1_100,
      });
    }
    claudeTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 900,
      respondedAtUnixMs: 1_200,
      granularity: "block",
      model: "claude-sonnet-4-6",
      usage: {
        input: 10_000,
        cacheRead: 108_000,
        cacheWrite: 0,
        output: 2_000,
      },
    });
    expect(claudeTimeline.takeFinalUsageUpdate()).toMatchObject({
      requestCount: 1,
      toolCount: 3,
      lastUsage: {
        input: 10_000,
        cacheRead: 108_000,
        cacheWrite: 0,
        output: 2_000,
      },
    });

    // 2. Transcript-verified Antigravity single-step parallel multi-tool turn.
    const agyVerified = new RunTimeline(logger, "run-agy-verified", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "antigravity",
    });
    for (let i = 1; i <= 3; i++) {
      agyVerified.observe({
        type: "tool.called",
        callId: `a1-${i}`,
        toolName: "grep",
        input: {},
        observedAtUnixMs: 2_000,
      });
    }
    for (let i = 1; i <= 3; i++) {
      agyVerified.observe({
        type: "tool.returned",
        callId: `a1-${i}`,
        toolName: "grep",
        output: "ok",
        isError: false,
        observedAtUnixMs: 2_100,
      });
    }
    agyVerified.observe({
      type: "model.responded",
      startedAtUnixMs: 1_900,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "gemini-4-neon",
      messageId: "transcript-step-1",
      usage: { input: 10_000, cacheRead: 88_000, cacheWrite: 0, output: 2_000 },
    });
    agyVerified.observe({
      type: "model.responded",
      startedAtUnixMs: 2_100,
      respondedAtUnixMs: 2_300,
      granularity: "delta",
      model: "gemini-4-neon",
      messageId: "transcript-step-2",
      usage: {
        input: 12_000,
        cacheRead: 106_000,
        cacheWrite: 0,
        output: 2_000,
      },
    });
    expect(agyVerified.takeFinalUsageUpdate()).toMatchObject({
      requestCount: 2,
      toolCount: 3,
      lastUsage: {
        input: 12_000,
        cacheRead: 106_000,
        cacheWrite: 0,
        output: 2_000,
      },
    });

    // 3. BYOR usage_update.used single-step reading with 4 tools.
    const byorUsed = new RunTimeline(logger, "run-byor-used", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "gemini",
    });
    for (let i = 1; i <= 4; i++) {
      byorUsed.observe({
        type: "tool.called",
        callId: `b-${i}`,
        toolName: "search",
        input: {},
        observedAtUnixMs: 3_000 + i * 10,
      });
      byorUsed.observe({
        type: "tool.returned",
        callId: `b-${i}`,
        toolName: "search",
        output: "ok",
        isError: false,
        observedAtUnixMs: 3_005 + i * 10,
      });
    }
    byorUsed.observe({
      type: "model.responded",
      startedAtUnixMs: 3_000,
      respondedAtUnixMs: 3_200,
      granularity: "delta",
      model: "gemini-2.5-pro",
      usage: { input: 180_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    expect(byorUsed.takeFinalUsageUpdate()).toMatchObject({
      requestCount: 1,
      toolCount: 4,
      lastUsage: { input: 180_000, cacheRead: 0, cacheWrite: 0, output: 0 },
      lastUsageSource: "context_used",
    });
  });

  it("produces exact wire usage.updated JSON matching shared cross-layer single-step vectors", async () => {
    interface SharedVector {
      readonly id: string;
      readonly runtimeType: string;
      readonly events: readonly RunEvent[];
      readonly wireUsageUpdated: Record<string, unknown>;
    }
    const fixturePath = fileURLToPath(
      new URL(
        "../../../../../contracts/fixtures/context-occupancy-single-step-vectors.json",
        import.meta.url,
      ),
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      readonly vectors: readonly SharedVector[];
    };
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(3);

    for (const vector of fixture.vectors) {
      const { logger } = createTestLogger();
      const timeline = new RunTimeline(logger, `run-${vector.id}`, 1, {
        midTurnThrottleMs: 0,
        runtimeType: vector.runtimeType,
      });
      for (const event of vector.events) {
        timeline.observe(event);
      }
      const finalUpdate = timeline.takeFinalUsageUpdate();
      expect(finalUpdate, `finalUpdate for ${vector.id}`).toBeDefined();

      const offered: unknown[] = [];
      const client = {
        openStatus: vi.fn(async () => ({ opened: true })),
        offerPresentationEvents: vi.fn(
          async (batch: { readonly events: readonly { event: unknown }[] }) => {
            for (const item of batch.events) {
              offered.push(item.event);
            }
          },
        ),
      } as unknown as TeamHubRuntimeStateClient;

      const publisher = createRuntimeStatusPublisher({ client });
      const session = await publisher.open({
        executionId: `run-${vector.id}`,
        ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
        epoch: "epoch-test",
        sourceInboxIds: ["room:room-1"],
      });
      await session.publish([finalUpdate!]);

      const serializedUsage = offered.find(
        (ev): ev is Record<string, unknown> =>
          typeof ev === "object" &&
          ev !== null &&
          (ev as { type?: unknown }).type === "usage.updated",
      );
      expect(serializedUsage, `wire usage.updated for ${vector.id}`).toEqual(
        vector.wireUsageUpdated,
      );
    }
  });

  it("aggregates honest decodeMs, tokensPerSecond, engine, isLocal, and cache hit ratio across local llama.cpp, multi-step delta, and whole-item runners", () => {
    const { logger } = createTestLogger();

    // 1. Single-step local llama.cpp with native engine timings and KV hit ratio.
    const localTimeline = new RunTimeline(logger, "run-llama-single", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    localTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_400,
      respondedAtUnixMs: 4_200,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      promptMs: 380,
      decodeMs: 3287.04,
      tokensPerSecond: 86.4,
      kvHitRatio: 0.82,
      cumulativeKvHitRatio: 0.82,
      usage: { input: 180, cacheRead: 820, cacheWrite: 0, output: 284 },
    });
    expect(localTimeline.takeFinalUsageUpdate()).toMatchObject({
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      isLocal: true,
      granularity: "delta",
      promptMs: 380,
      decodeMs: 3287,
      tokensPerSecond: 86.4,
      kvHitRatio: 0.82,
      cumulativeKvHitRatio: 0.82,
      requestCount: 1,
      toolCount: 0,
      steps: [
        {
          sequence: 1,
          engine: "llama.cpp",
          promptMs: 380,
          decodeMs: 3287,
          tokensPerSecond: 86.4,
        },
      ],
    });

    // 2. Multi-step cloud delta run with tools: computes token-weighted tok/s
    //    and derives cache hit ratio from cache_read / (input + cache_read + cache_write).
    const multiTimeline = new RunTimeline(logger, "run-cloud-multi", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "claude",
    });
    multiTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 10_000,
      firstItemAtUnixMs: 10_500,
      respondedAtUnixMs: 12_500, // 2000ms decode, 100 output -> 50 tok/s
      granularity: "delta",
      model: "claude-sonnet-4",
      engine: "claude",
      usage: { input: 200, cacheRead: 600, cacheWrite: 200, output: 100 },
    });
    multiTimeline.observe({
      type: "tool.called",
      callId: "t1",
      toolName: "read_file",
      input: {},
      observedAtUnixMs: 12_600,
    });
    multiTimeline.observe({
      type: "tool.returned",
      callId: "t1",
      toolName: "read_file",
      output: "ok",
      isError: false,
      observedAtUnixMs: 13_000,
    });
    multiTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 13_100,
      firstItemAtUnixMs: 13_400,
      respondedAtUnixMs: 16_400, // 3000ms decode, 200 output -> 66.67 tok/s
      granularity: "delta",
      model: "claude-sonnet-4",
      engine: "claude",
      usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 200 },
    });
    // Weighted aggregate: (100 + 200) / ((2000 + 3000) / 1000) = 60 tok/s;
    // cache hit ratio: (600 + 800) / (200+600+200 + 200+800) = 1400 / 2000 = 0.7
    expect(multiTimeline.takeFinalUsageUpdate()).toMatchObject({
      engine: "claude",
      isLocal: false,
      decodeMs: 5_000,
      tokensPerSecond: 60,
      cumulativeKvHitRatio: 0.7,
      requestCount: 2,
      toolCount: 1,
    });

    // 3. Whole-item external runner (granularity: "item") without engine decodeMs
    //    must omit decodeMs and tokensPerSecond rather than fabricating speed.
    const itemTimeline = new RunTimeline(logger, "run-codex-item", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "codex",
    });
    itemTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 20_000,
      firstItemAtUnixMs: 24_000,
      respondedAtUnixMs: 24_500,
      granularity: "item",
      model: "gpt-5.3-codex",
      engine: "codex",
      usage: { input: 500, cacheRead: 1500, cacheWrite: 0, output: 300 },
    });
    const itemFinal = itemTimeline.takeFinalUsageUpdate();
    expect(itemFinal).toMatchObject({
      engine: "codex",
      isLocal: false,
      granularity: "item",
      cumulativeKvHitRatio: 0.75,
    });
    expect(itemFinal?.decodeMs).toBeUndefined();
    expect(itemFinal?.tokensPerSecond).toBeUndefined();

    // 4. Delta turn below minimum decode duration (< 50ms) or output (< 2) omits tok/s.
    const tinyDelta = new RunTimeline(logger, "run-tiny-delta", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    tinyDelta.observe({
      type: "model.responded",
      startedAtUnixMs: 30_000,
      firstItemAtUnixMs: 30_100,
      respondedAtUnixMs: 30_130, // 30ms < 50ms
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-8B",
      engine: "omlx",
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10 },
    });
    const tinyFinal = tinyDelta.takeFinalUsageUpdate();
    expect(tinyFinal?.isLocal).toBe(true);
    expect(tinyFinal?.decodeMs).toBeUndefined();
    expect(tinyFinal?.tokensPerSecond).toBeUndefined();

    // 5. Native tokensPerSecond without decodeMs is preserved on both delta and item
    //    granularity (never overwritten by coarse delta) and weighted via inferred decodeMs.
    const nativeTpsDelta = new RunTimeline(logger, "run-native-tps-delta", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    nativeTpsDelta.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_200,
      respondedAtUnixMs: 3_200, // 2000ms coarse delta would be 50 tok/s
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      tokensPerSecond: 86.4,
      usage: { input: 180, cacheRead: 820, cacheWrite: 0, output: 100 },
    });
    const nativeDeltaFinal = nativeTpsDelta.takeFinalUsageUpdate();
    expect(nativeDeltaFinal?.tokensPerSecond).toBe(86.4);
    expect(nativeDeltaFinal?.decodeMs).toBeUndefined();

    const nativeTpsItem = new RunTimeline(logger, "run-native-tps-item", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    nativeTpsItem.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 3_200,
      granularity: "item",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      tokensPerSecond: 86.4,
      usage: { input: 180, cacheRead: 820, cacheWrite: 0, output: 100 },
    });
    expect(nativeTpsItem.takeFinalUsageUpdate()?.tokensPerSecond).toBe(86.4);

    // 6. ACP turn spanning tool execution before a single turn-end response omits fake tok/s.
    const acpWithTool = new RunTimeline(logger, "run-acp-tool", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "gemini",
    });
    acpWithTool.observe({
      type: "tool.called",
      callId: "c1",
      toolName: "read_file",
      input: {},
      observedAtUnixMs: 1_200,
    });
    acpWithTool.observe({
      type: "tool.returned",
      callId: "c1",
      toolName: "read_file",
      output: "ok",
      isError: false,
      observedAtUnixMs: 2_800, // 1600ms tool execution
    });
    acpWithTool.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_200,
      respondedAtUnixMs: 3_200,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 120 },
    });
    const acpFinal = acpWithTool.takeFinalUsageUpdate();
    expect(acpFinal?.decodeMs).toBeUndefined();
    expect(acpFinal?.tokensPerSecond).toBeUndefined();

    // 7. Main + sub-agent steps share consistent cumulative cache ratio, respondedAt,
    //    and first-step granularity/firstItemAt provenance.
    const subAgentTimeline = new RunTimeline(logger, "run-subagent", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "claude",
    });
    subAgentTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 3_200,
      granularity: "item",
      model: "claude-sonnet-4",
      engine: "claude",
      kvHitRatio: 0.9,
      cumulativeKvHitRatio: 0.9,
      usage: { input: 10, cacheRead: 90, cacheWrite: 0, output: 50 },
    });
    subAgentTimeline.observe({
      type: "model.responded",
      agent: { id: "sub-1", parentCallId: "task-1" },
      startedAtUnixMs: 4_000,
      firstItemAtUnixMs: 4_500,
      respondedAtUnixMs: 6_000,
      granularity: "delta",
      model: "claude-haiku-4",
      engine: "claude",
      usage: { input: 900, cacheRead: 0, cacheWrite: 0, output: 80 },
    });
    const subFinal = subAgentTimeline.takeFinalUsageUpdate();
    expect(subFinal).toMatchObject({
      granularity: "item",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 6_000,
      cumulativeUsage: {
        input: 910,
        cacheRead: 90,
        cacheWrite: 0,
        output: 130,
      },
      cumulativeKvHitRatio: 0.09,
    });
    expect(subFinal?.firstItemAtUnixMs).toBeUndefined();

    // 8. Reopening timeline for empty-turn recovery accumulates across both phases.
    subAgentTimeline.reopenForRecovery();
    subAgentTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 6_500,
      firstItemAtUnixMs: 6_800,
      respondedAtUnixMs: 7_500,
      granularity: "delta",
      model: "claude-sonnet-4",
      engine: "claude",
      usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 70 },
    });
    const recoveredFinal = subAgentTimeline.takeFinalUsageUpdate();
    expect(recoveredFinal).toMatchObject({
      final: true,
      requestCount: 3,
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 7_500,
      cumulativeUsage: {
        input: 1010,
        cacheRead: 990,
        cacheWrite: 0,
        output: 200,
      },
    });

    // 9. Overflowing huge floats (1e308) omit only the invalid speed without producing Infinity.
    const overflowTimeline = new RunTimeline(logger, "run-overflow", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    overflowTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      tokensPerSecond: 1e308,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    });
    const overflowFinal = overflowTimeline.takeFinalUsageUpdate();
    expect(overflowFinal?.tokensPerSecond).toBeUndefined();
    expect(overflowFinal?.cumulativeUsage.output).toBe(50);

    // 10. Per-step separation of context_used window occupancy (8192) vs real
    //     usage (150): must NEVER sum into 8342 in either order.
    const mixedContextFirst = new RunTimeline(logger, "run-acp-mixed-1", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "gemini",
    });
    mixedContextFirst.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_400,
      granularity: "item",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "context-used-step-1",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    mixedContextFirst.observe({
      type: "model.responded",
      startedAtUnixMs: 1_500,
      respondedAtUnixMs: 2_200,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "transcript-step-1",
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    });
    const mixedFirstFinal = mixedContextFirst.takeFinalUsageUpdate();
    expect(mixedFirstFinal?.cumulativeUsage).toEqual({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
    });
    expect(mixedFirstFinal?.steps?.[0]?.usage).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    const mixedRealFirst = new RunTimeline(logger, "run-acp-mixed-2", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "cursor",
    });
    mixedRealFirst.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_500,
      granularity: "delta",
      model: "cursor-model",
      engine: "cursor",
      messageId: "transcript-step-1",
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    });
    mixedRealFirst.observe({
      type: "model.responded",
      startedAtUnixMs: 1_600,
      respondedAtUnixMs: 2_000,
      granularity: "item",
      model: "cursor-model",
      engine: "cursor",
      usageSource: "context_used",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const mixedRealFirstFinal = mixedRealFirst.takeFinalUsageUpdate();
    expect(mixedRealFirstFinal?.cumulativeUsage).toEqual({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
    });
    expect(mixedRealFirstFinal?.lastUsage).toEqual({
      input: 8_192,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(mixedRealFirstFinal?.lastUsageSource).toBe("context_used");

    // 10b. Real input-only ACP usage (150 input, 0 output) must NOT be guessed
    //      as context_used occupancy and dropped from cumulative totals.
    const realInputOnly = new RunTimeline(logger, "run-acp-input-only", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "gemini",
    });
    realInputOnly.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_400,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "usage-step-1",
      usageSource: "usage",
      usage: { input: 150, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const realInputOnlyFinal = realInputOnly.takeFinalUsageUpdate();
    expect(realInputOnlyFinal?.cumulativeUsage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(realInputOnlyFinal?.steps?.[0]?.usage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(realInputOnlyFinal?.lastUsageSource).toBeUndefined();

    // Even when mixed with an explicit context_used reading (8192), only the
    // explicit context_used step is excluded; real 150-input/0-output survives.
    const realInputPlusContext = new RunTimeline(
      logger,
      "run-acp-input-plus-ctx",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    realInputPlusContext.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_300,
      granularity: "item",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "context-used-step-1",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    realInputPlusContext.observe({
      type: "model.responded",
      startedAtUnixMs: 1_400,
      respondedAtUnixMs: 1_700,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "usage-step-1",
      usage: { input: 150, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const realInputPlusContextFinal =
      realInputPlusContext.takeFinalUsageUpdate();
    expect(realInputPlusContextFinal?.cumulativeUsage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    // 10c. usage-verified-step-1 real 150 in / 0 out, AND real 150 followed by
    //      context_used 8192 keep cumulativeUsage=150 and non-zero step usage
    //      even though lastUsageSource="context_used".
    const verifiedInputOnly = new RunTimeline(
      logger,
      "run-acp-verified-input-only",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    verifiedInputOnly.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_400,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "usage-verified-step-1",
      usage: { input: 150, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const verifiedInputOnlyFinal = verifiedInputOnly.takeFinalUsageUpdate();
    expect(verifiedInputOnlyFinal?.cumulativeUsage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(verifiedInputOnlyFinal?.lastUsageSource).toBe("context_used");
    expect(verifiedInputOnlyFinal?.cumulativeUsageSource).toBe("usage");
    expect(verifiedInputOnlyFinal?.steps?.[0]?.usage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    const realThenContextUsed = new RunTimeline(
      logger,
      "run-acp-real-then-ctx",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    realThenContextUsed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_400,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "usage-step-1",
      usage: { input: 150, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    realThenContextUsed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_500,
      respondedAtUnixMs: 1_800,
      granularity: "item",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "context-used-step-1",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const realThenContextUsedFinal = realThenContextUsed.takeFinalUsageUpdate();
    expect(realThenContextUsedFinal?.cumulativeUsage).toEqual({
      input: 150,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(realThenContextUsedFinal?.lastUsage).toEqual({
      input: 8_192,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(realThenContextUsedFinal?.lastUsageSource).toBe("context_used");
    expect(realThenContextUsedFinal?.cumulativeUsageSource).toBe("usage");
    expect(realThenContextUsedFinal?.steps?.[0]?.usage.input).toBe(150);
    expect(realThenContextUsedFinal?.steps?.[1]?.usage.input).toBe(0);

    // 10d. Legacy Local Daemon (no usageSource / no step prefix) sending 8192
    //      window occupancy + real 100 in / 50 out on ACP must conservatively
    //      isolate 8192 and yield 150 total (NEVER 8342).
    const legacyDaemonMixed = new RunTimeline(
      logger,
      "run-acp-legacy-daemon-8192",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    legacyDaemonMixed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_300,
      granularity: "item",
      model: "gemini-2.5-pro",
      engine: "gemini",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    legacyDaemonMixed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_400,
      respondedAtUnixMs: 1_900,
      granularity: "delta",
      model: "gemini-2.5-pro",
      engine: "gemini",
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    });
    const legacyDaemonMixedFinal = legacyDaemonMixed.takeFinalUsageUpdate();
    expect(legacyDaemonMixedFinal?.cumulativeUsage).toEqual({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
    });
    expect(legacyDaemonMixedFinal?.cumulativeUsageSource).toBe("usage");
    expect(legacyDaemonMixedFinal?.steps?.[0]?.usage).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    const pureContextUsed = new RunTimeline(
      logger,
      "run-acp-pure-context-used",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    pureContextUsed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 1_400,
      granularity: "item",
      model: "gemini-2.5-pro",
      engine: "gemini",
      messageId: "context-used-step-1",
      usage: { input: 8_192, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    const pureContextUsedFinal = pureContextUsed.takeFinalUsageUpdate();
    expect(pureContextUsedFinal?.cumulativeUsageSource).toBe("context_used");
    expect(pureContextUsedFinal?.cumulativeUsage).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    // 10e. New Agent Service 33-step truncated ACP run (>32 steps) must still
    //      explicitly stamp cumulativeUsageSource="usage" so downstream readers
    //      distinguish it from legacy 5c2e46337 truncated runs.
    const truncated33Acp = new RunTimeline(
      logger,
      "run-acp-33-steps-truncated",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "gemini",
      },
    );
    for (let i = 1; i <= 33; i += 1) {
      truncated33Acp.observe({
        type: "model.responded",
        startedAtUnixMs: 1_000 + i * 100,
        respondedAtUnixMs: 1_050 + i * 100,
        granularity: "item",
        model: "gemini-2.5-pro",
        engine: "gemini",
        messageId: `usage-step-${i}`,
        usage: { input: 60, cacheRead: 0, cacheWrite: 0, output: 40 },
      });
    }
    const truncated33Final = truncated33Acp.takeFinalUsageUpdate();
    expect(truncated33Final?.requestCount).toBe(33);
    expect(truncated33Final?.steps).toHaveLength(32);
    expect(truncated33Final?.cumulativeUsageSource).toBe("usage");
    expect(truncated33Final?.cumulativeUsage).toEqual({
      input: 33 * 60,
      cacheRead: 0,
      cacheWrite: 0,
      output: 33 * 40,
    });

    // 11. Empty-turn recovery defers final:true via takePendingUsageUpdate and
    //     recomputes run-wide cache hit ratio (900 / 1000 = 0.9, NOT 0%).
    const recoveryTimeline = new RunTimeline(logger, "run-empty-recovery", 1, {
      midTurnThrottleMs: 10_000,
      runtimeType: "pi",
    });
    recoveryTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_200,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      kvHitRatio: 1,
      cumulativeKvHitRatio: 1,
      usage: { input: 0, cacheRead: 900, cacheWrite: 0, output: 10 },
    });
    const preRecoveryPending = recoveryTimeline.takePendingUsageUpdate();
    expect(preRecoveryPending?.final).not.toBe(true);
    expect(preRecoveryPending?.cumulativeKvHitRatio).toBe(1);

    recoveryTimeline.reopenForRecovery();
    recoveryTimeline.observe({
      type: "model.responded",
      startedAtUnixMs: 2_500,
      firstItemAtUnixMs: 2_700,
      respondedAtUnixMs: 3_500,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      kvHitRatio: 0,
      cumulativeKvHitRatio: 0,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    });
    const postRecoveryFinal = recoveryTimeline.takeFinalUsageUpdate();
    expect(postRecoveryFinal).toMatchObject({
      final: true,
      requestCount: 2,
      cumulativeUsage: {
        input: 100,
        cacheRead: 900,
        cacheWrite: 0,
        output: 60,
      },
      cumulativeKvHitRatio: 0.9,
    });
    expect(postRecoveryFinal?.steps?.[1]?.cumulativeKvHitRatio).toBe(0.9);

    // 12. A post-recovery kv_cache_degraded activity carrying single-turn 60%
    //     cumulative ratio must NOT overwrite the run-wide 96% cumulative ratio.
    const degradedRecovery = new RunTimeline(
      logger,
      "run-degraded-recovery",
      1,
      {
        midTurnThrottleMs: 0,
        runtimeType: "pi",
      },
    );
    degradedRecovery.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_100,
      respondedAtUnixMs: 1_800,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      kvHitRatio: 1,
      cumulativeKvHitRatio: 1,
      usage: { input: 0, cacheRead: 900, cacheWrite: 0, output: 10 },
    });
    degradedRecovery.reopenForRecovery();
    degradedRecovery.observe({
      type: "model.responded",
      startedAtUnixMs: 2_000,
      firstItemAtUnixMs: 2_100,
      respondedAtUnixMs: 2_800,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      kvHitRatio: 0.6,
      cumulativeKvHitRatio: 0.6,
      usage: { input: 40, cacheRead: 60, cacheWrite: 0, output: 50 },
    });
    degradedRecovery.observe({
      type: "activity.started",
      activityId: "kv-deg-1",
      kind: "recovery",
      title: "kv_cache_degraded",
      content: [
        {
          format: "json",
          content: JSON.stringify({
            kv_hit_ratio: 0.6,
            cumulative_kv_hit_ratio: 0.6,
            kv_degraded_reason: "prefix_shift",
          }),
        },
      ],
    });
    const degradedFinal = degradedRecovery.takeFinalUsageUpdate();
    expect(degradedFinal).toMatchObject({
      final: true,
      cumulativeUsage: {
        input: 40,
        cacheRead: 960,
        cacheWrite: 0,
        output: 60,
      },
      kvHitRatio: 0.6,
      cumulativeKvHitRatio: 0.96,
      kvDegradedReason: "prefix_shift",
    });
    expect(degradedFinal?.steps?.[1]?.cumulativeKvHitRatio).toBe(0.96);
    expect(degradedFinal?.steps?.[1]?.kvDegradedReason).toBe("prefix_shift");
  });

  it("binds top-level truncatedReason + truncatedMessageId strictly to a confirmed partial-reply receipt and never labels earlier complete replies on private post-reply cutoffs", () => {
    const logger = {
      log: vi.fn(),
      child: () => logger,
    };

    // 1. Private post-reply max_tokens cutoff (NO truncated-reply-* receipt):
    // step keeps diagnostic truncatedReason, but top-level truncatedReason /
    // truncatedMessageId stay undefined so an earlier complete reply is never mis-labeled.
    const timeline = new RunTimeline(logger, "run-trunc-1", 1, {
      midTurnThrottleMs: 60_000,
      runtimeType: "pi",
    });
    timeline.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_200,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 100 },
    });
    const step1Mid = timeline.takeMidTurnUsageUpdate(2_000);
    expect(step1Mid?.truncatedReason).toBeUndefined();
    expect(step1Mid?.truncatedMessageId).toBeUndefined();

    timeline.observe({
      type: "model.responded",
      startedAtUnixMs: 2_100,
      firstItemAtUnixMs: 2_250,
      respondedAtUnixMs: 3_500,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      truncatedReason: "max_tokens",
      usage: { input: 300, cacheRead: 100, cacheWrite: 0, output: 2048 },
    });
    // Without a confirmed partial-reply receipt, mid-turn stays throttled and
    // final omits top-level truncatedReason/truncatedMessageId.
    expect(timeline.takeMidTurnUsageUpdate(3_500)).toBeUndefined();
    const unboundFinal = timeline.takeFinalUsageUpdate();
    expect(unboundFinal?.truncatedReason).toBeUndefined();
    expect(unboundFinal?.truncatedMessageId).toBeUndefined();
    expect(unboundFinal?.steps?.[1]?.truncatedReason).toBe("max_tokens");

    // 2. Confirmed truncated-reply-* tool receipt immediately triggers a
    // mid-turn update (even inside 60s throttle) and binds BOTH top-level fields.
    const confirmed = new RunTimeline(logger, "run-trunc-confirmed", 1, {
      midTurnThrottleMs: 60_000,
      runtimeType: "pi",
    });
    confirmed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      firstItemAtUnixMs: 1_100,
      respondedAtUnixMs: 2_500,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      truncatedReason: "max_tokens",
      usage: { input: 300, cacheRead: 100, cacheWrite: 0, output: 2048 },
    });
    const beforeReceipt = confirmed.takeMidTurnUsageUpdate(2_500);
    expect(beforeReceipt?.truncatedReason).toBeUndefined();
    expect(beforeReceipt?.truncatedMessageId).toBeUndefined();

    confirmed.observe({
      type: "tool.called",
      callId: "truncated-reply-msg-human-1",
      toolName: "send_message",
      input: { command: "teamhub message send" },
      observedAtUnixMs: 2_550,
    });
    confirmed.observe({
      type: "tool.returned",
      callId: "truncated-reply-msg-human-1",
      toolName: "send_message",
      isError: false,
      output: JSON.stringify({ truncated_message_id: "msg_partial_99" }),
      observedAtUnixMs: 2_600,
    });
    const afterReceipt = confirmed.takeMidTurnUsageUpdate(2_600);
    expect(afterReceipt?.truncatedReason).toBe("max_tokens");
    expect(afterReceipt?.truncatedMessageId).toBe("msg_partial_99");

    // Sub-agent step does not clear the confirmed main-agent binding.
    confirmed.observe({
      type: "model.responded",
      startedAtUnixMs: 2_700,
      respondedAtUnixMs: 2_900,
      granularity: "delta",
      agent: { id: "sub-agent-1" },
      model: "claude-haiku-4",
      engine: "claude",
      usage: { input: 50, cacheRead: 0, cacheWrite: 0, output: 30 },
    });
    const confirmedFinal = confirmed.takeFinalUsageUpdate();
    expect(confirmedFinal?.truncatedReason).toBe("max_tokens");
    expect(confirmedFinal?.truncatedMessageId).toBe("msg_partial_99");

    // 3. A subsequent clean main-agent step clears BOTH truncatedReason and truncatedMessageId.
    confirmed.reopenForRecovery();
    confirmed.observe({
      type: "model.responded",
      startedAtUnixMs: 3_100,
      firstItemAtUnixMs: 3_200,
      respondedAtUnixMs: 3_800,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      usage: { input: 350, cacheRead: 200, cacheWrite: 0, output: 120 },
    });
    const recoveredClean = confirmed.takeFinalUsageUpdate();
    expect(recoveredClean?.truncatedReason).toBeUndefined();
    expect(recoveredClean?.truncatedMessageId).toBeUndefined();
    expect(recoveredClean?.steps?.at(-1)?.truncatedReason).toBeUndefined();

    // 4. Failed truncated-reply-* tool call or sub-agent truncation never binds top-level fields.
    const failedReceipt = new RunTimeline(logger, "run-trunc-failed", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "pi",
    });
    failedReceipt.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 2_000,
      granularity: "delta",
      model: "localmodels-lib-qwen/Qwen3-14B",
      engine: "llama.cpp",
      truncatedReason: "max_tokens",
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 4096 },
    });
    failedReceipt.observe({
      type: "tool.returned",
      callId: "truncated-reply-msg-human-2",
      toolName: "send_message",
      isError: true,
      output: JSON.stringify({ truncated_message_id: "msg_should_not_bind" }),
      observedAtUnixMs: 2_050,
    });
    const failedFinal = failedReceipt.takeFinalUsageUpdate();
    expect(failedFinal?.truncatedReason).toBeUndefined();
    expect(failedFinal?.truncatedMessageId).toBeUndefined();
  });

  it("propagates conservative estimated flag for mixed 5m+1h prompt cache TTL while keeping exact 1h unestimated", () => {
    const { logger } = createTestLogger();

    const mixed = new RunTimeline(logger, "run-cache-mixed", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "claude",
    });
    mixed.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 2_000,
      granularity: "block",
      model: "claude-sonnet-4-5",
      engine: "claude",
      promptCacheTtlSeconds: 300,
      promptCacheEstimated: true,
      usage: { input: 500, cacheRead: 4_000, cacheWrite: 16_000, output: 300 },
    });
    const mixedFinal = mixed.takeFinalUsageUpdate();
    expect(mixedFinal).toMatchObject({
      promptCacheTtlSeconds: 300,
      promptCacheEstimated: true,
      promptCacheTokens: 20_000,
      promptCacheExpiresAt: new Date(302_000).toISOString(),
    });

    const exact1h = new RunTimeline(logger, "run-cache-1h", 1, {
      midTurnThrottleMs: 0,
      runtimeType: "claude",
    });
    exact1h.observe({
      type: "model.responded",
      startedAtUnixMs: 1_000,
      respondedAtUnixMs: 2_000,
      granularity: "block",
      model: "claude-sonnet-4-5",
      engine: "claude",
      promptCacheTtlSeconds: 3600,
      usage: { input: 500, cacheRead: 0, cacheWrite: 12_000, output: 300 },
    });
    const exactFinal = exact1h.takeFinalUsageUpdate();
    expect(exactFinal).toMatchObject({
      promptCacheTtlSeconds: 3600,
      promptCacheEstimated: false,
      promptCacheTokens: 12_000,
      promptCacheExpiresAt: new Date(3_602_000).toISOString(),
    });
  });
});
