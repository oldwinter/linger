import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { LocalTurnObservation } from "../../../src/agent/executor/types.js";
import {
  createTaskWorker,
  type TaskExecution,
  type TaskWorkerLease,
  type TeamHubTaskWorkerClient,
} from "../../../src/agent/task-manager/index.js";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};

const terminal: LocalTurnObservation = {
  runId: "run-cleanup",
  status: "succeeded",
  terminal: { type: "succeeded", finalResponse: "Done" },
};

const context = {
  kind: "alter_ego",
  agentId: "agent-a",
  taskId: "task-a",
} as const;
const participant = {
  actor_id: "actor-a",
  agent_id: context.agentId,
  execution_context_ref: context,
};

const cleanup: TaskExecution = {
  task_id: context.taskId,
  generation: 1,
  status: "canceled",
  execution_revision: 2,
  desired_control: "run",
  control_revision: 1,
  control_settled_revision: 1,
  run_spec: {
    schema_version: 1,
    result_agent_actor_id: participant.actor_id,
    attempt_policy: {
      policy_version: 1,
      timeout_seconds: 60,
      max_retries: 0,
      retry_on_agent_failure: false,
      retry_on_timeout: false,
    },
  },
  participants: [participant],
  pending_effects: [
    {
      id: "effect-cleanup",
      root_operation_id: "root-effect-cleanup",
      operation: "cleanup_runtime",
      status: "dispatching",
      dispatch_sequence: 1,
      payload: {
        actor_id: participant.actor_id,
        agent_management_id: context.agentId,
        agent_run_ref: terminal.runId,
        execution_context_ref: context,
      },
      payload_hash: "hash",
      created_at: "2030-01-01T00:00:00Z",
    },
  ],
  execution_facts: [],
  execution_updated_at: "2030-01-01T00:00:00Z",
};

describe("Task Worker cleanup fairness", () => {
  const setup = (leaseSeconds = 15) => {
    vi.useFakeTimers({ now: Date.parse(cleanup.execution_updated_at) });
    const other: TaskExecution = {
      ...cleanup,
      task_id: "task-b",
      status: "running",
      participants: [],
      pending_effects: [],
    };
    const expiresAt = Date.now() + leaseSeconds * 1_000;
    const first: TaskWorkerLease = {
      task_id: cleanup.task_id,
      worker_id: "worker",
      lease_token: "a".repeat(43),
      lease_generation: 1,
      lease_expires_at: new Date(expiresAt).toISOString(),
    };
    const reclaimed = {
      ...first,
      lease_generation: 2,
      lease_token: "b".repeat(43),
      lease_expires_at: new Date(
        expiresAt + leaseSeconds * 1_000,
      ).toISOString(),
    };
    const claim = vi
      .fn<TeamHubTaskWorkerClient["claim"]>()
      .mockResolvedValueOnce({ claimed: { lease: first, execution: cleanup } })
      .mockResolvedValueOnce({
        claimed: {
          lease: { ...first, task_id: other.task_id },
          execution: other,
        },
      })
      .mockImplementationOnce(async () => ({
        claimed: null,
        nextClaimDelayMs: expiresAt - Date.now(),
      }))
      .mockResolvedValueOnce({
        claimed: { lease: reclaimed, execution: cleanup },
      })
      .mockResolvedValue({ claimed: null });
    const heartbeat = vi.fn<TeamHubTaskWorkerClient["heartbeat"]>(
      async ({ lease }) => lease,
    );
    const transition = vi.fn<TeamHubTaskWorkerClient["transition"]>(
      async ({ lease, execution, transition }) =>
        execution === other || transition === "complete_runtime_cleanup"
          ? { execution }
          : { execution, lease },
    );
    const cancelLocalRun = vi.fn(async () => "cancel_requested" as const);
    const observeTurn = vi.fn(
      async (): Promise<LocalTurnObservation> => ({
        runId: "run-cleanup",
        status: "running",
      }),
    );
    const worker = createTaskWorker({
      workerId: first.worker_id,
      leaseSeconds,
      client: { claim, get: vi.fn(), heartbeat, transition },
      agentManager: {
        cancelLocalRun,
        cancelTrustedTurn: vi.fn(),
        observeTurn,
        steerActiveTurn: vi.fn(),
        submitTrustedTurn: vi.fn(),
      },
      logger: { log: vi.fn(), child: vi.fn() },
    });
    onTestFinished(async () => {
      await worker.close();
      vi.useRealTimers();
    });
    const completions = () =>
      transition.mock.calls
        .map(([input]) => input)
        .filter(({ transition }) => transition === "complete_runtime_cleanup");
    return {
      worker,
      first,
      cancelLocalRun,
      observeTurn,
      claim,
      heartbeat,
      transition,
      completions,
      reclaimed,
    };
  };

  it("drives another Task before cancellation settles and completes only on reclaim", async () => {
    const run = setup();
    run.worker.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        transition: "advance",
        execution: expect.objectContaining({ task_id: "task-b" }),
      }),
    );
    await vi.advanceTimersByTimeAsync(12_999);
    expect(run.claim).toHaveBeenCalledTimes(3);
    expect(run.heartbeat).not.toHaveBeenCalled();
    expect(run.observeTurn).toHaveBeenCalledTimes(4);
    expect(run.completions()).toEqual([]);
    run.observeTurn.mockResolvedValue(terminal);
    await vi.advanceTimersByTimeAsync(45_001);
    expect(run.claim).toHaveBeenCalledTimes(5);
    expect(run.completions()).toMatchObject([
      {
        lease: run.reclaimed,
        operationId: "root-effect-cleanup",
        payload: { cancel_status: "cancel_requested", run_status: "succeeded" },
      },
    ]);
    expect(
      run.transition.mock.calls.filter(
        ([input]) => input.transition === "begin_effect_dispatch",
      ),
    ).toHaveLength(2);
  });

  it("yields on each lease while cancellation remains pending", async () => {
    const run = setup();
    run.worker.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.claim).toHaveBeenCalledTimes(5);
    expect(run.heartbeat).not.toHaveBeenCalled();
    expect(run.observeTurn).toHaveBeenCalledTimes(8);
    expect(run.completions()).toEqual([]);
  });

  it("does not repeat a stalled observation or commit a late result", async () => {
    const run = setup();
    const pending = deferred<LocalTurnObservation>();
    run.observeTurn.mockReturnValue(pending.promise);
    run.worker.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.claim).toHaveBeenCalledTimes(5);
    expect(run.cancelLocalRun).toHaveBeenCalledTimes(1);
    expect(run.observeTurn).toHaveBeenCalledTimes(1);
    expect(run.heartbeat).not.toHaveBeenCalled();
    pending.resolve(terminal);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.completions()).toEqual([]);
  });

  it("bounds stalled calls across effects and reuses slots after they settle", async () => {
    const run = setup();
    const pending = deferred<LocalTurnObservation>();
    run.observeTurn.mockReturnValue(pending.promise);
    let id = 0;
    run.claim.mockReset().mockImplementation(async () => ({
      claimed: {
        lease: run.first,
        execution: {
          ...cleanup,
          pending_effects: cleanup.pending_effects.map((effect) => ({
            ...effect,
            id: String(++id),
          })),
        },
      },
    }));
    for (let attempt = 0; attempt < 5; attempt++) {
      const done = run.worker.runOnce();
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
    }
    expect(run.observeTurn).toHaveBeenCalledTimes(4);
    pending.resolve(terminal);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.completions()).toEqual([]);
    await run.worker.runOnce();
    expect(run.completions()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops during a stalled cancellation without leaving timers", async () => {
    const run = setup();
    const pending = deferred<"cancel_requested">();
    run.cancelLocalRun.mockReturnValue(pending.promise);
    run.worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.cancelLocalRun).toHaveBeenCalledOnce();
    await run.worker.close();
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve("cancel_requested");
    await vi.advanceTimersByTimeAsync(0);
    expect(run.observeTurn).not.toHaveBeenCalled();
    expect(run.completions()).toEqual([]);
  });

  it("abandons a stalled observation immediately on heartbeat failure", async () => {
    const run = setup(5);
    const pending = deferred<LocalTurnObservation>();
    run.observeTurn.mockReturnValue(pending.promise);
    run.heartbeat.mockRejectedValue(new Error("disconnected"));
    const failed = expect(run.worker.runOnce()).rejects.toThrow("disconnected");
    await vi.advanceTimersByTimeAsync(1_666);
    await failed;
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve(terminal);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.completions()).toEqual([]);
  });
});
