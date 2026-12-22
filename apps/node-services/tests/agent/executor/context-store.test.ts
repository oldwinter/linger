import { afterEach, describe, expect, it, vi } from "vitest";

import { createRuntimeContextRefresh } from "../../../src/agent/bootstrap/runtime-context-refresh.js";
import type { ExecutionContextRecord } from "../../../src/agent/executor/context-ref.js";
import { TeamHubExecutionContextStore } from "../../../src/agent/executor/context-store.js";
import {
  TeamHubRuntimeStateError,
  type RuntimeContext,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

// Native Promise timers do not follow Vitest's global fake clock.
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  const { fakeTimerDelay } =
    await import("../test-support/fake-timer-delay.js");
  return {
    ...timers,
    setTimeout: fakeTimerDelay,
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TeamHub Execution Context store", () => {
  it("opens the epoch, reconciles and returns the Contexts with queued work", async () => {
    const calls: string[] = [];
    const client = createTeamHubRuntimeStateClientFake({
      startEpoch: async () => {
        calls.push("epoch");
        return {
          interrupted_run_ids: ["run-interrupted"],
          waiting_context_keys: [runtimeContext("suspended").context_key],
        };
      },
      reconcileContexts: async () => {
        calls.push("reconcile");
        return emptyReconciliation();
      },
    });
    const store = new TeamHubExecutionContextStore({ client });
    try {
      const startup = await store.start();
      expect(calls).toEqual(["epoch", "reconcile"]);
      expect(startup.waitingContextKeys).toEqual([
        runtimeContext("suspended").context_key,
      ]);
      expect(store.epoch).toBe(client.epoch);
      // Startup binds nothing: queued work binds through its wake.
      expect(await store.list()).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("retries temporary startup failures with a bounded budget", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const client = createTeamHubRuntimeStateClientFake({
      startEpoch: async () => {
        attempts += 1;
        if (attempts < 3)
          throw new TeamHubRuntimeStateError(503, "unavailable", undefined);
        return { interrupted_run_ids: [], waiting_context_keys: [] };
      },
      reconcileContexts: emptyReconciliation,
    });
    const store = new TeamHubExecutionContextStore({ client });
    try {
      const started = store.start();
      await vi.advanceTimersByTimeAsync(3_000);
      await started;
      expect(attempts).toBe(3);
    } finally {
      await store.close();
    }
  });

  it("does not retry a permanent startup error", async () => {
    const startEpoch = vi.fn(async () => {
      throw new TeamHubRuntimeStateError(400, "invalid", "INVALID_REQUEST");
    });
    const store = new TeamHubExecutionContextStore({
      client: createTeamHubRuntimeStateClientFake({ startEpoch }),
    });
    try {
      await expect(store.start()).rejects.toThrow("invalid");
      expect(startEpoch).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });

  it("binds a Context for queued work and enumerates unheld ones without binding them", async () => {
    const context = runtimeContext("suspended");
    const getContext = vi.fn(async () => context);
    const store = await startedStore({
      getContext,
      listContexts: async () => [context],
    });
    const published: ExecutionContextRecord[] = [];
    store.subscribe((record) => published.push(record));
    try {
      expect(await store.listByAgent(roomRef.agentId)).toEqual([record()]);
      expect(await store.list()).toEqual([]);
      expect(await store.claimByKey(context.context_key)).toEqual(record());
      expect(await store.list()).toEqual([record()]);
      expect(published).toEqual([record()]);
      // A held record answers a work hint without another read.
      expect(await store.claimByKey(context.context_key)).toEqual(record());
      expect(getContext).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });

  it("binds an unheld Context on a change hint only when its Room Meta Context never ran", async () => {
    let context = runtimeContext("suspended");
    const store = await startedStore({ getContext: async () => context });
    try {
      expect(store.isUnusedContext(roomRef)).toBe(false);
      expect(
        await store.claimByKey(context.context_key, true, "changed"),
      ).toEqual(record());
      expect(store.isUnusedContext(roomRef)).toBe(true);
      await store.releaseIfIdle(roomRef);
      context = {
        ...context,
        state_revision: "2",
        next_input_sequence: "4",
      };
      expect(
        await store.claimByKey(context.context_key, true, "changed"),
      ).toBeNull();
      expect(await store.list()).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("refreshes a held record only for a revision it has not seen", async () => {
    let context = runtimeContext("active");
    const getContext = vi.fn(async () => context);
    const store = await startedStore({ getContext });
    try {
      await store.claimByKey(context.context_key);
      await store.claimByKey(context.context_key, true, "changed", "1");
      expect(getContext).toHaveBeenCalledOnce();
      context = {
        ...context,
        state_revision: "2",
        target_residency: "suspended",
      };
      expect(
        (await store.claimByKey(context.context_key, true, "changed", "2"))
          ?.targetResidency,
      ).toBe("suspended");
      expect(getContext).toHaveBeenCalledTimes(2);
    } finally {
      await store.close();
    }
  });

  it("releases a suspended Context locally and notifies its unbind", async () => {
    let context = runtimeContext("active");
    const store = await startedStore({ getContext: async () => context });
    const unbound: unknown[] = [];
    store.subscribeUnbind((ref) => unbound.push(ref));
    try {
      await store.claimByKey(context.context_key);
      expect(await store.releaseIfIdle(roomRef)).toBe(false);
      context = {
        ...context,
        state_revision: "2",
        target_residency: "suspended",
      };
      await store.claimByKey(context.context_key, true);
      expect(await store.releaseIfIdle(roomRef)).toBe(true);
      expect(unbound).toEqual([roomRef]);
      expect(await store.list()).toEqual([]);

      // Detached maintenance re-binds the released suspended Context on demand.
      expect(await store.bind(roomRef)).toMatchObject({
        ref: roomRef,
        targetResidency: "suspended",
      });
      expect(await store.list()).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it("unbinds a held Context TeamHub rebinds to a new Room membership", async () => {
    let context: RuntimeContext = {
      ...runtimeContext("active"),
      membership_epoch_id: "membership-1",
    };
    const store = await startedStore({ getContext: async () => context });
    const events: string[] = [];
    store.subscribeUnbind(() => events.push("unbind"));
    store.subscribe(() => events.push("publish"));
    try {
      await store.claimByKey(context.context_key);
      context = {
        ...context,
        state_revision: "3",
        membership_epoch_id: "membership-2",
      };
      await store.claimByKey(context.context_key, true);
      // What was prepared stops before the rebound record applies.
      expect(events).toEqual(["publish", "unbind", "publish"]);
      expect(await store.list()).toEqual([
        { ...record(), targetResidency: "active" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("publishes a terminal Context once and stops holding it", async () => {
    let context = runtimeContext("active");
    const store = await startedStore({ getContext: async () => context });
    const published: ExecutionContextRecord[] = [];
    store.subscribe((value) => published.push(value));
    try {
      await store.claimByKey(context.context_key);
      context = {
        ...context,
        state_revision: "2",
        target_residency: "suspended",
        terminal_reason: "context_deleted",
        terminated_at: "2026-11-03T00:00:00.000Z",
      };
      expect(await store.claimByKey(context.context_key, true)).toBeNull();
      expect(await store.claimByKey(context.context_key, true)).toBeNull();
      expect(published.map((value) => value.terminalReason)).toEqual([
        undefined,
        "context_deleted",
      ]);
      expect(await store.list()).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("re-reads every held Context after hints may have been lost", async () => {
    const contexts = new Map(
      ["room-a", "room-b"].map((roomId) => {
        const context = runtimeContext("active", roomId);
        return [context.context_key, context] as const;
      }),
    );
    const getContext = vi.fn(async (key: string) => contexts.get(key)!);
    const store = await startedStore({ getContext });
    try {
      for (const key of contexts.keys()) await store.claimByKey(key);
      getContext.mockClear();
      await store.refreshAvailableContexts();
      expect(getContext).toHaveBeenCalledTimes(2);
    } finally {
      await store.close();
    }
  });

  it("finishes every batch of eight and retries only the failing held Context", async () => {
    vi.useFakeTimers();
    const contexts = Array.from({ length: 24 }, (_, index) =>
      runtimeContext("suspended", `room-${index + 1}`),
    );
    const keys = contexts.map((context) => context.context_key);
    const reads = Array<number>(keys.length).fill(0);
    let refreshing = false;
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = await startedStore({
      getContext: async (key) => {
        const index = keys.indexOf(key);
        const context = contexts[index]!;
        if (!refreshing) return context;
        reads[index]!++;
        peak = Math.max(peak, ++active);
        try {
          if (index === 1) throw new Error("Context unavailable");
          await blocked;
          return {
            ...context,
            target_residency: "active",
            state_revision: "2",
          };
        } finally {
          active--;
        }
      },
    });
    const prepared: number[] = [];
    const scheduler = createRuntimeContextRefresh(async (retryKeys) => {
      const { refreshed, failedKeys } =
        await store.refreshAvailableContexts(retryKeys);
      prepared.push(refreshed.length);
      return failedKeys;
    });
    try {
      for (const key of keys) await store.claimByKey(key);
      refreshing = true;
      scheduler.request();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads.slice(0, 8)).toEqual(Array(8).fill(1));
      expect(reads.slice(8)).toEqual(Array(16).fill(0));
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect
        .soft(
          (await store.list()).filter(
            (record) => record.targetResidency === "active",
          ),
        )
        .toHaveLength(23);
      expect.soft(reads).toEqual(Array(24).fill(1));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(reads).toEqual([1, 3, ...Array(22).fill(1)]);
      expect(prepared).toEqual([23, 0, 0]);
      expect(peak).toBe(8);
      expect(await store.releaseIfIdle({ ...roomRef, roomId: "room-2" })).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(4_000);
      expect(reads[1]).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await scheduler.close();
      await store.close();
    }
  });

  it("applies an acceptance's committed state and follows its own Run claim revision", async () => {
    const context = runtimeContext("suspended");
    const getContext = vi.fn(async () => context);
    const store = await startedStore({ getContext });
    try {
      await store.claimByKey(context.context_key);
      store.observeCommittedState(roomRef, {
        state_revision: "4",
        target_residency: "active",
        next_input_sequence: "9",
      });
      expect(store.cached(roomRef)?.targetResidency).toBe("active");
      const advanced = store.trackOwnRevisionAdvance(roomRef);
      advanced();
      // The claim's own context.changed hint at revision 5 reads nothing.
      await store.claimByKey(context.context_key, true, "changed", "5");
      expect(getContext).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });

  it("carries a trusted shared Task scope and rejects one for another Context", async () => {
    const scope = {
      version: 1 as const,
      tenant_id: "tenant-acme",
      agent_id: "agent-reviewer",
      origin_room_id: "room-review",
      role: "meta" as const,
    };
    let current: RuntimeContext = {
      ...runtimeContext("active"),
      shared_task_scope: scope,
    };
    const store = await startedStore({ getContext: async () => current });
    try {
      expect(
        (await store.claimByKey(current.context_key))?.sharedTaskScope,
      ).toEqual({
        version: 1,
        tenantId: "tenant-acme",
        agentId: "agent-reviewer",
        originRoomId: "room-review",
        role: "meta",
      });
      for (const forged of [
        { ...scope, origin_room_id: "room-other" },
        { ...scope, agent_id: "agent-other" },
        { ...scope, tenant_id: "tenant-other" },
        { ...scope, role: "alter_ego" as const, task_id: "task-1" },
      ]) {
        current = {
          ...current,
          state_revision: String(Number(current.state_revision) + 1),
          shared_task_scope: forged,
        };
        await expect(
          store.claimByKey(current.context_key, true),
        ).rejects.toThrow("Shared Task scope does not match its Context");
      }
    } finally {
      await store.close();
    }
  });

  it("carries a coordinator-bound shared Task scope for cross-specialist alter_ego and rejects invalid scopes", async () => {
    const baseAlterContext: RuntimeContext = {
      ...runtimeContext("active"),
      context_key: JSON.stringify([
        "alter_ego",
        "agent-specialist",
        "workitem_spec_1",
      ]),
      ref: {
        kind: "alter_ego",
        agent_id: "agent-specialist",
        task_id: "workitem_spec_1",
      },
    };
    delete baseAlterContext.room_kind;
    const scope = {
      version: 1 as const,
      tenant_id: "tenant-acme",
      agent_id: "agent-coordinator",
      origin_room_id: "room-review",
      role: "alter_ego" as const,
      task_id: "workitem_spec_1",
    };
    let current: RuntimeContext = {
      ...baseAlterContext,
      shared_task_scope: scope,
    };
    const store = await startedStore({ getContext: async () => current });
    try {
      expect(
        (await store.claimByKey(current.context_key))?.sharedTaskScope,
      ).toEqual({
        version: 1,
        tenantId: "tenant-acme",
        agentId: "agent-coordinator",
        originRoomId: "room-review",
        role: "alter_ego",
        taskId: "workitem_spec_1",
      });
      for (const forged of [
        { ...scope, tenant_id: "tenant-other" },
        { ...scope, task_id: "workitem_other" },
        { ...scope, agent_id: "../escape" },
        { ...scope, origin_room_id: "../escape" },
        {
          version: 1 as const,
          tenant_id: "tenant-acme",
          agent_id: "agent-specialist",
          origin_room_id: "room-review",
          role: "meta" as const,
        },
      ]) {
        current = {
          ...current,
          state_revision: String(Number(current.state_revision) + 1),
          shared_task_scope: forged,
        };
        await expect(
          store.claimByKey(current.context_key, true),
        ).rejects.toThrow("Shared Task scope does not match its Context");
      }
    } finally {
      await store.close();
    }
  });

  it("holds an ensured Context and keeps its existing suspended residency", async () => {
    const existing = runtimeContext("suspended");
    const ensureContext = vi.fn(async () => ({
      created: false,
      context: existing,
    }));
    const store = await startedStore({ ensureContext });
    try {
      const ensured = await store.ensure(roomRef);
      expect(ensured).toEqual({ created: false, record: record() });
      expect(ensureContext).toHaveBeenCalledWith({
        ref: {
          kind: "meta",
          agent_id: "agent-reviewer",
          room_id: "room-review",
        },
        target_residency: "active",
      });
      expect(await store.list()).toEqual([record()]);
    } finally {
      await store.close();
    }
  });

  it("holds a Context whose residency it activates", async () => {
    let context = runtimeContext("suspended");
    const setContextResidency = vi.fn(async () => {
      context = {
        ...context,
        state_revision: "2",
        target_residency: "active",
      };
      return context;
    });
    const store = await startedStore({
      getContext: async () => context,
      setContextResidency,
    });
    try {
      expect(await store.setTargetResidency(roomRef, "active")).toBe("updated");
      expect(setContextResidency).toHaveBeenCalledWith({
        context_key: context.context_key,
        expected_revision: "1",
        target_residency: "active",
      });
      expect(await store.list()).toEqual([
        { ...record(), targetResidency: "active" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("retries active residency 409 conflicts when state_revision advances concurrently", async () => {
    let context = runtimeContext("suspended");
    let attempts = 0;
    const setContextResidency = vi.fn(async (input) => {
      attempts += 1;
      if (attempts === 1) {
        // Simulate ClaimLocalRun advancing state_revision between GET and POST.
        context = { ...context, state_revision: "2" };
        throw Object.assign(new Error("conflict"), { status: 409 });
      }
      expect(input.expected_revision).toBe("2");
      context = {
        ...context,
        state_revision: "3",
        target_residency: "active",
      };
      return context;
    });
    const store = await startedStore({
      getContext: async () => context,
      setContextResidency,
    });
    try {
      expect(await store.setTargetResidency(roomRef, "active")).toBe("updated");
      expect(setContextResidency).toHaveBeenCalledTimes(2);
      expect(store.cached(roomRef)?.targetResidency).toBe("active");
      expect(await store.list()).toEqual([
        { ...record(), targetResidency: "active" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("accepts and holds an active Context when a 409 refresh observes active residency", async () => {
    let context = runtimeContext("suspended");
    const setContextResidency = vi.fn(async () => {
      context = {
        ...context,
        state_revision: "2",
        target_residency: "active",
      };
      throw Object.assign(new Error("conflict"), { status: 409 });
    });
    const store = await startedStore({
      getContext: async () => context,
      setContextResidency,
    });
    try {
      expect(await store.setTargetResidency(roomRef, "active")).toBe("updated");
      expect(setContextResidency).toHaveBeenCalledTimes(1);
      expect(store.cached(roomRef)?.targetResidency).toBe("active");
      expect(await store.list()).toEqual([
        { ...record(), targetResidency: "active" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("Round 4 P2-1: signals onOwnershipNotAcquired on idempotent rev+1 when next_input_sequence advanced and on 409 conflict-reread active", async () => {
    // Subcase A: TeamHub context.go:573-577 idempotent rev+1 when an input
    // committed in flight (next_input_sequence 0 -> 1).
    let ctxA = runtimeContext("suspended");
    const storeA = await startedStore({
      getContext: async () => ctxA,
      setContextResidency: async () => {
        ctxA = {
          ...ctxA,
          state_revision: "2",
          next_input_sequence: "1",
          target_residency: "active",
        };
        return ctxA;
      },
    });
    try {
      const updatedRevs: string[] = [];
      let ownershipDenied = 0;
      expect(
        await storeA.setTargetResidency(roomRef, "active", {
          onUpdatedRevision: (rev) => updatedRevs.push(rev),
          onOwnershipNotAcquired: () => {
            ownershipDenied += 1;
          },
        }),
      ).toBe("updated");
      expect(updatedRevs).toEqual([]);
      expect(ownershipDenied).toBe(1);
    } finally {
      await storeA.close();
    }

    // Subcase B: 2 concurrent inputs (rev 1 -> 3, next_input_sequence 0 -> 2)
    // cause 409 conflict and reread adopts already-active residency.
    let ctxB = runtimeContext("suspended");
    const storeB = await startedStore({
      getContext: async () => ctxB,
      setContextResidency: async () => {
        ctxB = {
          ...ctxB,
          state_revision: "3",
          next_input_sequence: "2",
          target_residency: "active",
        };
        throw Object.assign(new Error("conflict"), { status: 409 });
      },
    });
    try {
      const updatedRevs: string[] = [];
      let ownershipDenied = 0;
      expect(
        await storeB.setTargetResidency(roomRef, "active", {
          onUpdatedRevision: (rev) => updatedRevs.push(rev),
          onOwnershipNotAcquired: () => {
            ownershipDenied += 1;
          },
        }),
      ).toBe("updated");
      expect(updatedRevs).toEqual([]);
      expect(ownershipDenied).toBe(1);
    } finally {
      await storeB.close();
    }
  });

  it("Round 5 P2-2: aborts suspended CAS when pre-write get observes next_input_sequence > maxInputSequence or when CAS conflicts", async () => {
    // Subcase A: pre-write get sees next_input_sequence=2 > maxInputSequence=1
    // -> aborts without sending setContextResidency!
    const ctxA: RuntimeContext = {
      ...runtimeContext("active"),
      state_revision: "9",
      next_input_sequence: "2",
    };
    const writeA = vi.fn(async () => ctxA);
    const storeA = await startedStore({
      getContext: async () => ctxA,
      setContextResidency: writeA,
    });
    try {
      expect(
        await storeA.setTargetResidency(roomRef, "suspended", {
          maxInputSequence: "1",
        }),
      ).toBe("aborted");
      expect(writeA).not.toHaveBeenCalled();
    } finally {
      await storeA.close();
    }

    // Subcase B: concurrent input commits between get and POST -> 409 returns
    // "aborted" instead of throwing when maxInputSequence guards the suspend.
    const ctxB: RuntimeContext = {
      ...runtimeContext("active"),
      state_revision: "8",
      next_input_sequence: "1",
    };
    const writeB = vi.fn(async () => {
      throw Object.assign(new Error("conflict"), { status: 409 });
    });
    const storeB = await startedStore({
      getContext: async () => ctxB,
      setContextResidency: writeB,
    });
    try {
      expect(
        await storeB.setTargetResidency(roomRef, "suspended", {
          maxInputSequence: "1",
        }),
      ).toBe("aborted");
      expect(writeB).toHaveBeenCalledTimes(1);
    } finally {
      await storeB.close();
    }
  });

  it("does not retry active residency 409 on terminal or non-revision conflicts, nor suspended 409", async () => {
    const conflict = Object.assign(new Error("conflict"), { status: 409 });

    // Terminal record after 409 stops immediately without a second write.
    let terminalContext: RuntimeContext = runtimeContext("suspended");
    const terminalWrite = vi.fn(async () => {
      terminalContext = {
        ...terminalContext,
        state_revision: "2",
        terminal_reason: "room_deleted",
      };
      throw conflict;
    });
    const terminalStore = await startedStore({
      getContext: async () => terminalContext,
      setContextResidency: terminalWrite,
    });
    try {
      await expect(
        terminalStore.setTargetResidency(roomRef, "active"),
      ).rejects.toBe(conflict);
      expect(terminalWrite).toHaveBeenCalledTimes(1);
    } finally {
      await terminalStore.close();
    }

    // Same state_revision after 409 (non-revision conflict) stops immediately.
    const unchangingContext = runtimeContext("suspended");
    const nonRevisionWrite = vi.fn(async () => {
      throw conflict;
    });
    const nonRevisionStore = await startedStore({
      getContext: async () => unchangingContext,
      setContextResidency: nonRevisionWrite,
    });
    try {
      await expect(
        nonRevisionStore.setTargetResidency(roomRef, "active"),
      ).rejects.toBe(conflict);
      expect(nonRevisionWrite).toHaveBeenCalledTimes(1);
    } finally {
      await nonRevisionStore.close();
    }

    // Suspended residency writes never retry 409 even when revision advances.
    let suspendedContext = runtimeContext("active");
    const suspendedWrite = vi.fn(async () => {
      suspendedContext = { ...suspendedContext, state_revision: "2" };
      throw conflict;
    });
    const suspendedStore = await startedStore({
      getContext: async () => suspendedContext,
      setContextResidency: suspendedWrite,
    });
    try {
      await expect(
        suspendedStore.setTargetResidency(roomRef, "suspended"),
      ).rejects.toBe(conflict);
      expect(suspendedWrite).toHaveBeenCalledTimes(1);
    } finally {
      await suspendedStore.close();
    }
  });

  it("hydrates and updates compactionState without emitting rebind listeners", async () => {
    const context = {
      ...runtimeContext("active"),
      compaction_state: {
        succeeded_runs: 2,
        period_started_at_ms: 1000,
        last_run_at_ms: 2000,
        notice_pending: true,
      },
    };
    const store = await startedStore({
      ensureContext: async () => ({ created: false, context }),
    });
    try {
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);
      const { record: loaded } = await store.ensure(roomRef, "active");
      expect(loaded.compactionState).toEqual({
        succeededRuns: 2,
        periodStartedAtMs: 1000,
        lastRunAtMs: 2000,
        noticePending: true,
      });

      listener.mockClear();
      store.observeCompactionState(roomRef, {
        succeededRuns: 3,
        periodStartedAtMs: 1000,
        lastRunAtMs: 5000,
        noticePending: false,
      });
      expect(listener).not.toHaveBeenCalled();
      expect(store.cached(roomRef)?.compactionState).toEqual({
        succeededRuns: 3,
        periodStartedAtMs: 1000,
        lastRunAtMs: 5000,
        noticePending: false,
      });
      expect((await store.list())[0]?.compactionState).toEqual({
        succeededRuns: 3,
        periodStartedAtMs: 1000,
        lastRunAtMs: 5000,
        noticePending: false,
      });

      store.observeCompactionState(roomRef, undefined);
      expect(listener).not.toHaveBeenCalled();
      expect((await store.list())[0]?.compactionState).toBeUndefined();
      unsubscribe();
    } finally {
      await store.close();
    }
  });

  it("preserves newer compactionState across stale in-flight get, ensure, and list reads", async () => {
    let releaseGet!: (value: RuntimeContext) => void;
    let releaseEnsure!: (value: {
      created: boolean;
      context: RuntimeContext;
    }) => void;
    let releaseList!: (value: RuntimeContext[]) => void;

    const initialContext: RuntimeContext = {
      ...runtimeContext("active"),
      compaction_state: {
        succeeded_runs: 1,
        period_started_at_ms: 1000,
        last_run_at_ms: 2000,
        notice_pending: false,
      },
    };
    const newerState = {
      succeededRuns: 2,
      periodStartedAtMs: 1000,
      lastRunAtMs: 5000,
      noticePending: true,
      noticeMessageId: "msg-notice",
    };

    const store = await startedStore({
      ensureContext: () =>
        new Promise((resolve) => {
          releaseEnsure = resolve;
        }),
      getContext: () =>
        new Promise((resolve) => {
          releaseGet = resolve;
        }),
      listContexts: () =>
        new Promise((resolve) => {
          releaseList = resolve;
        }),
    });

    try {
      const pendingEnsure = store.ensure(roomRef, "active");
      const pendingGet = store.get(roomRef);
      const pendingList = store.listByAgent("agent-reviewer");

      store.observeCompactionState(roomRef, newerState);

      releaseEnsure({
        created: false,
        context: structuredClone(initialContext),
      });
      releaseGet(structuredClone(initialContext));
      releaseList([structuredClone(initialContext)]);

      expect((await pendingEnsure).record.compactionState).toEqual(newerState);
      expect((await pendingGet)?.compactionState).toEqual(newerState);
      expect((await pendingList)[0]?.compactionState).toEqual(newerState);
      expect(store.cached(roomRef)?.compactionState).toEqual(newerState);
    } finally {
      await store.close();
      expect(() =>
        store.observeCompactionState(roomRef, undefined),
      ).not.toThrow();
    }
  });

  it("chains a fresh read when claimByKey(key, true, 'work', stateRevision) collides with an older pending bind", async () => {
    let releaseFirst!: (value: RuntimeContext) => void;
    let calls = 0;
    const store = await startedStore({
      getContext: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<RuntimeContext>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { ...runtimeContext("active"), state_revision: "2" };
      }),
    });
    try {
      const key = runtimeContext("active").context_key;
      const firstClaim = store.claimByKey(key);
      await vi.waitFor(() => expect(releaseFirst).toBeDefined());
      const secondClaim = store.claimByKey(key, true, "work", "2");
      releaseFirst({ ...runtimeContext("suspended"), state_revision: "1" });
      await firstClaim;
      const refreshed = await secondClaim;
      expect(refreshed?.targetResidency).toBe("active");
      expect(calls).toBe(2);
    } finally {
      await store.close();
    }
  });

  it("does not repopulate cache when setTargetResidency settles after close()", async () => {
    let releaseUpdate!: (value: RuntimeContext) => void;
    const store = await startedStore({
      getContext: vi.fn(async () => runtimeContext("suspended")),
      setContextResidency: vi.fn(
        () =>
          new Promise<RuntimeContext>((resolve) => {
            releaseUpdate = resolve;
          }),
      ),
    });
    const updating = store.setTargetResidency(roomRef, "active");
    await vi.waitFor(() => expect(releaseUpdate).toBeDefined());
    await store.close();
    releaseUpdate(runtimeContext("active"));
    await updating;
    expect(store.cached(roomRef)).toBeNull();
  });

  it("preserves roomChannel for telegram Channel Rooms alongside imessage and wechat", async () => {
    const store = await startedStore({
      getContext: async () => ({
        ...runtimeContext("active", "room-telegram"),
        room_kind: "direct",
        room_channel: "telegram",
      }),
    });
    try {
      const telegramRef = { ...roomRef, roomId: "room-telegram" };
      const fetched = await store.get(telegramRef);
      expect(fetched?.roomChannel).toBe("telegram");
    } finally {
      await store.close();
    }
  });

  it("preserves roomChannel for discord Channel Rooms", async () => {
    const store = await startedStore({
      getContext: async () => ({
        ...runtimeContext("active", "room-discord"),
        room_kind: "direct",
        room_channel: "discord",
      }),
    });
    try {
      const discordRef = { ...roomRef, roomId: "room-discord" };
      const fetched = await store.get(discordRef);
      expect(fetched?.roomChannel).toBe("discord");
    } finally {
      await store.close();
    }
  });

  it("re-emits a cached held record on work claimByKey without another network read, while non-work claims stay quiet", async () => {
    const context = runtimeContext("suspended");
    const getContext = vi.fn(async () => context);
    const store = await startedStore({ getContext });
    const published: ExecutionContextRecord[] = [];
    store.subscribe((record) => published.push(record));

    try {
      await store.claimByKey(context.context_key, false, "work");
      expect(getContext).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(1);

      // A repeated work claim for an already-held Context re-emits the cached
      // record with zero extra network reads so a missing executor can recover.
      await store.claimByKey(context.context_key, false, "work");
      expect(getContext).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(2);
      expect(published[1]).toEqual(published[0]);

      // Non-work claims returning the cached record do not re-emit.
      await store.claimByKey(context.context_key, false, "changed", "1");
      await store.claimByKey(context.context_key, false, "ensure");
      expect(getContext).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(2);
    } finally {
      await store.close();
    }
  });

  it.each(["changed", "ensure"] as const)(
    "notifies listeners once when work wakes join a %s refresh with or without a revision change",
    async (refreshMode) => {
      const context = runtimeContext("suspended");
      let releaseRefresh: (() => void) | undefined;
      let calls = 0;
      const getContext = vi.fn(async () => {
        calls += 1;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return context;
      });
      const store = await startedStore({ getContext });
      const published: ExecutionContextRecord[] = [];
      store.subscribe((record) => published.push(record));

      try {
        await store.claimByKey(context.context_key, false, "work");
        expect(getContext).toHaveBeenCalledTimes(1);
        expect(published).toHaveLength(1);

        // Start an in-flight non-work refresh for the already-held Context.
        const refreshing = store.claimByKey(
          context.context_key,
          true,
          refreshMode,
        );
        await vi.waitFor(() => expect(releaseRefresh).toBeDefined());

        // Two concurrent work wakes coalesce onto the in-flight refresh.
        const wake1 = store.claimByKey(context.context_key, false, "work");
        const wake2 = store.claimByKey(context.context_key, false, "work");

        releaseRefresh!();
        const [refreshed, woke1, woke2] = await Promise.all([
          refreshing,
          wake1,
          wake2,
        ]);

        expect(refreshed).toEqual(published[0]);
        expect(woke1).toEqual(published[0]);
        expect(woke2).toEqual(published[0]);
        expect(getContext).toHaveBeenCalledTimes(2);
        expect(published).toHaveLength(2);
        expect(published[1]).toEqual(published[0]);

        // A subsequent non-work refresh with unchanged state_revision and no
        // coalesced work wake stays quiet.
        await store.claimByKey(context.context_key, true, refreshMode);
        expect(getContext).toHaveBeenCalledTimes(3);
        expect(published).toHaveLength(2);

        // The revision change itself publishes the record to the listener.
        getContext.mockResolvedValueOnce({ ...context, state_revision: "2" });
        await Promise.all([
          store.claimByKey(context.context_key, true, refreshMode),
          store.claimByKey(context.context_key, false, "work"),
        ]);
        expect(published).toHaveLength(3);
      } finally {
        await store.close();
      }
    },
  );

  it("aborts conditional setTargetResidency when shouldAbort trips during getContext or expectedRevision conflicts (P2-8)", async () => {
    let releaseGet!: (value: RuntimeContext) => void;
    let shouldAbort = false;
    const setContextResidency = vi.fn(async () => runtimeContext("suspended"));
    const store = await startedStore({
      getContext: vi.fn(
        () =>
          new Promise<RuntimeContext>((resolve) => {
            releaseGet = resolve;
          }),
      ),
      setContextResidency,
    });
    try {
      const pending = store.setTargetResidency(roomRef, "suspended", {
        shouldAbort: () => shouldAbort,
      });
      await vi.waitFor(() => expect(releaseGet).toBeDefined());
      // Foreground input arrives while getContext is in flight.
      shouldAbort = true;
      releaseGet({ ...runtimeContext("active"), state_revision: "2" });
      await expect(pending).resolves.toBe("aborted");
      expect(setContextResidency).not.toHaveBeenCalled();

      // Pinned expectedRevision returns "aborted" on CAS 409 without overwriting.
      setContextResidency.mockRejectedValueOnce(
        new TeamHubRuntimeStateError(
          409,
          "revision conflict",
          "AGENT_RUNTIME_CONFLICT",
          false,
        ),
      );
      await expect(
        store.setTargetResidency(roomRef, "suspended", {
          expectedRevision: "1",
        }),
      ).resolves.toBe("aborted");
      expect(setContextResidency).toHaveBeenCalledTimes(1);

      // onUpdatedRevision reports the exact write receipt from TeamHub.
      const observedRevisions: string[] = [];
      setContextResidency.mockResolvedValueOnce({
        ...runtimeContext("active"),
        state_revision: "2",
      });
      await expect(
        store.setTargetResidency(roomRef, "active", {
          expectedRevision: "1",
          onUpdatedRevision: (rev) => observedRevisions.push(rev),
        }),
      ).resolves.toBe("updated");
      expect(observedRevisions).toEqual(["2"]);
    } finally {
      await store.close();
    }
  });

  it("aborts setTargetResidency when cache state_revision or next_input_sequence drifts during beforeWrite (Round 7 P2-3)", async () => {
    const context = runtimeContext("active");
    let serverRevision = "8";
    let serverSeq = "1";
    const getContext = vi.fn(async () => ({
      ...context,
      state_revision: serverRevision,
      next_input_sequence: serverSeq,
    }));
    const setContextResidency = vi.fn(async () => ({
      ...context,
      target_residency: "suspended" as const,
      state_revision: "10",
      next_input_sequence: serverSeq,
    }));
    const store = await startedStore({
      getContext,
      setContextResidency,
    });
    try {
      let releaseBeforeWrite!: () => void;
      const beforeWriteEntered = new Promise<void>((resolve) => {
        // resolved inside beforeWrite
        void resolve;
      });
      void beforeWriteEntered;
      let beforeWriteStarted = false;
      const pending = store.setTargetResidency(roomRef, "suspended", {
        beforeWrite: async () => {
          beforeWriteStarted = true;
          await new Promise<void>((resolve) => {
            releaseBeforeWrite = resolve;
          });
          return true;
        },
      });
      await vi.waitFor(() => expect(beforeWriteStarted).toBe(true));

      // Trusted B advances TeamHub to rev 9 / seq 2 and refreshes store cache
      // while beforeWrite is still awaiting.
      serverRevision = "9";
      serverSeq = "2";
      await store.claimByKey(context.context_key, true, "changed");

      // Releasing beforeWrite MUST abort without issuing POST suspended@9!
      releaseBeforeWrite();
      await expect(pending).resolves.toBe("aborted");
      expect(setContextResidency).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });
});

const startedStore = async (
  overrides: Parameters<typeof createTeamHubRuntimeStateClientFake>[0],
): Promise<TeamHubExecutionContextStore> => {
  const store = new TeamHubExecutionContextStore({
    client: createTeamHubRuntimeStateClientFake({
      reconcileContexts: emptyReconciliation,
      ...overrides,
    }),
  });
  await store.start();
  return store;
};

const emptyReconciliation = async () => ({
  examined_count: 0,
  existing_count: 0,
  created_count: 0,
  created_context_keys: [],
});

const roomRef = {
  kind: "meta" as const,
  agentId: "agent-reviewer",
  roomId: "room-review",
};

const record = (): ExecutionContextRecord => ({
  ref: roomRef,
  roomKind: "collaboration",
  targetResidency: "suspended",
});

const runtimeContext = (
  targetResidency: RuntimeContext["target_residency"],
  roomId = "room-review",
): RuntimeContext => ({
  context_key: `["meta","agent-reviewer","room","${roomId}"]`,
  ref: { kind: "meta", agent_id: "agent-reviewer", room_id: roomId },
  tenant_id: "tenant-acme",
  agent_actor_id: "actor-reviewer",
  room_kind: "collaboration",
  target_residency: targetResidency,
  state_revision: "1",
  next_input_sequence: "0",
});
