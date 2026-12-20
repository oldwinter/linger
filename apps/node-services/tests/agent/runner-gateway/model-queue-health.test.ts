import { describe, expect, it, vi } from "vitest";

import {
  endpointConcurrency,
  ModelQueue,
} from "../../../src/agent/runner-gateway/model-queue.js";
import { PASSTHROUGH_MODEL_QUEUE_CONCURRENCY } from "../../../src/agent/runner-gateway/model-queue-config.js";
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

  it("accepts a user-configured concurrency above any former global cap while preserving the interactive reserve consistently", async () => {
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
    const endpoint = {
      computerId: "local",
      runtimeType: "pi" as const,
      model: "localmodels-lib-qwen/qwen",
    };
    const signal = new AbortController().signal;
    // 11 background calls fill the soft limit (12 - 1), leaving slot 12 reserved for interactive work.
    const backgroundLeases = await Promise.all(
      Array.from({ length: 11 }, (_, index) =>
        queue.acquire(
          endpoint,
          {
            kind: "memory",
            priority: 40,
            key: `configured-bg-${index}`,
            botId: "bot-configured",
          },
          signal,
        ),
      ),
    );
    let twelfthBgAdmitted = false;
    const twelfthBgPromise = queue
      .acquire(
        endpoint,
        {
          kind: "memory",
          priority: 40,
          key: "configured-bg-11",
          botId: "bot-configured",
        },
        signal,
      )
      .then((lease) => {
        twelfthBgAdmitted = true;
        return lease;
      });
    await Promise.resolve();
    expect(twelfthBgAdmitted).toBe(false);
    // Health admission_block agrees with waiterCap (soft limit = 11).
    expect(queue.healthSummary("local").lanes[0]).toMatchObject({
      mode: "protected",
      active_leases: 11,
      queue_depth: 1,
      desired_concurrency: 12,
      admission_block: {
        reason: "concurrency_limit",
        running: 11,
        waiting: 1,
      },
    });
    // Interactive work takes the 12th slot immediately above the background waiter.
    const interactiveLease = await queue.acquire(
      endpoint,
      {
        kind: "chat",
        priority: INTERACTIVE_PRIORITY,
        key: "configured-chat-12",
        botId: "bot-configured",
      },
      signal,
    );
    expect(queue.healthSummary("local").lanes[0]).toMatchObject({
      active_leases: 12,
      queue_depth: 1,
      desired_concurrency: 12,
    });
    interactiveLease.release({ outcome: "completed" });
    backgroundLeases[0]!.release({ outcome: "completed" });
    const twelfthBg = await twelfthBgPromise;
    expect(twelfthBgAdmitted).toBe(true);
    twelfthBg.release({ outcome: "completed" });
    for (const lease of backgroundLeases.slice(1)) {
      lease.release({ outcome: "completed" });
    }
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

  it("passes Magpie-proxied codex/claude link=api conversations through immediately post-restart with zero queueing and zero cross-room overload coupling", async () => {
    const now = 10_000;
    const queue = new ModelQueue(
      (endpoint) =>
        endpointConcurrency(
          [{ id: endpoint.model, link: "api", isDefault: true }],
          undefined,
          endpoint.model,
          1,
          endpoint.runtimeType,
        ),
      () => now,
      undefined,
      undefined,
      () => true,
      () => 20_000,
      undefined,
      1,
    );
    const codexEp = {
      computerId: "mac-local",
      runtimeType: "codex" as const,
      model: "gpt-6.3-astra",
    };
    const claudeEp = {
      computerId: "mac-local",
      runtimeType: "claude" as const,
      model: "claude-sonnet-4",
    };
    expect(
      endpointConcurrency(
        [{ id: "gpt-6.3-astra", link: "api", isDefault: true }],
        undefined,
        "gpt-6.3-astra",
        1,
        "codex",
      ),
    ).toEqual(PASSTHROUGH_MODEL_QUEUE_CONCURRENCY);

    const signal = new AbortController().signal;
    const onWaitRoom1 = vi.fn();
    const onWaitRoom2 = vi.fn();
    const onWaitRoom3 = vi.fn();

    // Two different rooms start long-running Codex chats right after restart (16:18 incident repro).
    const [room1, room2, claudeRoom] = await Promise.all([
      queue.acquire(
        codexEp,
        {
          kind: "chat",
          priority: INTERACTIVE_PRIORITY,
          key: "room-linger",
          botId: "bot-shared",
        },
        signal,
        onWaitRoom1,
      ),
      queue.acquire(
        codexEp,
        {
          kind: "chat",
          priority: INTERACTIVE_PRIORITY,
          key: "room-control-center",
          botId: "bot-shared",
        },
        signal,
        onWaitRoom2,
      ),
      queue.acquire(
        claudeEp,
        {
          kind: "chat",
          priority: INTERACTIVE_PRIORITY,
          key: "room-claude",
          botId: "bot-shared",
        },
        signal,
        onWaitRoom3,
      ),
    ]);

    expect(room1.queuedMs).toBe(0);
    expect(room2.queuedMs).toBe(0);
    expect(claudeRoom.queuedMs).toBe(0);
    expect(onWaitRoom1).not.toHaveBeenCalled();
    expect(onWaitRoom2).not.toHaveBeenCalled();
    expect(onWaitRoom3).not.toHaveBeenCalled();

    // Suspend + resume on a passthrough lease never queues or emits onQueueWait.
    room1.suspend();
    const onResumeWait = vi.fn();
    await room1.resume(signal, onResumeWait);
    expect(onResumeWait).not.toHaveBeenCalled();

    // 429 rate_limit and latency spikes on one cloud call never trigger cooldown or block sibling conversations.
    queue.observe(codexEp, { type: "overload", reason: "rate_limit" });
    queue.observe(codexEp, {
      type: "latency",
      source: "run",
      latencyMs: 45_000,
      endedMsAgo: 0,
      workTokens: 4_000,
    });
    const onWaitRoom4 = vi.fn();
    const room4 = await queue.acquire(
      codexEp,
      {
        kind: "chat",
        priority: INTERACTIVE_PRIORITY,
        key: "room-after-429",
        botId: "bot-shared",
      },
      signal,
      onWaitRoom4,
    );
    expect(room4.queuedMs).toBe(0);
    expect(onWaitRoom4).not.toHaveBeenCalled();

    // Health summary clearly marks passthrough lanes with zero waiting and no admission block.
    const health = queue.healthSummary("mac-local");
    expect(health.total_active_leases).toBe(4);
    expect(health.total_waiting).toBe(0);
    const codexLane = health.lanes.find((l) => l.runtime_type === "codex")!;
    expect(codexLane).toMatchObject({
      mode: "passthrough",
      active_leases: 3,
      queue_depth: 0,
      concurrency_limit: 0,
      concurrency_max: 0,
      overload_cooldown_active: false,
      quiet_window_active: false,
      paused: false,
      waiting_items: [],
    });
    expect(codexLane.admission_block).toBeUndefined();
    expect(codexLane.desired_concurrency).toBeUndefined();
    expect(queue.pause(codexEp)).toBe(false);
    expect(queue.resume(codexEp)).toBe(false);
    expect(queue.cancelWaiting(codexEp, "room-linger")).toBe(false);

    room1.release({ outcome: "completed" });
    room2.release({ outcome: "completed" });
    claudeRoom.release({ outcome: "completed" });
    room4.release({ outcome: "completed" });
    expect(queue.healthSummary("mac-local").total_active_leases).toBe(0);
  });

  it("releases bot active capacity on performSuspend for local Pi lanes without leaking or double-decrementing", async () => {
    const queue = new ModelQueue(
      () => ({ initial: 4, max: 4, pinned: true }),
      Date.now,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
    );
    const localPi = {
      computerId: "local",
      runtimeType: "pi" as const,
      model: "localmodels-lib-qwen/qwen",
    };
    const signal = new AbortController().signal;

    const first = await queue.acquire(
      localPi,
      {
        kind: "chat",
        priority: INTERACTIVE_PRIORITY,
        key: "pi-1",
        botId: "bot-pi",
      },
      signal,
    );
    let secondAdmitted = false;
    const secondPromise = queue
      .acquire(
        localPi,
        {
          kind: "chat",
          priority: INTERACTIVE_PRIORITY,
          key: "pi-2",
          botId: "bot-pi",
        },
        signal,
      )
      .then((lease) => {
        secondAdmitted = true;
        return lease;
      });
    await Promise.resolve();
    expect(secondAdmitted).toBe(false);

    // Suspending first frees bot-pi's slot so second enters immediately instead of leaking capacity.
    first.suspend();
    const second = await secondPromise;
    expect(secondAdmitted).toBe(true);

    // Releasing first while suspended must NOT decrement bot-pi's active count held by second.
    first.release({ outcome: "operation.cancelled" });
    let thirdAdmitted = false;
    const thirdPromise = queue
      .acquire(
        localPi,
        {
          kind: "chat",
          priority: INTERACTIVE_PRIORITY,
          key: "pi-3",
          botId: "bot-pi",
        },
        signal,
      )
      .then((lease) => {
        thirdAdmitted = true;
        return lease;
      });
    await Promise.resolve();
    expect(thirdAdmitted).toBe(false);

    second.release({ outcome: "completed" });
    const third = await thirdPromise;
    expect(thirdAdmitted).toBe(true);
    third.release({ outcome: "completed" });
  });
});
