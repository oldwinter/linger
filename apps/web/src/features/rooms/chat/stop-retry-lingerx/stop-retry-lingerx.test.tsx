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
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Stop didn't go through",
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
});
