import { describe, expect, it, vi } from "vitest";
import {
  isIneligibleRestartRestoreFailure,
  isRecoverableContextRestoreFailure,
  isRestartRestoreRuntimeUnavailableFailure,
} from "../../../src/agent/executor/application.js";
import {
  restoreRecentlyUsedContexts,
  type RestartRestoreAdmission,
  type RestartRestoreDeps,
} from "../../../src/agent/executor/restart-restore.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import { TeamHubMcpContextResolverError } from "../../../src/agent/executor/teamhub-context-resolvers.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import {
  LocalAgentRunnerReadinessError,
  LocalComputerModelError,
  LocalComputerOfflineError,
  LocalComputerPlacementError,
  LocalRuntimeAdmissionUnavailableError,
  type LocalRuntimeType,
} from "../../../src/agent/runner-gateway/local-computer-management.js";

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
  const listeners = new Set<
    (
      computerId: string,
      readyRuntimeTypes?: readonly LocalRuntimeType[],
    ) => void
  >();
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
    fireReady: (
      computerId: string,
      readyRuntimeTypes?: readonly LocalRuntimeType[],
    ) => {
      for (const listener of [...listeners]) {
        listener(computerId, readyRuntimeTypes);
      }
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

  it("retries runtime-unavailable Contexts across a 22s cold-start diagnostic window without blocking ready runtimes and wakes on ready events", async () => {
    vi.useFakeTimers();
    try {
      const slowA = keyOf("antigravity-a");
      const slowB = keyOf("antigravity-b");
      const fast = keyOf("codex-fast");
      let computerOnline = false;
      let antigravityReady = false;
      const restored: string[] = [];

      const { deps, fireReady, subscribers, logs } = harness({
        keys: [slowA, slowB, fast],
        concurrency: 2,
        admit: vi.fn(
          async (): Promise<RestartRestoreAdmission> =>
            computerOnline
              ? { status: "eligible", computerId: "computer-1" }
              : { status: "offline", computerId: "computer-1" },
        ),
        restore: vi.fn(async (target) => {
          const key = encodeExecutionContextRef(target);
          if (key !== fast && !antigravityReady) {
            return {
              status: "failed" as const,
              error: new LocalRuntimeAdmissionUnavailableError(),
            };
          }
          restored.push(key);
          return { status: "restored" as const };
        }),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        isIneligibleFailure: isIneligibleRestartRestoreFailure,
      });

      await restoreRecentlyUsedContexts(deps);
      expect(subscribers()).toBe(1);

      // Daemon connects before antigravity cold-start diagnostics finish.
      computerOnline = true;
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);

      // Ready runtime restores immediately without head-of-line blocking by slowA/slowB.
      expect(restored).toEqual([fast]);
      expect(subscribers()).toBe(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // Advance 20s through exponential backoff retries (2s, 4s, 8s); still probing.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(restored).toEqual([fast]);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // At T=22s daemon finishes antigravity diagnostic and emits Computer ready.
      await vi.advanceTimersByTimeAsync(2_000);
      antigravityReady = true;
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);

      expect(new Set(restored)).toEqual(new Set([fast, slowA, slowB]));
      expect(subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      expect(
        eventsOf(logs, "manager.restart_restore_deferred_restored")[0]?.fields,
      ).toMatchObject({
        computerId: "computer-1",
        count: 3,
        restoredCount: 3,
        ineligibleCount: 0,
        offlineCount: 0,
        failedCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-parks seamlessly if the daemon disconnects mid-probe and restores 100% after reconnect", async () => {
    vi.useFakeTimers();
    try {
      const keys = [keyOf("reload-a"), keyOf("reload-b")];
      let computerOnline = false;
      let antigravityReady = false;
      const restored: string[] = [];

      const { deps, fireReady, subscribers, logs } = harness({
        keys,
        admit: vi.fn(
          async (): Promise<RestartRestoreAdmission> =>
            computerOnline
              ? { status: "eligible", computerId: "computer-1" }
              : { status: "offline", computerId: "computer-1" },
        ),
        restore: vi.fn(async (target) => {
          if (!antigravityReady) {
            return {
              status: "failed" as const,
              error: new LocalRuntimeAdmissionUnavailableError(),
            };
          }
          restored.push(encodeExecutionContextRef(target));
          return { status: "restored" as const };
        }),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        isIneligibleFailure: isIneligibleRestartRestoreFailure,
      });

      await restoreRecentlyUsedContexts(deps);
      expect(subscribers()).toBe(1);

      // First connect: runtime still probing.
      computerOnline = true;
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(restored).toEqual([]);

      // Daemon reloads (goes offline) before first 2s retry fires.
      computerOnline = false;
      await vi.advanceTimersByTimeAsync(2_000);
      // Both Contexts re-admit as offline and re-park cleanly.
      expect(subscribers()).toBe(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // 30s later daemon reconnects, still cold-probing for another 18s.
      await vi.advanceTimersByTimeAsync(30_000);
      computerOnline = true;
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(18_000);
      expect(restored).toEqual([]);

      // Runtime finishes cold-probing at T+18s after reconnect.
      antigravityReady = true;
      fireReady("computer-1");
      await vi.advanceTimersByTimeAsync(0);

      expect(new Set(restored)).toEqual(new Set(keys));
      expect(subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      const deferredLogs = eventsOf(
        logs,
        "manager.restart_restore_deferred_restored",
      );
      expect(deferredLogs).toHaveLength(2);
      expect(deferredLogs[0]?.fields).toMatchObject({
        offlineCount: 2,
        failedCount: 0,
      });
      expect(deferredLogs[1]?.fields).toMatchObject({
        restoredCount: 2,
        failedCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers via exponential backoff without a ready event and fails cleanly after the grace window expires", async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      const recovered = harness({
        keys: [keyOf("backoff-only")],
        admit: vi.fn(async () => ({
          status: "eligible" as const,
          computerId: "computer-1",
        })),
        restore: vi.fn(async () =>
          ready
            ? { status: "restored" as const }
            : {
                status: "failed" as const,
                error: new LocalRuntimeAdmissionUnavailableError(),
              },
        ),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        runtimeUnavailableWindowMs: 60_000,
      });
      const runRecovered = restoreRecentlyUsedContexts(recovered.deps);
      await vi.advanceTimersByTimeAsync(20_000);
      ready = true;
      await vi.advanceTimersByTimeAsync(15_000);
      await runRecovered;
      expect(
        eventsOf(recovered.logs, "manager.restart_restore_completed")[0]
          ?.fields,
      ).toMatchObject({ restoredCount: 1, failedCount: 0 });
      expect(recovered.subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // When the runtime never becomes ready, fail once after the grace window.
      const stuck = harness({
        keys: [keyOf("permanently-missing-runtime")],
        admit: vi.fn(async () => ({
          status: "eligible" as const,
          computerId: "computer-1",
        })),
        restore: vi.fn(async () => ({
          status: "failed" as const,
          error: new LocalRuntimeAdmissionUnavailableError(),
        })),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        runtimeUnavailableWindowMs: 60_000,
      });
      const runStuck = restoreRecentlyUsedContexts(stuck.deps);
      await vi.advanceTimersByTimeAsync(60_000);
      await runStuck;
      expect(
        eventsOf(stuck.logs, "manager.restart_restore_failed"),
      ).toHaveLength(1);
      expect(
        eventsOf(stuck.logs, "manager.restart_restore_completed")[0]?.fields,
      ).toMatchObject({ restoredCount: 0, failedCount: 1 });
      expect(stuck.subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries immediately when a Computer ready event arrives while restore() is in flight", async () => {
    vi.useFakeTimers();
    try {
      let attemptCount = 0;
      let releaseFirst!: () => void;
      const { deps, fireReady, subscribers } = harness({
        keys: [keyOf("race-in-flight")],
        admit: vi.fn(async () => ({
          status: "eligible" as const,
          computerId: "computer-1",
        })),
        restore: vi.fn(async () => {
          attemptCount += 1;
          if (attemptCount === 1) {
            return {
              status: "failed" as const,
              error: new LocalRuntimeAdmissionUnavailableError(),
            };
          }
          if (attemptCount === 2) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
            return {
              status: "failed" as const,
              error: new LocalRuntimeAdmissionUnavailableError(),
            };
          }
          return { status: "restored" as const };
        }),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        runtimeUnavailableInitialDelayMs: 2_000,
      });

      const running = restoreRecentlyUsedContexts(deps);
      // Attempt 1 fails -> subscribes and sleeps 2s -> Attempt 2 starts in flight.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(attemptCount).toBe(2);
      expect(subscribers()).toBe(1);

      // Ready event arrives while Attempt 2 is still resolving with unavailable.
      fireReady("computer-1");
      releaseFirst();
      await running;
      // Attempt 3 ran immediately without needing another 4s timer advance.
      expect(attemptCount).toBe(3);
      expect(subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips irreversible HTTP 409 conflict as ineligible without retrying, while preserving transient 409 MCP resolver retries", async () => {
    const conflict = new TeamHubRuntimeStateError(
      409,
      "Agent Runtime State conflicts with the request",
      "AGENT_RUNTIME_CONFLICT",
    );
    const fenced = new TeamHubRuntimeStateError(
      409,
      "Context fenced",
      "CONTEXT_FENCED",
    );
    const mcp409 = new TeamHubMcpContextResolverError(
      "context_identity_invalid",
      {
        code: "context_identity_invalid",
        status: 409,
      },
    );

    expect(isIneligibleRestartRestoreFailure(conflict)).toBe(true);
    expect(
      isIneligibleRestartRestoreFailure(
        new TeamHubRuntimeStateError(409, "Conflict"),
      ),
    ).toBe(true);
    expect(
      isIneligibleRestartRestoreFailure(new AggregateError([conflict])),
    ).toBe(true);
    expect(isIneligibleRestartRestoreFailure(fenced)).toBe(false);
    expect(isIneligibleRestartRestoreFailure(mcp409)).toBe(false);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalRuntimeAdmissionUnavailableError(),
      ),
    ).toBe(true);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalComputerOfflineError(),
      ),
    ).toBe(true);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalAgentRunnerReadinessError("Local Computer disconnected"),
      ),
    ).toBe(true);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalAgentRunnerReadinessError("Local Agent Runner was superseded"),
      ),
    ).toBe(true);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalAgentRunnerReadinessError("Runner crashed"),
      ),
    ).toBe(false);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalComputerModelError("antigravity"),
      ),
    ).toBe(false);
    expect(
      isRestartRestoreRuntimeUnavailableFailure(
        new LocalComputerPlacementError(),
      ),
    ).toBe(false);

    const conflictRun = harness({
      keys: [keyOf("terminated-task")],
      restore: vi.fn(async () => ({
        status: "failed" as const,
        error: conflict,
      })),
      isRecoverableFailure: (error) =>
        isRecoverableContextRestoreFailure({ error }),
      isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
      isIneligibleFailure: isIneligibleRestartRestoreFailure,
      retryDelayMs: 5_000,
    });
    await restoreRecentlyUsedContexts(conflictRun.deps);
    expect(conflictRun.deps.restore).toHaveBeenCalledTimes(1);
    expect(
      eventsOf(conflictRun.logs, "manager.restart_restore_failed"),
    ).toHaveLength(0);
    expect(
      eventsOf(conflictRun.logs, "manager.restart_restore_completed")[0]
        ?.fields,
    ).toMatchObject({ ineligibleCount: 1, failedCount: 0, restoredCount: 0 });

    const mcpRun = harness({
      keys: [keyOf("transient-mcp-409")],
      restore: vi
        .fn()
        .mockResolvedValueOnce({ status: "failed", error: mcp409 })
        .mockResolvedValueOnce({ status: "restored" }),
      isRecoverableFailure: (error) =>
        isRecoverableContextRestoreFailure({ error }),
      isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
      isIneligibleFailure: isIneligibleRestartRestoreFailure,
      retryDelayMs: 0,
    });
    await restoreRecentlyUsedContexts(mcpRun.deps);
    expect(mcpRun.deps.restore).toHaveBeenCalledTimes(2);
    expect(
      eventsOf(mcpRun.logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({ restoredCount: 1, ineligibleCount: 0, failedCount: 0 });
  });

  it("clears all backoff timers, ready subscriptions, and abort listeners immediately on abort", async () => {
    vi.useFakeTimers();
    try {
      const { deps, controller, subscribers, logs } = harness({
        keys: [keyOf("abort-a"), keyOf("abort-b")],
        admit: vi.fn(async () => ({
          status: "eligible" as const,
          computerId: "computer-1",
        })),
        restore: vi.fn(async () => ({
          status: "failed" as const,
          error: new LocalRuntimeAdmissionUnavailableError(),
        })),
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
      });
      const addSpy = vi.spyOn(controller.signal, "addEventListener");
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

      const running = restoreRecentlyUsedContexts(deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribers()).toBe(1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      controller.abort();
      await running;

      expect(subscribers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
      const adds = addSpy.mock.calls.filter(([t]) => t === "abort").length;
      const removes = removeSpy.mock.calls.filter(
        ([t]) => t === "abort",
      ).length;
      expect(removes).toBe(adds);
    } finally {
      vi.useRealTimers();
    }
  });

  it("parks unready runtime per (computerId, runtimeType) beyond 94s without retry churn and restores once on exact runtime ready", async () => {
    vi.useFakeTimers();
    try {
      const codexKey = keyOf("room-codex");
      const agKey = keyOf("room-antigravity");
      let agReady = false;
      const restoredRooms: string[] = [];
      const { deps, fireReady, subscribers, logs } = harness({
        keys: [codexKey, agKey],
        admit: vi.fn(async (target): Promise<RestartRestoreAdmission> => {
          if (target.kind === "meta" && target.roomId === "room-codex") {
            return {
              status: "eligible",
              computerId: "computer-1",
              runtimeType: "codex",
            };
          }
          return agReady
            ? {
                status: "eligible",
                computerId: "computer-1",
                runtimeType: "antigravity",
              }
            : {
                status: "runtime_unavailable",
                computerId: "computer-1",
                runtimeType: "antigravity",
              };
        }),
        restore: vi.fn(async (target) => {
          restoredRooms.push(target.kind === "meta" ? target.roomId : "");
          return { status: "restored" as const };
        }),
      });

      await restoreRecentlyUsedContexts(deps);
      expect(restoredRooms).toEqual(["room-codex"]);
      expect(subscribers()).toBe(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // Advance well past the legacy 94s cliff: zero retries, zero failures.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(deps.restore).toHaveBeenCalledTimes(1);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

      // Unrelated runtime ready on the same Computer does not wake parked antigravity.
      fireReady("computer-1", ["codex"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.restore).toHaveBeenCalledTimes(1);

      // Exact antigravity recovery at T=120s restores exactly once and unsubscribes.
      agReady = true;
      fireReady("computer-1", ["antigravity"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(restoredRooms).toEqual(["room-codex", "room-antigravity"]);
      expect(subscribers()).toBe(0);
      expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-parks instead of skipping when runtime degrades between admit and claim", async () => {
    let agReady = false;
    let firstAttempt = true;
    const { deps, fireReady, subscribers, logs } = harness({
      keys: [keyOf("room-degraded-mid-claim")],
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        if (firstAttempt || agReady) {
          return {
            status: "eligible",
            computerId: "computer-1",
            runtimeType: "antigravity",
          };
        }
        return {
          status: "runtime_unavailable",
          computerId: "computer-1",
          runtimeType: "antigravity",
        };
      }),
      restore: vi.fn(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          return { status: "runtime_unavailable" as const };
        }
        return { status: "restored" as const };
      }),
    });

    await restoreRecentlyUsedContexts(deps);
    expect(deps.restore).toHaveBeenCalledTimes(1);
    expect(subscribers()).toBe(1);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);

    agReady = true;
    fireReady("computer-1", ["antigravity"]);
    await vi.waitFor(() => expect(deps.restore).toHaveBeenCalledTimes(2));
    expect(subscribers()).toBe(0);
  });

  it("retries immediately without parking when runtime degrades during claim and ready arrives before secondary admit", async () => {
    let restoreCalls = 0;
    let admitCalls = 0;
    const { deps, fireReady, subscribers, logs } = harness({
      keys: [keyOf("room-claim-degrade-recovered-fast")],
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        admitCalls += 1;
        // Both initial admit and secondary admit see the runtime as eligible
        // (ready fired during claim degradation before secondary admit ran).
        return {
          status: "eligible",
          computerId: "computer-1",
          runtimeType: "antigravity",
        };
      }),
      restore: vi.fn(async () => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          // Runtime degrades during claim, then ready fires right before
          // secondary admit runs.
          fireReady("computer-1", ["antigravity"]);
          return { status: "runtime_unavailable" as const };
        }
        return { status: "restored" as const };
      }),
    });

    await restoreRecentlyUsedContexts(deps);
    // Must immediately retry and succeed on the first pass without waiting for a second ready event.
    expect(restoreCalls).toBe(2);
    expect(admitCalls).toBe(3);
    expect(subscribers()).toBe(0);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({ restoredCount: 1, runtimeUnavailableCount: 0 });
  });

  it("captures ready arriving during the first admit before returning runtime_unavailable without waiting for a second ready", async () => {
    let admitCalls = 0;
    let restoreCalls = 0;
    let readyFired = false;
    const { deps, fireReady, subscribers, logs } = harness({
      keys: [keyOf("room-ready-during-first-admit")],
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        admitCalls += 1;
        if (admitCalls === 1) {
          // Only ready event arrives BEFORE the first admit resolves.
          readyFired = true;
          fireReady("computer-1", ["antigravity"]);
          return {
            status: "runtime_unavailable",
            computerId: "computer-1",
            runtimeType: "antigravity",
          };
        }
        return {
          status: "eligible",
          computerId: "computer-1",
          runtimeType: "antigravity",
        };
      }),
      restore: vi.fn(async () => {
        restoreCalls += 1;
        return { status: "restored" as const };
      }),
    });

    await restoreRecentlyUsedContexts(deps);
    expect(readyFired).toBe(true);
    expect(admitCalls).toBe(2);
    expect(restoreCalls).toBe(1);
    expect(subscribers()).toBe(0);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({ restoredCount: 1, runtimeUnavailableCount: 0 });
  });

  it("retries immediately when claim degrades and secondary admit moves to a new placement whose only ready arrived during recheck", async () => {
    let admitCalls = 0;
    let restoreCalls = 0;
    const { deps, fireReady, subscribers, logs } = harness({
      keys: [keyOf("room-claim-degrade-moved-placement")],
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        admitCalls += 1;
        if (admitCalls === 1) {
          return {
            status: "eligible",
            computerId: "c1",
            runtimeType: "codex",
          };
        }
        if (admitCalls === 2) {
          // Placement switched to c2/antigravity and c2/antigravity's ONLY
          // ready event fires while secondary admit is resolving.
          fireReady("c2", ["antigravity"]);
          return {
            status: "runtime_unavailable",
            computerId: "c2",
            runtimeType: "antigravity",
          };
        }
        return {
          status: "eligible",
          computerId: "c2",
          runtimeType: "antigravity",
        };
      }),
      restore: vi.fn(async () => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          return { status: "runtime_unavailable" as const };
        }
        return { status: "restored" as const };
      }),
    });

    await restoreRecentlyUsedContexts(deps);
    expect(admitCalls).toBe(3);
    expect(restoreCalls).toBe(2);
    expect(subscribers()).toBe(0);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
    expect(
      eventsOf(logs, "manager.restart_restore_completed")[0]?.fields,
    ).toMatchObject({ restoredCount: 1, runtimeUnavailableCount: 0 });
  });

  it("does not drop a single ready fired four queueMicrotasks after first admit returns runtime_unavailable", async () => {
    let admitCalls = 0;
    let restoreCalls = 0;
    let unsubscribes = 0;
    const listeners = new Set<
      (
        computerId: string,
        readyRuntimeTypes?: readonly LocalRuntimeType[],
      ) => void
    >();
    let readyNow = false;
    const { deps, logs } = harness({
      keys: [keyOf("room-microtask-gap")],
      subscribeLocalComputerReady: vi.fn((listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          unsubscribes += 1;
        };
      }),
      admit: vi.fn(async (): Promise<RestartRestoreAdmission> => {
        admitCalls += 1;
        if (admitCalls === 1) {
          // Schedule the ONLY ready event 4 microtask turns after admit returns,
          // exercising the former gap between attempt's finally unsubscribe and outer park().
          queueMicrotask(() =>
            queueMicrotask(() =>
              queueMicrotask(() =>
                queueMicrotask(() => {
                  readyNow = true;
                  for (const listener of [...listeners]) {
                    listener("computer-1", ["antigravity"]);
                  }
                }),
              ),
            ),
          );
          return {
            status: "runtime_unavailable",
            computerId: "computer-1",
            runtimeType: "antigravity",
          };
        }
        return readyNow
          ? {
              status: "eligible",
              computerId: "computer-1",
              runtimeType: "antigravity",
            }
          : {
              status: "runtime_unavailable",
              computerId: "computer-1",
              runtimeType: "antigravity",
            };
      }),
      restore: vi.fn(async () => {
        restoreCalls += 1;
        return { status: "restored" as const };
      }),
    });

    await restoreRecentlyUsedContexts(deps);
    await vi.waitFor(() => {
      expect(restoreCalls).toBe(1);
      expect(listeners.size).toBe(0);
    });
    expect(admitCalls).toBe(2);
    // Must never have dropped the subscription mid-handoff (only 1 final unsubscribe after restore).
    expect(unsubscribes).toBe(1);
    expect(eventsOf(logs, "manager.restart_restore_failed")).toHaveLength(0);
  });
});
