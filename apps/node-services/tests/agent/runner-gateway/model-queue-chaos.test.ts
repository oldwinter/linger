import { describe, expect, it, vi } from "vitest";
import {
  AdaptiveLimit,
  Occupancy,
  type ConcurrencyRange,
} from "../../../src/agent/runner-gateway/adaptive-limit.js";
import {
  ModelQueue,
  type ModelEndpoint,
  type ModelWork,
} from "../../../src/agent/runner-gateway/model-queue.js";
import {
  modelCallPolicies,
  runPriorities,
  type ModelCallKind,
  type ModelLease,
} from "../../../src/model-tasks.js";

const codex: ModelEndpoint = { computerId: "comp-chaos", runtimeType: "codex" };
const fixed = (limit: number): ConcurrencyRange => ({
  initial: limit,
  max: limit,
});
const done = { outcome: "completed" };
const signal = new AbortController().signal;

const run = (key = "run"): ModelWork => ({
  priority: runPriorities.chat,
  kind: "chat",
  key,
});

const call = (kind: ModelCallKind, key: string = kind): ModelWork => ({
  priority: modelCallPolicies[kind].priority,
  kind,
  key,
});

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function track<T>(promise: Promise<T>): { value?: T; error?: unknown } {
  const result: { value?: T; error?: unknown } = {};
  promise.then(
    (value) => {
      result.value = value;
    },
    (error) => {
      result.error = error;
    },
  );
  return result;
}

describe("ModelQueue & AdaptiveLimit chaos regressions (#964)", () => {
  it("POC-936-1: guards finish() against re-entrant borrow().release() during lease.release()", async () => {
    let borrower: Pick<ModelLease, "release"> | undefined;
    let releaseDuringDrain = false;
    const queue = new ModelQueue(
      () => fixed(1),
      Date.now,
      () => {
        if (releaseDuringDrain && borrower) {
          releaseDuringDrain = false;
          borrower.release(done);
        }
      },
    );
    const occupancy = vi.spyOn(Occupancy.prototype, "record");
    try {
      const l1 = await queue.acquire(codex, run("l1"), signal);
      l1.suspend();
      const l2 = await queue.acquire(codex, run("l2"), signal);
      borrower = l1.borrow();
      const resuming = l1.resume();
      const l3 = track(queue.acquire(codex, run("l3"), signal));
      await flush();

      // Re-entrantly release the borrowed handle synchronously from #drain during l1.release().
      releaseDuringDrain = true;
      l1.release(done);
      await resuming;

      const mid = queue.healthSummary(codex.computerId).lanes[0]!;
      expect(mid.suspended_leases).toBe(0);
      expect(mid.active_leases).toBe(1);

      l2.release(done);
      await flush();
      expect(l3.value).toBeDefined();
      l3.value!.release(done);
      await flush();

      const after = queue.healthSummary(codex.computerId).lanes[0]!;
      expect(after.suspended_leases).toBe(0);
      expect(after.active_leases).toBe(0);
      expect(after.queue_depth).toBe(0);

      // EndpointState must have been pruned rather than leaked with suspended_leases: -1.
      const idleOccupancy = occupancy.mock.contexts.at(-1);
      const fresh = await queue.acquire(codex, run("fresh"), signal);
      expect(occupancy.mock.contexts.at(-1)).not.toBe(idleOccupancy);
      fresh.release(done);
    } finally {
      occupancy.mockRestore();
    }
  });

  it("POC-936-2: isolates throwing onQueuePosition(0) during admission without leaking or deadlocking a 1-slot endpoint", async () => {
    const queue = new ModelQueue(() => fixed(1));
    const l1 = await queue.acquire(codex, run("l1"), signal);
    const l2 = track(
      queue.acquire(codex, run("l2"), signal, (ahead) => {
        if (ahead === 0) throw new Error("observer boom on admit");
      }),
    );
    const l3 = track(
      queue.acquire(codex, run("l3"), signal, () => {
        throw new Error("observer boom on position update");
      }),
    );
    await flush();

    expect(() => l1.release(done)).not.toThrow();
    await flush();

    // l2 must still receive its lease despite its onQueuePosition(0) throwing.
    expect(l2.value).toBeDefined();
    expect(l2.error).toBeUndefined();
    l2.value!.release(done);
    await flush();

    // l3 must then be admitted instead of deadlocking behind a leaked slot.
    expect(l3.value).toBeDefined();
    expect(l3.error).toBeUndefined();
    l3.value!.release(done);
    await flush();

    const lane = queue.healthSummary(codex.computerId).lanes[0]!;
    expect(lane.active_leases).toBe(0);
    expect(lane.queue_depth).toBe(0);
  });

  it("POC-936-3a: ignores 0ms latency samples so healthy calls never hit NaN/Infinity collapse", () => {
    const limit = new AdaptiveLimit({ initial: 10, max: 10 });

    // Three 0ms lone samples must not establish a zero baseline.
    for (let i = 0; i < 3; i += 1) {
      const obs = limit.observe(
        {
          type: "latency",
          source: "call",
          latencyMs: 0,
          endedMsAgo: 0,
          workTokens: 1_000,
        },
        { concurrency: { mean: 1, peak: 1 }, saturated: false, now: i * 100 },
      );
      expect(obs.change).toBeUndefined();
      expect(obs.latency).toBeUndefined();
    }

    // Subsequent healthy 10ms calls at concurrency 10 must not collapse 10 -> 9.
    for (let i = 0; i < 4; i += 1) {
      const obs = limit.observe(
        {
          type: "latency",
          source: "call",
          latencyMs: 10,
          endedMsAgo: 0,
          workTokens: 1_000,
        },
        {
          concurrency: { mean: 10, peak: 10 },
          saturated: false,
          now: 1_000 + i * 100,
        },
      );
      expect(obs.change).toBeUndefined();
      expect(limit.value).toBe(10);
    }
  });

  it("POC-936-3b: rejects negative/NaN clock-skew latency samples so stalled probes never promote", () => {
    const limit = new AdaptiveLimit({ initial: 1, max: 4 });

    for (const badMs of [-5, -5, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const obs = limit.observe(
        {
          type: "latency",
          source: "call",
          latencyMs: badMs,
          endedMsAgo: 0,
          workTokens: 1_000,
        },
        { concurrency: { mean: 1, peak: 1 }, saturated: false, now: 100 },
      );
      expect(obs.change).toBeUndefined();
      expect(obs.latency).toBeUndefined();
    }
    expect(limit.canStartProbe(200)).toBe(false);

    // Even if a probe is manually forced after valid positive baseline samples,
    // a 60,000ms stall must fail the probe rather than promote 1 -> 2.
    for (let i = 0; i < 3; i += 1) {
      limit.observe(
        {
          type: "latency",
          source: "call",
          latencyMs: 500,
          endedMsAgo: 0,
          workTokens: 1_000,
        },
        { concurrency: { mean: 1, peak: 1 }, saturated: false, now: 300 + i },
      );
    }
    expect(limit.canStartProbe(400)).toBe(true);
    expect(limit.startProbe()).toBe(2);

    const stall = limit.observe(
      {
        type: "latency",
        source: "call",
        latencyMs: 60_000,
        endedMsAgo: 0,
        workTokens: 1_000,
      },
      {
        concurrency: { mean: 2, peak: 2, targetOverlap: 1 },
        saturated: true,
        now: 60_500,
      },
    );
    expect(limit.value).toBe(1);
    expect(stall.change).toBeUndefined();
    expect(stall.probeFailure?.reason).toBe("slower");
    expect(Number.isFinite(stall.probeFailure?.ratio)).toBe(true);
  });

  it("POC-936-5: aborts acquire() waiter and prunes endpoint when work.chain aborts independently", async () => {
    const queue = new ModelQueue(() => fixed(1));
    const occupancy = vi.spyOn(Occupancy.prototype, "record");
    try {
      const holder = await queue.acquire(codex, run("holder"), signal);
      const chain = new AbortController();
      const outer = new AbortController();
      const chainedWaiter = track(
        queue.acquire(
          codex,
          { ...call("memory", "step-1"), chain: chain.signal },
          outer.signal,
        ),
      );
      await flush();
      expect(queue.healthSummary(codex.computerId).lanes[0]!.queue_depth).toBe(
        1,
      );

      // Abort work.chain without aborting the outer request signal.
      const reason = new Error("chain cancelled independently");
      chain.abort(reason);
      await flush();

      expect(chainedWaiter.value).toBeUndefined();
      expect(chainedWaiter.error).toBe(reason);
      expect(queue.healthSummary(codex.computerId).lanes[0]!.queue_depth).toBe(
        0,
      );

      holder.release(done);
      await flush();

      const idleOccupancy = occupancy.mock.contexts.at(-1);
      const fresh = await queue.acquire(codex, run("fresh"), signal);
      expect(occupancy.mock.contexts.at(-1)).not.toBe(idleOccupancy);
      fresh.release(done);

      // An already-aborted chain must reject immediately without enqueuing.
      await expect(
        queue.acquire(
          codex,
          { ...call("memory", "step-2"), chain: chain.signal },
          outer.signal,
        ),
      ).rejects.toBe(reason);
    } finally {
      occupancy.mockRestore();
    }
  });

  it("POC-936-4: defers lease.suspend() slot release until active borrowers finish", async () => {
    const queue = new ModelQueue(() => fixed(1));
    const l1 = await queue.acquire(codex, run("l1"), signal);
    const borrow1 = l1.borrow();
    const l2 = track(queue.acquire(codex, run("l2"), signal));
    await flush();

    // Suspending while a borrower still uses the slot must not over-admit l2.
    l1.suspend();
    await flush();
    expect(l1.suspended).toBe(false);
    expect(l2.value).toBeUndefined();
    expect(queue.healthSummary(codex.computerId).lanes[0]).toMatchObject({
      active_leases: 1,
      suspended_leases: 0,
      queue_depth: 1,
    });

    // Once the last borrower releases, the deferred suspend executes and admits l2.
    borrow1.release(done);
    await flush();
    expect(l1.suspended).toBe(true);
    expect(l2.value).toBeDefined();
    expect(queue.healthSummary(codex.computerId).lanes[0]).toMatchObject({
      active_leases: 1,
      suspended_leases: 1,
      queue_depth: 0,
    });

    l2.value!.release(done);
    l1.release(done);
    await flush();
    expect(queue.healthSummary(codex.computerId).lanes[0]).toMatchObject({
      active_leases: 0,
      suspended_leases: 0,
      queue_depth: 0,
    });
  });

  it("cancels a deferred suspend if resume() or release() arrives before borrowers finish", async () => {
    const queue = new ModelQueue(() => fixed(1));

    // Case 1: resume() cancels pending suspend and retains the active slot.
    const l1 = await queue.acquire(codex, run("l1"), signal);
    const b1 = l1.borrow();
    const l2 = track(queue.acquire(codex, run("l2"), signal));
    l1.suspend();
    await l1.resume();
    b1.release(done);
    await flush();
    expect(l1.suspended).toBe(false);
    expect(l2.value).toBeUndefined();
    l1.release(done);
    await flush();
    expect(l2.value).toBeDefined();

    // Case 2: release() cancels pending suspend and finishes cleanly when borrower ends.
    const b2 = l2.value!.borrow();
    l2.value!.suspend();
    l2.value!.release(done);
    await flush();
    expect(queue.healthSummary(codex.computerId).lanes[0]!.active_leases).toBe(
      1,
    );
    b2.release(done);
    await flush();
    expect(queue.healthSummary(codex.computerId).lanes[0]).toMatchObject({
      active_leases: 0,
      suspended_leases: 0,
    });
  });
});
