import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import {
  classifyExecutionTarget,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  normalizeHybridReasoningEffort,
  type LocalRuntimeAvailabilitySnapshot,
} from "./index.js";

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router-test", level: "off" });
}

describe("classifyExecutionTarget", () => {
  it("classifies managed local Pi and direct oMLX models as local and BYOK/cloud models as cloud", () => {
    expect(
      classifyExecutionTarget("pi", "localmodels-lib-qwen3/qwen3-8b-4bit"),
    ).toBe("local");
    expect(
      classifyExecutionTarget(
        "pi",
        "localmodels-library/localmodels-lib-gemma/gemma3-12b",
      ),
    ).toBe("local");
    expect(classifyExecutionTarget("pi", "localmodels/localmodels-agent")).toBe(
      "local",
    );
    expect(classifyExecutionTarget("pi", "omlx/qwen3-coder-30b")).toBe("local");
    expect(classifyExecutionTarget("pi", "local:qwen3-8b")).toBe("local");

    // BYOK models execute on remote cloud endpoints (potentially through Airlock).
    expect(classifyExecutionTarget("pi", "localmodels-byok")).toBe("cloud");
    expect(
      classifyExecutionTarget("pi", "localmodels-byok/claude-sonnet-4-6"),
    ).toBe("cloud");
    expect(classifyExecutionTarget("pi", "localmodels/localmodels-byok")).toBe(
      "cloud",
    );
    expect(
      classifyExecutionTarget("pi", "localmodels-library/localmodels-byok"),
    ).toBe("cloud");

    // Cloud runtimes default to cloud.
    expect(classifyExecutionTarget("claude", "claude-sonnet-4-6")).toBe(
      "cloud",
    );
    expect(classifyExecutionTarget("codex", "gpt-5")).toBe("cloud");
    expect(classifyExecutionTarget("gemini", "gemini-2.5-pro")).toBe("cloud");
    expect(classifyExecutionTarget("pi", undefined)).toBe("cloud");
  });
});

describe("HybridRouterRuntimeBridge", () => {
  it("records live model invoke usage with cached-token input math and skips zero-token calls", async () => {
    const fixedNow = Date.UTC(2026, 11, 7, 12, 0, 0);
    const ledger = createSavingsLedger({
      logger: silentLogger(),
      now: () => fixedNow,
    });
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => fixedNow,
    });

    // Zero-token report must be ignored.
    bridge.recordModelInvokeUsage({
      kind: "title",
      runtimeType: "pi",
      model: "localmodels-lib-qwen3/qwen3-8b",
      outcome: "completed",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
      },
    });

    // Pi legacy uncached input_tokens (40k uncached + 50k cache_read + 10k cache_write = 100k total input).
    bridge.recordModelInvokeUsage({
      kind: "title",
      runtimeType: "pi",
      model: "localmodels-lib-qwen3/qwen3-8b",
      outcome: "completed",
      usage: {
        input_tokens: 40_000,
        cached_input_tokens: 50_000,
        cache_write_input_tokens: 10_000,
        output_tokens: 20_000,
      },
    });

    // New Daemon input_includes_cached=true payload (total input remains 100k).
    bridge.recordModelInvokeUsage({
      kind: "memory_daily",
      runtimeType: "pi",
      model: "localmodels-byok/gpt-5",
      outcome: "completed",
      usage: {
        input_tokens: 100_000,
        cached_input_tokens: 60_000,
        cache_write_input_tokens: 0,
        output_tokens: 25_000,
        input_includes_cached: true,
      },
    });

    await bridge.flush();
    const snapshot = ledger.getSnapshot("2026-12");
    expect(snapshot.total_local_calls).toBe(1);
    expect(snapshot.total_cloud_calls).toBe(1);

    const titleRow = snapshot.per_task.find(
      (row) => row.taskKind === "title_generation",
    );
    expect(titleRow?.localCalls).toBe(1);
    expect(titleRow?.localInputTokens).toBe(100_000);
    expect(titleRow?.localOutputTokens).toBe(20_000);
    expect(titleRow?.savedUsd).toBeGreaterThan(0);

    const memoryRow = snapshot.per_task.find(
      (row) => row.taskKind === "background_memory",
    );
    expect(memoryRow?.cloudCalls).toBe(1);
    expect(memoryRow?.cloudInputTokens).toBe(100_000);
    expect(memoryRow?.cloudOutputTokens).toBe(25_000);
    expect(memoryRow?.cloudSpentUsd).toBeGreaterThan(0);
  });

  it("records session compaction and run operation usage entries safely", async () => {
    const fixedNow = Date.UTC(2026, 11, 7, 13, 0, 0);
    const ledger = createSavingsLedger({
      logger: silentLogger(),
      now: () => fixedNow,
    });
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => fixedNow,
    });

    bridge.recordSessionCompactUsage({
      runtimeType: "pi",
      outcome: "compacted",
      model: "omlx/qwen3-8b",
      usage: { input: 300, cache_read: 700, cache_write: 0, output: 150 },
    });

    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "chat",
      usage: [
        { model: "localmodels-lib-qwen3/qwen3-8b", input: 0, output: 0 },
        {
          model: "localmodels-lib-qwen3/qwen3-8b",
          input: 500,
          cache_read: 1500,
          cache_write: 0,
          output: 300,
        },
        {
          model: "localmodels-byok/claude-sonnet-4-6",
          input: 800,
          cache_read: 0,
          cache_write: 0,
          output: 400,
        },
      ],
    });

    await bridge.flush();
    const snapshot = ledger.getSnapshot("2026-12");
    expect(snapshot.total_local_calls).toBe(2);
    expect(snapshot.total_cloud_calls).toBe(1);

    const memoryRow = snapshot.per_task.find(
      (row) => row.taskKind === "background_memory",
    );
    expect(memoryRow?.localInputTokens).toBe(1000);
    expect(memoryRow?.localOutputTokens).toBe(150);

    const chatRow = snapshot.per_task.find(
      (row) => row.taskKind === "interactive_chat",
    );
    expect(chatRow?.localInputTokens).toBe(2000);
    expect(chatRow?.localOutputTokens).toBe(300);
    expect(chatRow?.cloudInputTokens).toBe(800);
    expect(chatRow?.cloudOutputTokens).toBe(400);
  });

  it("attributes non-chat Run operations and high-effort runs to task_delegation, proactive_shadow, and deep_coding", async () => {
    expect(normalizeHybridReasoningEffort("none")).toBe("none");
    expect(normalizeHybridReasoningEffort("minimal")).toBe("low");
    expect(normalizeHybridReasoningEffort("low")).toBe("low");
    expect(normalizeHybridReasoningEffort("medium")).toBe("medium");
    expect(normalizeHybridReasoningEffort("high")).toBe("high");
    expect(normalizeHybridReasoningEffort("xhigh")).toBe("high");
    expect(normalizeHybridReasoningEffort("max")).toBe("high");
    expect(normalizeHybridReasoningEffort("unknown")).toBeUndefined();
    expect(normalizeHybridReasoningEffort(undefined)).toBeUndefined();

    const fixedNow = Date.UTC(2026, 11, 7, 14, 0, 0);
    const ledger = createSavingsLedger({
      logger: silentLogger(),
      now: () => fixedNow,
    });
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => fixedNow,
    });

    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "task",
      effort: normalizeHybridReasoningEffort("minimal"),
      usage: [
        { model: "localmodels-lib-qwen3/qwen3-8b", input: 1000, output: 200 },
      ],
    });
    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "proactive",
      effort: normalizeHybridReasoningEffort("medium"),
      usage: [
        { model: "localmodels-lib-qwen3/qwen3-8b", input: 1500, output: 300 },
      ],
    });
    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "chat",
      effort: normalizeHybridReasoningEffort("xhigh"),
      usage: [
        { model: "localmodels-lib-qwen3/qwen3-8b", input: 2000, output: 400 },
      ],
    });

    await bridge.flush();
    const snapshot = ledger.getSnapshot("2026-12");
    const byTask = new Map(snapshot.per_task.map((row) => [row.taskKind, row]));

    expect(byTask.get("task_delegation")?.localCalls).toBe(1);
    expect(byTask.get("task_delegation")?.localInputTokens).toBe(1000);
    expect(byTask.get("proactive_shadow")?.localCalls).toBe(1);
    expect(byTask.get("proactive_shadow")?.localInputTokens).toBe(1500);
    expect(byTask.get("deep_coding")?.localCalls).toBe(1);
    expect(byTask.get("deep_coding")?.localInputTokens).toBe(2000);
    expect(byTask.get("interactive_chat")?.localCalls ?? 0).toBe(0);
  });

  it("synchronizes memoryArbiterYielded atomically and isolates listener errors", () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const seen: LocalRuntimeAvailabilitySnapshot[] = [];
    let shouldThrow = false;

    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      onAvailabilityChange: (snapshot) => {
        seen.push(snapshot);
        if (shouldThrow) {
          throw new Error("listener boom");
        }
      },
    });

    const loaded = bridge.updateAvailability({
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-14b-4bit",
      activeLocalModelBytes: 12 * 1024 ** 3,
      privacyAirlockEnabled: true,
    });
    expect(loaded.effectiveLocalAvailable).toBe(true);

    // Invalid activeLocalModelBytes must NOT partially mutate activeLocalModelId.
    expect(() =>
      bridge.updateAvailability({
        activeLocalModelId: "should-not-stick",
        activeLocalModelBytes: -1,
      }),
    ).toThrow(/activeLocalModelBytes/i);
    expect(bridge.getAvailability().activeLocalModelId).toBe("qwen3-14b-4bit");

    // Prototype pollution keys rejected.
    expect(() =>
      bridge.updateAvailability({ activeLocalModelId: "__proto__" }),
    ).toThrow(/activeLocalModelId/i);

    // Yielding memory arbiter immediately flips effective local availability false.
    shouldThrow = true;
    const yielded = bridge.updateAvailability({ memoryArbiterYielded: true });
    expect(yielded.localModelAvailable).toBe(true);
    expect(yielded.memoryArbiterYielded).toBe(true);
    expect(yielded.effectiveLocalAvailable).toBe(false);
    expect(seen).toHaveLength(2);

    // Restoring memory arbiter restores effective local availability.
    shouldThrow = false;
    const restored = bridge.updateAvailability({ memoryArbiterYielded: false });
    expect(restored.effectiveLocalAvailable).toBe(true);
  });

  it("enforces bounded pending write queue under burst load and tolerates ledger write failures", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const recordSpy = vi
      .spyOn(ledger, "record")
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          await firstBlocked;
          throw new Error("disk full");
        }
        return ledger.getSnapshot();
      });

    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      maxPendingRecords: 2,
    });

    for (let i = 0; i < 6; i += 1) {
      bridge.recordModelInvokeUsage({
        kind: "title",
        runtimeType: "pi",
        model: "omlx/qwen3-8b",
        outcome: "completed",
        usage: {
          input_tokens: 100,
          cached_input_tokens: 0,
          output_tokens: 50,
        },
      });
    }
    expect(bridge.droppedRecords).toBe(4);

    releaseFirst();
    await bridge.flush();
    expect(recordSpy).toHaveBeenCalledTimes(2);
  });
});
