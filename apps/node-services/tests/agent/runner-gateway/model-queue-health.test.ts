import { describe, expect, it, vi } from "vitest";

import { ModelQueue } from "../../../src/agent/runner-gateway/model-queue.js";
import { INTERACTIVE_PRIORITY } from "../../../src/model-tasks.js";

describe("ModelQueue.healthSummary", () => {
  it("runs three desired lanes per Bot and exposes the fourth waiter", async () => {
    const asked = vi.fn();
    const queue = new ModelQueue(
      () => ({ initial: 12, max: 12 }),
      Date.now,
      asked,
      undefined,
      undefined,
      undefined,
      undefined,
      3,
    );
    const endpoint = { computerId: "local", runtimeType: "codex" as const };
    const signal = new AbortController().signal;
    const botA = await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        queue.acquire(
          endpoint,
          {
            kind: "memory",
            priority: 40,
            key: `bot-a-${index}`,
            botId: "bot-a",
          },
          signal,
        ),
      ),
    );
    const waiting = queue.acquire(
      endpoint,
      {
        kind: "memory",
        priority: 40,
        key: "bot-a-3",
        botId: "bot-a",
      },
      signal,
    );
    const otherBot = await queue.acquire(
      endpoint,
      {
        kind: "memory",
        priority: 40,
        key: "bot-b-0",
        botId: "bot-b",
      },
      signal,
    );
    expect(queue.healthSummary("local").lanes[0]).toMatchObject({
      active_leases: 4,
      queue_depth: 1,
      desired_concurrency: 3,
      admission_block: {
        reason: "concurrency_limit",
        running: 3,
        waiting: 1,
      },
    });
    expect(asked).not.toHaveBeenCalled();
    botA[0]!.release({ outcome: "completed" });
    const fourth = await waiting;
    fourth.release({ outcome: "completed" });
    for (const lease of botA.slice(1)) lease.release({ outcome: "completed" });
    otherBot.release({ outcome: "completed" });
  });

  it("accepts a user-configured concurrency above any former global cap", async () => {
    const queue = new ModelQueue(
      () => ({ initial: 12, max: 12 }),
      Date.now,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      12,
    );
    const endpoint = { computerId: "local", runtimeType: "codex" as const };
    const signal = new AbortController().signal;
    const leases = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        queue.acquire(
          endpoint,
          {
            kind: "memory",
            priority: 40,
            key: `configured-${index}`,
            botId: "bot-configured",
          },
          signal,
        ),
      ),
    );
    expect(queue.healthSummary("local").lanes[0]).toMatchObject({
      active_leases: 12,
      queue_depth: 0,
      desired_concurrency: 12,
    });
    for (const lease of leases) lease.release({ outcome: "completed" });
  });

  it("shows the admission gate and lets an owner cancel or resume visible waiters", async () => {
    const queue = new ModelQueue(() => ({ initial: 1, max: 1 }), Date.now);
    const endpoint = {
      computerId: "local",
      runtimeType: "codex" as const,
    };
    const signal = new AbortController().signal;
    const first = await queue.acquire(
      endpoint,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "first" },
      signal,
    );
    const canceled = queue.acquire(
      endpoint,
      { kind: "memory", priority: INTERACTIVE_PRIORITY + 20, key: "cancel-me" },
      signal,
    );
    await Promise.resolve();
    const blocked = queue.healthSummary("local").lanes[0]!;
    expect(blocked.admission_block).toMatchObject({
      reason: "concurrency_limit",
      running: 1,
      waiting: 1,
    });
    expect(blocked.waiting_items).toEqual([
      expect.objectContaining({ key: "cancel-me", kind: "memory" }),
    ]);
    expect(queue.cancelWaiting(endpoint, "cancel-me")).toBe(true);
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });

    queue.pause(endpoint);
    const paused = queue.acquire(
      endpoint,
      { kind: "chat", priority: INTERACTIVE_PRIORITY, key: "paused" },
      signal,
    );
    await Promise.resolve();
    expect(queue.healthSummary("local").lanes[0]).toMatchObject({
      paused: true,
      admission_block: { reason: "user_paused" },
    });
    first.release({ outcome: "completed" });
    expect(queue.resume(endpoint)).toBe(true);
    const resumed = await paused;
    resumed.release({ outcome: "completed" });
  });

  it("puts work ahead of 128 idle models without pruning learned limits", async () => {
    const queue = new ModelQueue(() => ({ initial: 1, max: 1 }), Date.now);
    const endpoint = (name: string) => ({
      computerId: "local",
      runtimeType: "pi" as const,
      model: `localmodels-lib-${name}/demo`,
    });
    const acquire = (name: string, key: string) =>
      queue.acquire(
        endpoint(name),
        { kind: "chat", priority: INTERACTIVE_PRIORITY, key },
        new AbortController().signal,
      );
    const done = { outcome: "completed" };
    for (let i = 0; i < 128; i++)
      (await acquire(String(i), "idle")).release(done);
    const first = await acquire("z-active", "a");
    const second = await acquire("z-busy", "b");
    const queued = acquire("z-busy", "c");
    const summary = queue.healthSummary("local");
    expect(summary.lanes).toHaveLength(128);
    expect(summary).toMatchObject({ total_active_leases: 2, total_waiting: 1 });
    expect(summary.lanes.slice(0, 2).map((lane) => lane.model)).toEqual([
      endpoint("z-busy").model,
      endpoint("z-active").model,
    ]);
    const extra = await Promise.all(
      Array.from({ length: 128 }, (_, i) => acquire(String(i), "live")),
    );
    const full = queue.healthSummary("local");
    expect(full.lanes).toHaveLength(128);
    expect(full.total_active_leases).toBe(130);
    expect(full.total_waiting).toBe(1);
    expect(full.lanes[0]!.model).toBe(endpoint("z-busy").model);
    for (const lease of extra) lease.release(done);
    queue.rejectWaiters("local", new Error("offline"));
    await expect(queued).rejects.toThrow("offline");
    first.release(done);
    second.release(done);
    const resumed = await acquire("z-busy", "retry");
    expect(queue.healthSummary().lanes[0]).toMatchObject({
      model: endpoint("z-busy").model,
      queue_depth: 0,
      active_leases: 1,
    });
    resumed.release(done);
  });

  it("reports active leases, waiting queue depth, adaptive cap, overload cooldown, quiet window, and filters by computerId without mutating state", async () => {
    let now = 10_000;
    const queue = new ModelQueue(
      (endpoint) =>
        endpoint.computerId === "comp-mac"
          ? { min: 1, max: 4, initial: 1 }
          : { min: 1, max: 2, initial: 2 },
      () => now,
      undefined,
      undefined,
      undefined,
      (endpoint) => (endpoint.computerId === "comp-win" ? 5_000 : 0),
    );
    const endpointA = {
      computerId: "comp-mac",
      runtimeType: "pi" as const,
      model: "qwen3-14b",
    };
    const endpointB = {
      computerId: "comp-win",
      runtimeType: "pi" as const,
      model: "qwen3-8b",
    };

    const ac1 = new AbortController();
    const lease1 = await queue.acquire(
      endpointA,
      { kind: "chat", key: "chat-1", priority: INTERACTIVE_PRIORITY },
      ac1.signal,
    );
    const waiterController = new AbortController();
    const pendingLease = queue.acquire(
      endpointA,
      { kind: "memory", key: "mem-1", priority: INTERACTIVE_PRIORITY + 20 },
      waiterController.signal,
    );
    const acB = new AbortController();
    const leaseB = await queue.acquire(
      endpointB,
      {
        kind: "chat",
        key: "chat-2",
        priority: INTERACTIVE_PRIORITY,
        affinity: "session-b",
      },
      acB.signal,
    );

    queue.observe(endpointA, { type: "overload", reason: "transient" });
    // Releasing the interactive lease on endpointB opens the post-interactive quiet window.
    leaseB.release({ outcome: "completed" });

    const allSummary = queue.healthSummary();
    expect(allSummary.available).toBe(true);
    expect(allSummary.total_active_leases).toBe(1);
    expect(allSummary.total_waiting).toBe(1);
    expect(allSummary.lanes).toHaveLength(2);

    const macSummary = queue.healthSummary("comp-mac");
    expect(macSummary.total_active_leases).toBe(1);
    expect(macSummary.total_waiting).toBe(1);
    expect(macSummary.lanes).toHaveLength(1);
    expect(macSummary.lanes[0]!.computer_id).toBe("comp-mac");
    expect(macSummary.lanes[0]!.active_leases).toBe(1);
    expect(macSummary.lanes[0]!.queue_depth).toBe(1);
    expect(macSummary.lanes[0]!.concurrency_limit).toBe(1);
    expect(macSummary.lanes[0]!.overload_cooldown_active).toBe(true);
    expect(macSummary.lanes[0]!.cooldown_remaining_ms).toBeGreaterThan(0);

    const winSummary = queue.healthSummary("comp-win");
    expect(winSummary.lanes).toHaveLength(1);
    expect(winSummary.lanes[0]!.quiet_window_active).toBe(true);
    expect(winSummary.lanes[0]!.quiet_window_remaining_ms).toBe(5_000);

    now += 6_000;
    const winAfter = queue.healthSummary("comp-win");
    expect(winAfter.lanes[0]!.quiet_window_active).toBe(false);

    waiterController.abort(new Error("done"));
    await expect(pendingLease).rejects.toThrow();
    lease1.release({ outcome: "completed" });
  });
});
