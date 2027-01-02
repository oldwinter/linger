import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { AdaptiveLimit } from "../../../src/agent/runner-gateway/adaptive-limit.js";
import {
  ModelQueue,
  type ModelEndpoint,
} from "../../../src/agent/runner-gateway/model-queue.js";
import {
  INTERACTIVE_PRIORITY,
  modelCallPolicies,
} from "../../../src/model-tasks.js";

const done = { outcome: "completed" } as const;

const callLatency = (latencyMs: number) => ({
  type: "latency" as const,
  source: "call" as const,
  latencyMs,
  endedMsAgo: 0,
  workTokens: 1_000,
});

const flush = () => Promise.resolve().then(() => undefined);

const track = <T>(promise: Promise<T>) => {
  const result: { value?: T; error?: unknown } = {};
  void promise.then(
    (value) => {
      result.value = value;
    },
    (error: unknown) => {
      result.error = error;
    },
  );
  return result;
};

describe("ModelQueue & AdaptiveLimit bounded retention (#3751)", () => {
  it("drops dead limits, endpoints, and paused keys on disconnect across 2,000 churned endpoints", async () => {
    let now = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 4 }),
      () => now,
    );
    const signal = new AbortController().signal;

    for (let i = 0; i < 2_000; i += 1) {
      const endpoint: ModelEndpoint = {
        computerId: `comp-${i}`,
        runtimeType: "pi",
        model: `localmodels-lib-${i}/qwen`,
      };
      const lease = await queue.acquire(
        endpoint,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: `k-${i}` },
        signal,
      );
      if (i % 4 === 0) {
        queue.pause(endpoint);
      }
      now += 10;
      lease.release(done);
      queue.rejectWaiters(endpoint.computerId, new Error("offline"));
    }

    const summary = queue.healthSummary();
    expect(summary.lanes).toHaveLength(0);
    expect(summary.total_active_leases).toBe(0);
    expect(summary.total_waiting).toBe(0);

    const start = performance.now();
    for (let i = 0; i < 100; i += 1) {
      queue.healthSummary();
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(5);
  });

  it("never evicts an active endpoint on disconnect until its in-flight lease releases", async () => {
    let now = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 1 }),
      () => now,
    );
    const signal = new AbortController().signal;
    const activeLeases: Array<Awaited<ReturnType<ModelQueue["acquire"]>>> = [];

    for (let i = 0; i < 50; i += 1) {
      const endpoint: ModelEndpoint = {
        computerId: `inflight-${i}`,
        runtimeType: "pi",
        model: `localmodels-lib-${i}/demo`,
      };
      const lease = await queue.acquire(
        endpoint,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: `run-${i}` },
        signal,
      );
      activeLeases.push(lease);
      // Disconnect arrives before in-flight finally calls lease.release().
      queue.rejectWaiters(endpoint.computerId, new Error("offline"));
    }

    // All 50 still hold active leases so none were prematurely evicted.
    const duringActive = queue.healthSummary();
    expect(duringActive.total_active_leases).toBe(50);
    expect(duringActive.lanes).toHaveLength(50);

    // Once in-flight leases release after disconnect, all dead lanes prune cleanly.
    for (const lease of activeLeases) {
      now += 1;
      lease.release(done);
    }
    const afterRelease = queue.healthSummary();
    expect(afterRelease.total_active_leases).toBe(0);
    expect(afterRelease.lanes).toHaveLength(0);
  });

  it("bounds idle limit retention under 2,000 connected model churns while preserving active lanes", async () => {
    let now = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 4 }),
      () => now,
    );
    const signal = new AbortController().signal;

    const liveEndpoint: ModelEndpoint = {
      computerId: "live-host",
      runtimeType: "pi",
      model: "localmodels-lib-pinned/active",
    };
    const liveLease = await queue.acquire(
      liveEndpoint,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "live-run" },
      signal,
    );

    // Churn 2,000 idle models on another connected host without disconnecting.
    for (let i = 0; i < 2_000; i += 1) {
      const ep: ModelEndpoint = {
        computerId: "churn-host",
        runtimeType: "pi",
        model: `localmodels-lib-${i}/ephemeral`,
      };
      const lease = await queue.acquire(
        ep,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: `c-${i}` },
        signal,
      );
      now += 1;
      lease.release(done);
    }

    // Active lane on live-host was never evicted despite 2,000 churned endpoints.
    const liveSummary = queue.healthSummary("live-host");
    expect(liveSummary.total_active_leases).toBe(1);
    expect(liveSummary.lanes).toHaveLength(1);
    expect(liveSummary.lanes[0]!.model).toBe(liveEndpoint.model);

    // Advance past idle TTL (30m) and trigger one touch -> stale idle entries expire.
    now += 31 * 60_000;
    const freshEp: ModelEndpoint = {
      computerId: "churn-host",
      runtimeType: "pi",
      model: "localmodels-lib-fresh/demo",
    };
    const fresh = await queue.acquire(
      freshEp,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "fresh" },
      signal,
    );
    fresh.release(done);

    const churnSummary = queue.healthSummary("churn-host");
    expect(churnSummary.lanes).toHaveLength(1);
    expect(churnSummary.lanes[0]!.model).toBe(freshEp.model);

    liveLease.release(done);
  });

  it("preserves a briefly disconnected adapted limit on quick reconnect without exposing dead lanes in healthSummary", async () => {
    let now = 0;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 4 }),
      () => now,
    );
    const signal = new AbortController().signal;
    const codex: ModelEndpoint = {
      computerId: "reconnect-host",
      runtimeType: "codex",
    };
    const bgWork = (key: string) => ({
      priority: modelCallPolicies.wiki.priority,
      kind: "wiki",
      key,
    });

    for (let i = 0; i < 3; i += 1) {
      const bg = await queue.acquire(codex, bgWork(`b-${i}`), signal);
      now += 10_000;
      queue.observe(codex, callLatency(500));
      bg.release(done);
    }
    const p1 = await queue.acquire(codex, bgWork("p1"), signal);
    const p2 = track(queue.acquire(codex, bgWork("p2"), signal));
    await flush();
    now += 10_000;
    queue.observe(codex, callLatency(500));
    p1.release(done);
    queue.observe(codex, callLatency(500));
    p2.value!.release(done);
    await flush();

    // Disconnect clears dead lane from healthSummary.
    queue.rejectWaiters(codex.computerId, new Error("offline"));
    expect(queue.healthSummary(codex.computerId).lanes).toHaveLength(0);

    // Quick reconnect restores the learned concurrency of 2.
    const r1 = await queue.acquire(
      codex,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "r1" },
      signal,
    );
    const r2 = track(
      queue.acquire(
        codex,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "r2" },
        signal,
      ),
    );
    await flush();
    expect(r2.value).toBeDefined();
    r1.release(done);
    r2.value!.release(done);
  });

  it("caps AdaptiveLimit.#batchBaselines under arbitrary distinct batch keys with LRU eviction", () => {
    const limit = new AdaptiveLimit({
      initial: 1,
      max: 4,
      strategy: "batch_tps",
    });

    for (let i = 0; i < 500; i += 1) {
      const decision = limit.observeBatch({
        batchKey: `workload-${i}`,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 1_000 + i,
      });
      expect(decision.outcome).toBe("baseline_recorded");
    }

    let retained = 0;
    for (let i = 0; i < 500; i += 1) {
      if (limit.hasBatchBaseline(`workload-${i}`)) retained += 1;
    }
    expect(retained).toBeLessThanOrEqual(64);
    expect(retained).toBeGreaterThan(0);
    // Oldest keys evicted; newest keys retained.
    expect(limit.hasBatchBaseline("workload-0")).toBe(false);
    expect(limit.hasBatchBaseline("workload-499")).toBe(true);
  });

  it("keeps an idle user-paused lane sticky across 300 LRU churns and 31m TTL until resumed or disconnected", async () => {
    let now = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 4 }),
      () => now,
    );
    const signal = new AbortController().signal;

    const pausedEp: ModelEndpoint = {
      computerId: "paused-host",
      runtimeType: "pi",
      model: "localmodels-lib-sticky/qwen",
    };
    expect(queue.pause(pausedEp)).toBe(true);

    // Churn 300 other connected models (> 256 idle LRU cap).
    for (let i = 0; i < 300; i += 1) {
      const ep: ModelEndpoint = {
        computerId: "churn-host",
        runtimeType: "pi",
        model: `localmodels-lib-churn-${i}/demo`,
      };
      const lease = await queue.acquire(
        ep,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: `churn-${i}` },
        signal,
      );
      now += 1;
      lease.release(done);
    }

    // Advance past the 30-minute idle TTL and trigger a sweep via another connected model.
    now += 31 * 60_000;
    const triggerEp: ModelEndpoint = {
      computerId: "churn-host",
      runtimeType: "pi",
      model: "localmodels-lib-trigger/demo",
    };
    const triggerLease = await queue.acquire(
      triggerEp,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "trigger" },
      signal,
    );
    triggerLease.release(done);

    // The idle paused lane must remain paused: acquire blocks and health reports user_paused.
    const blocked = track(
      queue.acquire(
        pausedEp,
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "blocked-chat" },
        signal,
      ),
    );
    await flush();
    expect(blocked.value).toBeUndefined();
    expect(blocked.error).toBeUndefined();
    expect(queue.healthSummary("paused-host").lanes[0]).toMatchObject({
      model: pausedEp.model,
      paused: true,
      queue_depth: 1,
      admission_block: { reason: "user_paused" },
    });

    // Explicit resume returns true and admits the waiting acquire.
    expect(queue.resume(pausedEp)).toBe(true);
    await flush();
    expect(blocked.value).toBeDefined();
    blocked.value!.release(done);

    // Re-pause while idle, then disconnect -> pause and limit entry are cleared cleanly.
    expect(queue.pause(pausedEp)).toBe(true);
    queue.rejectWaiters(pausedEp.computerId, new Error("offline"));
    expect(queue.healthSummary("paused-host").lanes).toHaveLength(0);
    expect(queue.resume(pausedEp)).toBe(false);

    // Subsequent acquire on reconnect is not stuck paused.
    const afterReconnect = await queue.acquire(
      pausedEp,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "reconnected" },
      signal,
    );
    afterReconnect.release(done);
  });
});
