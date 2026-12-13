import { describe, expect, it, vi } from "vitest";
import {
  RESTART_RESTORE_RUNTIME_READY_GRACE_MS,
  restoreRecentlyUsedContexts,
  type RestartRestoreAdmission,
  type RestartRestoreDeps,
} from "../../../src/agent/executor/restart-restore.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { LocalRuntimeAdmissionUnavailableError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import {
  isRestartRestoreIneligibleFailure,
  isRestartRestoreRuntimeUnavailableFailure,
} from "../../../src/agent/executor/application.js";

const ref = (room: string): ExecutionContextRef => ({
  kind: "meta",
  agentId: "agent-1",
  roomId: room,
});
const keyOf = (room: string) => encodeExecutionContextRef(ref(room));

interface Logged {
  readonly level: string;
  readonly event: string;
  readonly fields?: Record<string, unknown>;
}

const harness = (
  overrides: Partial<RestartRestoreDeps> & {
    readonly keys?: readonly string[];
  } = {},
) => {
  const logs: Logged[] = [];
  const logger: AgentLogger = {
    log(level, event, fields) {
      logs.push({ level, event, fields: fields });
    },
    child() {
      return logger;
    },
  };
  const controller = new AbortController();
  const listeners = new Set<(computerId: string) => void>();
  const deps: RestartRestoreDeps = {
    listRecentlyUsed: vi.fn(async () => overrides.keys ?? []),
    restore: vi.fn(async () => ({ status: "restored" as const })),
    admit: vi.fn(
      async (): Promise<RestartRestoreAdmission> => ({
        status: "eligible",
      }),
    ),
    isRecoverableFailure: vi.fn(() => false),
    subscribeLocalComputerReady: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    logger,
    signal: controller.signal,
    retryDelayMs: 0,
    ...overrides,
  };
  return {
    deps,
    logs,
    controller,
    fireReady: (computerId: string) => {
      for (const listener of [...listeners]) listener(computerId);
    },
    subscribers: () => listeners.size,
  };
};

const eventsOf = (logs: readonly Logged[], event: string) =>
  logs.filter((entry) => entry.event === event);

describe("restart Context restore orchestration", () => {
  it("restores most recent first, with at most twenty in flight", async () => {
    const keys = Array.from({ length: 25 }, (_, index) =>
      keyOf(`room-${index}`),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const started: string[] = [];
    const resolvers: Array<() => void> = [];
    const { deps, logs } = harness({
      keys,
      restore: vi.fn((target) => {
        started.push(encodeExecutionContextRef(target));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<{ status: "restored" }>((resolve) =>
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ status: "restored" });
          }),
        );
      }),
    });
    const running = restoreRecentlyUsedContexts(deps);
    await vi.waitFor(() => expect(started).toHaveLength(20));
    expect(maxInFlight).toBe(20);
    while (started.length < keys.length || resolvers.length > 0) {
      await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(0));
      resolvers.shift()!();
    }
    await running;
    expect(started).toEqual(keys);
    expect(maxInFlight).toBe(20);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({
      candidateCount: 25,
      restoredCount: 25,
      skippedCount: 0,
      ineligibleCount: 0,
      offlineCount: 0,
      failedCount: 0,
    });
  });

  it("never claims Contexts whose Agent is no longer eligible", async () => {
    const { deps } = harness({
      keys: [keyOf("ineligible-room")],
      admit: vi.fn(async () => ({ status: "ineligible" as const })),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).not.toHaveBeenCalled();
  });

  it("parks an offline Computer and restores its Contexts once when it becomes ready", async () => {
    const keys = [keyOf("offline-a"), keyOf("offline-b")];
    let online = false;
    const { deps, fireReady, subscribers, logs } = harness({
      keys,
      admit: vi.fn(
        async (): Promise<RestartRestoreAdmission> =>
          online
            ? { status: "eligible" }
            : { status: "offline", computerId: "computer-1" },
      ),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).not.toHaveBeenCalled();
    expect(subscribers()).toBe(1);

    fireReady("another-computer");
    expect(deps.restore).not.toHaveBeenCalled();
    online = true;
    fireReady("computer-1");
    await vi.waitFor(() => expect(deps.restore).toHaveBeenCalledTimes(2));
    expect(subscribers()).toBe(0);
    fireReady("computer-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.restore).toHaveBeenCalledTimes(2);
    expect(
      eventsOf(logs, "manager.restart_restore_deferred_restored")[0]?.fields,
    ).toMatchObject({
      computerId: "computer-1",
      count: 2,
      restoredCount: 2,
    });
  });

  it("drops parked Contexts once the recently-used window has passed", async () => {
    vi.useFakeTimers();
    try {
      const { deps, fireReady, subscribers } = harness({
        keys: [keyOf("offline-for-days")],
        admit: vi.fn(async () => ({
          status: "offline" as const,
          computerId: "computer-1",
        })),
        windowMs: 60_000,
      });
      await restoreRecentlyUsedContexts(deps);
      expect(subscribers()).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(subscribers()).toBe(0);
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.admit).toHaveBeenCalledTimes(1);
      expect(deps.restore).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not restore a parked Context whose Agent became ineligible before the ready event", async () => {
    let placement: RestartRestoreAdmission = {
      status: "offline",
      computerId: "computer-1",
    };
    const { deps, fireReady, logs } = harness({
      keys: [keyOf("switched")],
      admit: vi.fn(async () => placement),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).not.toHaveBeenCalled();

    placement = { status: "ineligible" };
    fireReady("computer-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.restore).not.toHaveBeenCalled();
    expect(deps.admit).toHaveBeenCalledTimes(2);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
  });

  it("re-parks a Context under its new Computer when it is still offline at the ready event", async () => {
    let computerId = "computer-1";
    let online = false;
    const { deps, fireReady, subscribers } = harness({
      keys: [keyOf("moved")],
      admit: vi.fn(
        async (): Promise<RestartRestoreAdmission> =>
          online ? { status: "eligible" } : { status: "offline", computerId },
      ),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(subscribers()).toBe(1);

    computerId = "computer-2";
    fireReady("computer-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.restore).not.toHaveBeenCalled();
    expect(subscribers()).toBe(1);
    // The re-park is not restored by the old Computer's ready event again.
    fireReady("computer-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.restore).not.toHaveBeenCalled();

    online = true;
    fireReady("computer-2");
    await vi.waitFor(() => expect(deps.restore).toHaveBeenCalledTimes(1));
    expect(subscribers()).toBe(0);
  });

  it("re-admits before each recoverable retry and stops when the retry is ineligible", async () => {
    let placement: RestartRestoreAdmission = { status: "eligible" };
    const { deps, logs } = harness({
      keys: [keyOf("retry-switched")],
      admit: vi.fn(async () => placement),
      restore: vi.fn(async () => {
        // The Agent becomes ineligible while the first attempt runs.
        placement = { status: "ineligible" };
        return { status: "failed" as const, error: new Error("offline") };
      }),
      isRecoverableFailure: vi.fn(() => true),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.admit).toHaveBeenCalledTimes(2);
    expect(deps.restore).toHaveBeenCalledTimes(1);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({ ineligibleCount: 1, failedCount: 0 });
  });

  it("retries a recoverable failure once and does not retry a non-recoverable one", async () => {
    const recoverable = harness({
      keys: [keyOf("recoverable")],
      restore: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          error: new Error("offline"),
        })
        .mockResolvedValueOnce({ status: "restored" }),
      isRecoverableFailure: vi.fn(() => true),
    });
    await restoreRecentlyUsedContexts(recoverable.deps);
    expect(recoverable.deps.restore).toHaveBeenCalledTimes(2);
    expect(
      eventsOf(recoverable.logs, "manager.restart_restore_failed"),
    ).toHaveLength(0);

    const fatal = harness({
      keys: [keyOf("fatal")],
      restore: vi.fn(async () => ({
        status: "failed" as const,
        error: new Error("bad identity"),
      })),
      isRecoverableFailure: vi.fn(() => false),
    });
    await restoreRecentlyUsedContexts(fatal.deps);
    expect(fatal.deps.restore).toHaveBeenCalledTimes(1);
    const warnings = eventsOf(fatal.logs, "manager.restart_restore_failed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({ contextKey: keyOf("fatal") });
  });

  it("logs other list failures once as a warning and does not retry", async () => {
    const { deps, logs } = harness({
      listRecentlyUsed: vi.fn(async () => {
        throw new Error("TeamHub unavailable");
      }),
    });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.listRecentlyUsed).toHaveBeenCalledTimes(1);
    expect(eventsOf(logs, "manager.restart_restore_list_failed")).toHaveLength(
      1,
    );
  });

  it("skips undecodable keys without restoring them", async () => {
    const { deps } = harness({ keys: ["not-a-key", keyOf("valid")] });
    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).toHaveBeenCalledTimes(1);
    expect(deps.restore).toHaveBeenCalledWith(ref("valid"));
  });

  it("stops scheduling new restores after the shutdown signal aborts", async () => {
    const keys = [keyOf("a"), keyOf("b"), keyOf("c")];
    const holder: { controller?: AbortController } = {};
    const { deps, controller } = harness({
      keys,
      concurrency: 1,
      restore: vi.fn(async () => {
        holder.controller?.abort();
        return { status: "restored" as const };
      }),
    });
    holder.controller = controller;
    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).toHaveBeenCalledTimes(1);
  });

  it("removes its abort listener once restore completes with no parked Contexts", async () => {
    const { deps, controller } = harness({ keys: [keyOf("done-room")] });
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    await restoreRecentlyUsedContexts(deps);
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), {
      once: true,
    });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("restores 100% of Contexts when daemon connects early, reconnects mid-probe, and reports antigravity ready 22s later", async () => {
    vi.useFakeTimers();
    try {
      const codexKey = keyOf("codex-room");
      const agyKeys = Array.from({ length: 12 }, (_, index) =>
        keyOf(`agy-room-${index}`),
      );
      const keys = [codexKey, ...agyKeys];
      let computerOnline = false;
      const readyRuntimes = new Set<string>();
      const runtimeForKey = (contextKey: string) =>
        contextKey === codexKey ? "codex" : "antigravity";

      const restoredKeys: string[] = [];
      const { deps, fireReady, subscribers, logs } = harness({
        keys,
        admit: vi.fn(async (target): Promise<RestartRestoreAdmission> => {
          if (!computerOnline) {
            return { status: "offline", computerId: "computer-1" };
          }
          const runtime = runtimeForKey(encodeExecutionContextRef(target));
          if (!readyRuntimes.has(runtime)) {
            return { status: "runtime_unavailable", computerId: "computer-1" };
          }
          return { status: "eligible" };
        }),
        restore: vi.fn(async (target) => {
          restoredKeys.push(encodeExecutionContextRef(target));
          return { status: "restored" as const };
        }),
      });

      // t=0s: daemon offline -> all 13 parked.
      await restoreRecentlyUsedContexts(deps);
      expect(deps.restore).not.toHaveBeenCalled();
      expect(subscribers()).toBe(1);

      // t=5s: daemon connects with only codex ready; antigravity is still probing.
      await vi.advanceTimersByTimeAsync(5_000);
      computerOnline = true;
      readyRuntimes.add("codex");
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(restoredKeys).toEqual([codexKey]);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(subscribers()).toBe(1);

      // t=12s: daemon disconnects and reconnects during local_server.resume,
      // still before antigravity cold probe finishes.
      await vi.advanceTimersByTimeAsync(7_000);
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(restoredKeys).toEqual([codexKey]);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(subscribers()).toBe(1);

      // t=25s (20s after first connect): runtime.diagnostic reports antigravity ready.
      await vi.advanceTimersByTimeAsync(13_000);
      readyRuntimes.add("antigravity");
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);

      expect(restoredKeys).toHaveLength(keys.length);
      expect(new Set(restoredKeys)).toEqual(new Set(keys));
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(subscribers()).toBe(0);
      const deferredLogs = eventsOf(
        logs,
        "manager.restart_restore_deferred_restored",
      );
      expect(deferredLogs.at(-1)?.fields).toMatchObject({
        computerId: "computer-1",
        count: agyKeys.length,
        restoredCount: agyKeys.length,
        failedCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries reactive LocalRuntimeAdmissionUnavailableError across a 22s cold probe and wakes early on ready", async () => {
    vi.useFakeTimers();
    try {
      let runtimeReady = false;
      const { deps, fireReady, logs, subscribers } = harness({
        keys: [keyOf("delayed-agy")],
        retryDelayMs: undefined,
        runtimeReadyGraceMs: RESTART_RESTORE_RUNTIME_READY_GRACE_MS,
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        isRecoverableFailure: () => true,
        restore: vi.fn(async () => {
          if (!runtimeReady) {
            return {
              status: "failed" as const,
              error: new LocalRuntimeAdmissionUnavailableError(),
            };
          }
          return { status: "restored" as const };
        }),
      });

      const running = restoreRecentlyUsedContexts(deps);
      // Still failing at t=14s (past old 5s single retry).
      await vi.advanceTimersByTimeAsync(15_000);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // Becomes ready at t=22s and daemon fires runtime diagnostics ready.
      await vi.advanceTimersByTimeAsync(7_000);
      runtimeReady = true;
      fireReady("computer-1");
      await running;

      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(
        eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
      ).toMatchObject({
        candidateCount: 1,
        restoredCount: 1,
        failedCount: 0,
      });
      expect(subscribers()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails permanently unavailable runtimes once the grace window expires and releases all listeners", async () => {
    vi.useFakeTimers();
    try {
      const { deps, logs, subscribers, controller } = harness({
        keys: [keyOf("missing-runtime")],
        runtimeReadyGraceMs: 30_000,
        admit: vi.fn(async () => ({
          status: "runtime_unavailable" as const,
          computerId: "computer-1",
        })),
      });
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

      await restoreRecentlyUsedContexts(deps);
      expect(deps.restore).not.toHaveBeenCalled();
      expect(subscribers()).toBe(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(29_999);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(1);
      expect(subscribers()).toBe(0);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-parks as offline when Computer disconnects before runtime grace window expires", async () => {
    vi.useFakeTimers();
    try {
      let admission: RestartRestoreAdmission = {
        status: "runtime_unavailable",
        computerId: "computer-1",
      };
      const { deps, fireReady, logs, subscribers } = harness({
        keys: [keyOf("laptop-slept")],
        runtimeReadyGraceMs: 10_000,
        admit: vi.fn(async () => admission),
      });

      await restoreRecentlyUsedContexts(deps);
      expect(subscribers()).toBe(1);

      // Laptop disconnects before the 10s grace timer expires.
      admission = { status: "offline", computerId: "computer-1" };
      await vi.advanceTimersByTimeAsync(10_000);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(subscribers()).toBe(1);

      // Laptop wakes up 5 minutes later with runtime ready.
      await vi.advanceTimersByTimeAsync(300_000);
      admission = { status: "eligible" };
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);

      expect(deps.restore).toHaveBeenCalledTimes(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(subscribers()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies deterministic TeamHub 409 AGENT_RUNTIME_CONFLICT as ineligible without retrying or warning", async () => {
    const conflict = new TeamHubRuntimeStateError(
      409,
      "Agent Runtime State conflicts with the request",
      "AGENT_RUNTIME_CONFLICT",
      false,
    );
    const { deps, logs } = harness({
      keys: [keyOf("terminated-task")],
      restore: vi.fn(async () => ({
        status: "failed" as const,
        error: conflict,
      })),
      isIneligibleFailure: isRestartRestoreIneligibleFailure,
      isRecoverableFailure: () => true,
      retryDelayMs: 5_000,
    });

    await restoreRecentlyUsedContexts(deps);

    expect(deps.restore).toHaveBeenCalledTimes(1);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({
      candidateCount: 1,
      restoredCount: 0,
      ineligibleCount: 1,
      failedCount: 0,
    });
  });

  it("avoids lost wakeups when ready fires while admit() is awaiting", async () => {
    let runtimeReady = false;
    let firstAdmit = true;
    const holder: { fireReady?: (computerId: string) => void } = {};
    const { deps, fireReady, subscribers, logs } = harness({
      keys: [keyOf("racing-ready")],
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        if (firstAdmit) {
          firstAdmit = false;
          // Simulate runtime diagnostics arriving while admit() was awaiting.
          await Promise.resolve();
          runtimeReady = true;
          holder.fireReady?.("computer-1");
          return { status: "runtime_unavailable", computerId: "computer-1" };
        }
        return runtimeReady
          ? { status: "eligible" }
          : { status: "runtime_unavailable", computerId: "computer-1" };
      }),
    });
    holder.fireReady = fireReady;

    await restoreRecentlyUsedContexts(deps);

    expect(deps.restore).toHaveBeenCalledTimes(1);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    expect(subscribers()).toBe(0);
  });
});
