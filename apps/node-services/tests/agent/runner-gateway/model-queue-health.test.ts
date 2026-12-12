import { describe, expect, it } from "vitest";

import { ModelQueue } from "../../../src/agent/runner-gateway/model-queue.js";
import { INTERACTIVE_PRIORITY } from "../../../src/model-tasks.js";

describe("ModelQueue.healthSummary", () => {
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
