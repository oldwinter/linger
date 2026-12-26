import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TeamHubRoomRunCancelResult,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { RoomExecutionDock } from "../agent-streaming-status-dock";
import { AgentRunStopButton } from "../room-run-controls";
import { RunStopRetryControl } from "./run-stop-retry-control";
import {
  beginRunStop,
  INITIAL_RUN_STOP_RETRY_STATE,
  receiveRunStopAck,
  receiveRunStopFailure,
  receiveRunStopTimeout,
  reconcileRunStopActiveRun,
  RUN_STOP_TIMEOUT_MS,
} from "./stop-retry-state";
import { resetRunStopRetryStoreForTests } from "./use-run-stop-retry";

afterEach(() => {
  cleanup();
  resetRunStopRetryStoreForTests();
  vi.useRealTimers();
});

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    id: "run-1",
    run_id: "run-1",
    room_id: "room-1",
    agent: {
      id: "agent-1",
      display_name: "Local",
      kind: "agent",
    },
    status: "active",
    replied: false,
    revision: 1,
    created_at: "2026-12-24T10:00:00Z",
    updated_at: "2026-12-24T10:00:00Z",
    ...overrides,
  };
}

describe("stop-retry-state pure machine", () => {
  it("binds stopping, 8s timeout, and idempotent retry to (roomKey, runId, requestId)", () => {
    const stopping = beginRunStop(INITIAL_RUN_STOP_RETRY_STATE, {
      roomKey: "tenant-1/room-1",
      runId: "run-a",
      nowMs: 1_000,
      createRequestId: () => "req-a-1",
    });
    expect(stopping.phase).toBe("stopping");
    expect(stopping.requestId).toBe("req-a-1");

    // Duplicate begin while stopping is ignored.
    expect(
      beginRunStop(stopping, {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        nowMs: 1_100,
        createRequestId: () => "req-a-2",
      }),
    ).toBe(stopping);

    // cancel_requested stays stopping until terminal confirmation or 8s timeout.
    const acked = receiveRunStopAck(stopping, {
      roomKey: "tenant-1/room-1",
      runId: "run-a",
      requestId: "req-a-1",
      status: "cancel_requested",
    });
    expect(acked.phase).toBe("stopping");

    // Before 8s does not time out.
    expect(
      receiveRunStopTimeout(acked, {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        requestId: "req-a-1",
        nowMs: 1_000 + RUN_STOP_TIMEOUT_MS - 1,
      }).phase,
    ).toBe("stopping");

    // At 8s transitions to retry_required.
    const timedOut = receiveRunStopTimeout(acked, {
      roomKey: "tenant-1/room-1",
      runId: "run-a",
      requestId: "req-a-1",
      nowMs: 1_000 + RUN_STOP_TIMEOUT_MS,
    });
    expect(timedOut.phase).toBe("retry_required");
    expect(timedOut.failureReason).toBe("timeout");

    // Retry reuses idempotent requestId.
    const retried = beginRunStop(timedOut, {
      roomKey: "tenant-1/room-1",
      runId: "run-a",
      nowMs: 12_000,
      createRequestId: () => "req-must-not-replace",
    });
    expect(retried.requestId).toBe("req-a-1");
    expect(retried.attemptCount).toBe(2);

    // Late/mismatched receipts are ignored; matching canceled transitions to stopped.
    expect(
      receiveRunStopAck(retried, {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        requestId: "wrong-req",
        status: "canceled",
      }).phase,
    ).toBe("stopping");

    expect(
      receiveRunStopAck(retried, {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        requestId: "req-a-1",
        status: "canceled",
      }).phase,
    ).toBe("stopped");
  });

  it("clears state immediately when switching activeRunId, roomKey, or reaching terminal state", () => {
    const failed = receiveRunStopFailure(
      beginRunStop(INITIAL_RUN_STOP_RETRY_STATE, {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        nowMs: 1_000,
        createRequestId: () => "req-a-1",
      }),
      {
        roomKey: "tenant-1/room-1",
        runId: "run-a",
        requestId: "req-a-1",
        reason: "server_unconfirmed",
      },
    );
    expect(failed.phase).toBe("retry_required");

    expect(
      reconcileRunStopActiveRun(failed, {
        activeRoomKey: "tenant-1/room-1",
        activeRunId: "run-b",
      }),
    ).toEqual(INITIAL_RUN_STOP_RETRY_STATE);

    expect(
      reconcileRunStopActiveRun(failed, {
        activeRoomKey: "tenant-1/room-2",
        activeRunId: "run-a",
      }),
    ).toEqual(INITIAL_RUN_STOP_RETRY_STATE);

    expect(
      reconcileRunStopActiveRun(failed, {
        activeRoomKey: "tenant-1/room-1",
        activeRunId: "run-a",
        activeRunIsTerminal: true,
      }),
    ).toEqual(INITIAL_RUN_STOP_RETRY_STATE);
  });
});

describe("AgentRunStopButton weak-network timeout, retry, and anti-mis-stop", () => {
  it("surfaces retry after 8s network black hole and succeeds on retry with the same requestId", async () => {
    vi.useFakeTimers();
    let resolveBlackHole!: (result: TeamHubRoomRunCancelResult) => void;
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubRoomRunCancelResult>((resolve) => {
            resolveBlackHole = resolve;
          }),
      )
      .mockResolvedValueOnce({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-blackhole",
        status: "canceled",
      });

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-blackhole"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop Local's task" });
    fireEvent.click(stopBtn);
    expect(stopBtn).toBeDisabled();
    expect(stopBtn).toHaveTextContent("Stopping");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS - 1);
    });
    expect(stopBtn).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Crossing 8 seconds surfaces explicit timeout alert and re-enables Retry stop.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(stopBtn).toBeEnabled();
    expect(stopBtn).toHaveTextContent("Retry stop");
    expect(stopBtn).toHaveAccessibleName("Retry stopping Local's task");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "No stop confirmation after 8s",
    );

    // Clicking Retry stop sends the exact same idempotent requestId and confirms stopped.
    await act(async () => {
      fireEvent.click(stopBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls[1]![0]).toBe(cancel.mock.calls[0]![0]);
    expect(stopBtn).toHaveTextContent("Stopped");
    expect(stopBtn).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Even if the hung first promise resolves late, it cannot break the stopped state.
    await act(async () => {
      resolveBlackHole({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-blackhole",
        status: "cancel_requested",
      });
      await Promise.resolve();
    });
    expect(stopBtn).toHaveTextContent("Stopped");
    queryClient.clear();
  });

  it("times out after 8s when cancel_requested never yields a terminal run state", async () => {
    vi.useFakeTimers();
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockResolvedValueOnce({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-receipt-stall",
        status: "cancel_requested",
      })
      .mockResolvedValueOnce({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-receipt-stall",
        status: "canceled",
      });

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-receipt-stall"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop Local's task" });
    await act(async () => {
      fireEvent.click(stopBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopBtn).toBeDisabled();
    expect(stopBtn).toHaveTextContent("Stopping");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    expect(stopBtn).toBeEnabled();
    expect(stopBtn).toHaveTextContent("Retry stop");
    expect(screen.getByRole("alert")).toHaveTextContent("8s");

    await act(async () => {
      fireEvent.click(stopBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopBtn).toHaveTextContent("Stopped");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls[1]![0]).toBe(cancel.mock.calls[0]![0]);
    queryClient.clear();
  });

  it("immediately invalidates Run A timeout and late receipt when switching to Run B", async () => {
    vi.useFakeTimers();
    let resolveLateRunA!: (result: TeamHubRoomRunCancelResult) => void;
    const cancelA = vi.fn(
      () =>
        new Promise<TeamHubRoomRunCancelResult>((resolve) => {
          resolveLateRunA = resolve;
        }),
    );
    const cancelB = vi.fn().mockResolvedValue({
      agent_actor_id: "actor-a",
      message_ids: ["msg-2"],
      run_id: "run-b",
      status: "canceled" as const,
    });

    const queryClient = new QueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelA}
          controlKey="actor-a"
          name="Local"
          runId="run-a"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    // Start stopping Run A and let it hang until timeout would normally fire.
    fireEvent.click(screen.getByRole("button", { name: "Stop Local's task" }));
    expect(
      screen.getByRole("button", { name: "Stop Local's task" }),
    ).toBeDisabled();

    // Switch active run from Run A to Run B (even without remounting the component).
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelB}
          controlKey="actor-a"
          name="Local"
          runId="run-b"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const btnB = screen.getByRole("button", { name: "Stop Local's task" });
    expect(btnB).toBeEnabled();
    expect(btnB).toHaveTextContent("Stop");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Advance past 8s and resolve Run A's late promise: Run B must stay completely clean and untouched.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS + 1_000);
      resolveLateRunA({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-a",
        status: "canceled",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(btnB).toBeEnabled();
    expect(btnB).toHaveTextContent("Stop");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(cancelB).not.toHaveBeenCalled();

    queryClient.clear();
  });
});

describe("RoomExecutionDock stop button visibility during compaction and post-compaction follow-up", () => {
  it("keeps the Stop button visible during context compaction and after a post-compaction follow-up run starts", async () => {
    const queryClient = new QueryClient();
    const cancelRoomRun = vi.fn().mockResolvedValue({
      agent_actor_id: "agent-1",
      message_ids: ["msg-1"],
      run_id: "run-compact-1",
      status: "cancel_requested" as const,
    });

    const compactionRun = makeRunStatus({
      id: "run-compact-1",
      run_id: "run-compact-1",
      replied: true,
      status: "active",
    });

    const compactionEvents: TeamHubRuntimePresentationEventRecord[] = [
      {
        event_ordinal: "1",
        segment_id: "seg-1",
        event: {
          type: "status.changed",
          status: "stopped",
          outcome: "completed",
        },
      },
      {
        event_ordinal: "2",
        segment_id: "seg-1",
        event: {
          type: "status.changed",
          status: "working",
        },
      },
      {
        event_ordinal: "3",
        segment_id: "seg-1",
        event: {
          type: "activity.started",
          activity_id: "act-compact-1",
          kind: "recovery",
          title: "context_compaction",
        },
      },
    ];

    const view = render(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[compactionRun]}
          runtimePresentationEventsByRunStatusId={{
            "run-compact-1": compactionEvents,
          }}
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    // Stop button stays visible during compaction even if replied was true and prior segment had a stopped marker.
    const compactStopBtn = await screen.findByRole("button", {
      name: "Stop Local's task",
    });
    expect(compactStopBtn).toBeEnabled();

    // Transition to a post-compaction follow-up run: Stop button remains visible and targets the new run.
    const followUpRun = makeRunStatus({
      id: "run-followup-2",
      run_id: "run-followup-2",
      replied: false,
      status: "active",
      created_at: "2026-12-24T10:01:00Z",
      updated_at: "2026-12-24T10:01:00Z",
    });

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[{ ...compactionRun, status: "completed" }, followUpRun]}
          runtimePresentationEventsByRunStatusId={{
            "run-compact-1": compactionEvents,
            "run-followup-2": [
              {
                event_ordinal: "1",
                segment_id: "seg-2",
                event: {
                  type: "status.changed",
                  status: "thinking",
                  title: "Continuing after compaction",
                },
              },
            ],
          }}
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const followUpStopBtn = await screen.findByRole("button", {
      name: "Stop Local's task",
    });
    expect(followUpStopBtn).toBeEnabled();
    fireEvent.click(followUpStopBtn);
    await waitFor(() =>
      expect(cancelRoomRun).toHaveBeenCalledWith(
        "run-followup-2",
        expect.any(String),
      ),
    );
    queryClient.clear();
  });

  it("keeps the Stop button visible on direct stopped(completed) -> compaction and post-compaction same-run thinking with replied=true (P2-7)", async () => {
    const queryClient = new QueryClient();
    const cancelRoomRun = vi.fn().mockResolvedValue({
      agent_actor_id: "agent-1",
      message_ids: ["msg-1"],
      run_id: "run-compact-direct",
      status: "cancel_requested" as const,
    });

    const run = makeRunStatus({
      id: "run-compact-direct",
      run_id: "run-compact-direct",
      replied: true,
      status: "active",
    });

    // Direct transition: stopped(completed) -> activity.started(context_compaction) with NO intermediate working status.changed.
    const directCompactionEvents: TeamHubRuntimePresentationEventRecord[] = [
      {
        event_ordinal: "1",
        segment_id: "seg-1",
        event: {
          type: "status.changed",
          status: "stopped",
          outcome: "completed",
        },
      },
      {
        event_ordinal: "2",
        segment_id: "seg-1",
        event: {
          type: "activity.started",
          activity_id: "act-compact-direct",
          kind: "recovery",
          title: "context_compaction",
        },
      },
    ];

    const view = render(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{
            "run-compact-direct": directCompactionEvents,
          }}
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const stopDuringDirectCompaction = await screen.findByRole("button", {
      name: "Stop Local's task",
    });
    expect(stopDuringDirectCompaction).toBeEnabled();

    // After compaction completes, the same Run continues thinking while replied remains true.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{
            "run-compact-direct": [
              ...directCompactionEvents,
              {
                event_ordinal: "3",
                segment_id: "seg-1",
                event: {
                  type: "activity.finished",
                  activity_id: "act-compact-direct",
                  outcome: "succeeded",
                },
              },
              {
                event_ordinal: "4",
                segment_id: "seg-1",
                event: {
                  type: "status.changed",
                  status: "thinking",
                  title: "Thinking after compaction",
                },
              },
            ],
          }}
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const stopAfterCompactionThinking = await screen.findByRole("button", {
      name: "Stop Local's task",
    });
    expect(stopAfterCompactionThinking).toBeEnabled();
    queryClient.clear();
  });
});

describe("Round 2 adversarial regression coverage (P1-4, P2-3, P2-6, P2-8, P3)", () => {
  it("ignores late Attempt 1 failure after Attempt 2 already confirmed stopped or is still stopping (P1-4)", async () => {
    vi.useFakeTimers();
    let rejectAttempt1!: (err: Error) => void;
    let resolveAttempt2!: (res: TeamHubRoomRunCancelResult) => void;
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubRoomRunCancelResult>((_resolve, reject) => {
            rejectAttempt1 = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubRoomRunCancelResult>((resolve) => {
            resolveAttempt2 = resolve;
          }),
      );

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-attempt-race"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const btn = screen.getByRole("button", { name: "Stop Local's task" });
    fireEvent.click(btn);
    expect(btn).toBeDisabled();

    // Wait 8s so Attempt 1 times out and enters retry_required.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    expect(btn).toBeEnabled();
    expect(btn).toHaveAccessibleName("Retry stopping Local's task");

    // Start Attempt 2 (reuses same requestId K, gets attemptSeq = 2).
    fireEvent.click(btn);
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent("Stopping");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls[1]![0]).toBe(cancel.mock.calls[0]![0]);

    // While Attempt 2 is stopping, Attempt 1 rejects late (503).
    // Attempt 2 must remain stopping with its 8s timer intact!
    await act(async () => {
      rejectAttempt1(new Error("503 late failure from attempt 1"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent("Stopping");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Advance 4s (Attempt 2 still has 4s left); resolve Attempt 2 as canceled -> stopped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      resolveAttempt2({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-attempt-race",
        status: "canceled",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(btn).toHaveTextContent("Stopped");
    expect(btn).toBeDisabled();

    // Advancing past Attempt 2's original 8s deadline cannot revert stopped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    expect(btn).toHaveTextContent("Stopped");
    queryClient.clear();
  });

  it("ignores late Attempt 1 failure after Attempt 2 already reached stopped (P1-4 pure + hook)", async () => {
    vi.useFakeTimers();
    let rejectAttempt1!: (err: Error) => void;
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubRoomRunCancelResult>((_resolve, reject) => {
            rejectAttempt1 = reject;
          }),
      )
      .mockResolvedValueOnce({
        agent_actor_id: "actor-a",
        message_ids: ["msg-1"],
        run_id: "run-already-stopped",
        status: "canceled",
      });

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-already-stopped"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    const btn = screen.getByRole("button", { name: "Stop Local's task" });
    fireEvent.click(btn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });

    // Attempt 2 confirms canceled immediately.
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(btn).toHaveTextContent("Stopped");

    // Attempt 1 rejects late after Attempt 2 is already stopped -> must stay stopped.
    await act(async () => {
      rejectAttempt1(new Error("late 503"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(btn).toHaveTextContent("Stopped");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    queryClient.clear();
  });

  it("fails closed when receipt run_id mismatches requested runId and accepts omitted run_id (P2-3)", async () => {
    const cancelMismatch = vi.fn().mockResolvedValue({
      agent_actor_id: "actor-a",
      message_ids: ["msg-1"],
      run_id: "run-other",
      status: "canceled" as const,
    });
    const queryClient = new QueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelMismatch}
          controlKey="actor-a"
          name="Local"
          runId="run-requested"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop Local's task" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("not confirmed yet");
    expect(
      screen.getByRole("button", { name: "Retry stopping Local's task" }),
    ).toBeEnabled();
    view.unmount();

    // Omitted/empty run_id from older server remains backward-compatible.
    const cancelLegacy = vi.fn().mockResolvedValue({
      agent_actor_id: "actor-a",
      message_ids: ["msg-2"],
      run_id: "",
      status: "canceled" as const,
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelLegacy}
          controlKey="actor-b"
          name="Local"
          runId="run-legacy"
          scopeKey={["teamhub", "tenant-1", "room-1"]}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop Local's task" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Stop Local's task" }),
      ).toHaveTextContent("Stopped"),
    );
    queryClient.clear();
  });

  it("clears retry_required state when leaving the room (dock unmount) or on queryClient.clear() logout (P2-6)", async () => {
    const queryClient = new QueryClient();
    const cancelRoomRun = vi
      .fn()
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValue({
        agent_actor_id: "agent-1",
        message_ids: ["msg-1"],
        run_id: "run-leave-1",
        status: "canceled" as const,
      });

    const run = makeRunStatus({
      id: "run-leave-1",
      run_id: "run-leave-1",
      status: "active",
      replied: false,
    });

    const firstMount = render(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{}}
          scopeKey={["teamhub", "tenant-1", "room-leave"]}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop Local's task" }),
    );
    await screen.findByRole("alert");
    expect(
      screen.getByRole("button", { name: "Retry stopping Local's task" }),
    ).toBeEnabled();

    // Leaving the room unmounts RoomExecutionDock and purges stale retry state.
    firstMount.unmount();

    const secondMount = render(
      <QueryClientProvider client={queryClient}>
        <RoomExecutionDock
          cancelRoomRun={cancelRoomRun}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{}}
          scopeKey={["teamhub", "tenant-1", "room-leave"]}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Stop Local's task" }),
    ).toHaveTextContent("Stop");
    secondMount.unmount();

    // Now test queryClient.clear() (logout / account switch) directly on AgentRunStopButton.
    const cancelLogout = vi.fn().mockRejectedValue(new Error("offline"));
    const mountBeforeLogout = render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelLogout}
          controlKey="actor-a"
          name="Local"
          runId="run-logout-1"
          scopeKey={["teamhub", "tenant-1", "room-logout"]}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop Local's task" }));
    await screen.findByRole("alert");
    mountBeforeLogout.unmount();

    act(() => {
      queryClient.clear();
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancelLogout}
          controlKey="actor-a"
          name="Local"
          runId="run-logout-1"
          scopeKey={["teamhub", "tenant-1", "room-logout"]}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stop Local's task" }),
    ).toHaveTextContent("Stop");
    queryClient.clear();
  });

  it("wires retryStopAria, avoids duplicate polite live-region alert text, and restores keyboard focus without stealing user-moved focus (P2-8, P3)", async () => {
    vi.useFakeTimers();
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockImplementation(
        () => new Promise<TeamHubRoomRunCancelResult>(() => {}),
      );

    const queryClient = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-focus-1"
          scopeKey={["teamhub", "tenant-1", "room-focus"]}
        />
        <button type="button">Other control</button>
      </QueryClientProvider>,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop Local's task" });
    stopBtn.focus();
    expect(document.activeElement).toBe(stopBtn);

    fireEvent.click(stopBtn);
    // Simulate a real browser dropping focus to document.body when the button becomes disabled.
    document.body.tabIndex = -1;
    document.body.focus();
    expect(document.activeElement).toBe(document.body);
    document.body.removeAttribute("tabindex");

    // Timeout transitions stopping -> retry_required and restores focus to Retry button.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    const retryBtn = screen.getByRole("button", {
      name: "Retry stopping Local's task",
    });
    expect(retryBtn).toBeEnabled();
    expect(document.activeElement).toBe(retryBtn);

    // Polite live region is empty while role="alert" is visible (no duplicate/conflicting announcement).
    const politeRegion = container.querySelector('[aria-live="polite"]');
    expect(politeRegion).not.toBeNull();
    expect(politeRegion?.textContent).toBe("");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "No stop confirmation after 8s",
    );

    // Now click Retry, move focus deliberately to another control, and confirm focus is NOT stolen on next timeout.
    fireEvent.click(retryBtn);
    const otherBtn = screen.getByRole("button", { name: "Other control" });
    otherBtn.focus();
    expect(document.activeElement).toBe(otherBtn);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    expect(document.activeElement).toBe(otherBtn);
    queryClient.clear();
  });

  it("keeps sentinel alive past 5-minute QueryClient GC (6 min) while still clearing immediately on queryClient.clear()", async () => {
    vi.useFakeTimers();
    const cancel = vi
      .fn<(requestId: string) => Promise<TeamHubRoomRunCancelResult>>()
      .mockImplementation(
        () => new Promise<TeamHubRoomRunCancelResult>(() => {}),
      );

    // Match production QueryClient default 5-minute (300,000 ms) gcTime.
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          gcTime: 5 * 60 * 1_000,
        },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AgentRunStopButton
          cancel={cancel}
          controlKey="actor-a"
          name="Local"
          runId="run-gc-survival"
          scopeKey={["teamhub", "tenant-1", "room-gc"]}
        />
      </QueryClientProvider>,
    );

    const btn = screen.getByRole("button", { name: "Stop Local's task" });
    fireEvent.click(btn);
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent("Stopping");

    // Advance 8s -> enters retry_required, then advance to 6 minutes total (360,000 ms > 5 min default GC).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_STOP_TIMEOUT_MS);
    });
    expect(btn).toHaveAccessibleName("Retry stopping Local's task");
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Also verify an active Stopping button survives the 5-minute GC window (e.g. long-lived QueryClient).
    render(
      <QueryClientProvider client={queryClient}>
        <RunStopRetryControl
          cancel={cancel}
          controlKey="actor-b"
          name="Reviewer"
          runId="run-gc-stopping"
          scopeKey={["teamhub", "tenant-1", "room-gc"]}
          timeoutMs={400_000}
        />
      </QueryClientProvider>,
    );
    const stoppingBtn = screen.getByRole("button", {
      name: "Stop Reviewer's task",
    });
    fireEvent.click(stoppingBtn);
    expect(stoppingBtn).toBeDisabled();
    expect(stoppingBtn).toHaveTextContent("Stopping");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(360_000);
    });
    // Both retry_required (Local) and active stopping (Reviewer) survive 6 minutes untouched!
    expect(btn).toHaveAccessibleName("Retry stopping Local's task");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(stoppingBtn).toBeDisabled();
    expect(stoppingBtn).toHaveTextContent("Stopping");

    // Calling queryClient.clear() (logout / account switch) still wipes all slots immediately!
    act(() => {
      queryClient.clear();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stop Local's task" }),
    ).toHaveTextContent("Stop");
    expect(
      screen.getByRole("button", { name: "Stop Reviewer's task" }),
    ).toHaveTextContent("Stop");
  });
});
