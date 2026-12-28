import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { tenantRoomActivityQueryKey } from "./room-queries";
import {
  groupRunningTasksByRoom,
  useRoomActivity,
  type TenantFailedRoomRun,
  type TenantRunningTask,
} from "./use-room-activity";

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

function activitySnapshot(
  runningRoomIds: readonly string[] = [],
  failedRoomIds: readonly string[] = [],
  runningTasks: readonly TenantRunningTask[] = [],
  failedRooms?: readonly TenantFailedRoomRun[],
) {
  return {
    failed_room_ids: [...failedRoomIds],
    ...(failedRooms ? { failed_rooms: [...failedRooms] } : {}),
    running_room_ids: [...runningRoomIds],
    running_tasks: [...runningTasks],
  };
}

function setup() {
  const runtime = createTestTeamHubRuntime();
  const read = vi.fn<TestRouteHandler>(() => activitySnapshot(["room-a"]));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", read);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  return { read, queryClient, wrapper };
}

describe("Room activity batch polling", () => {
  it("reuses one tenant snapshot through rerenders, clears failed refreshes, and recovers", async () => {
    const { read, queryClient, wrapper } = setup();
    const { result, rerender, unmount } = renderHook(
      ({ tenantId, enabled }) => useRoomActivity(tenantId, enabled),
      { initialProps: { tenantId: "tenant-a", enabled: true }, wrapper },
    );
    await waitFor(() =>
      expect(result.current.runningRoomIds).toEqual(["room-a"]),
    );
    rerender({ tenantId: "tenant-a", enabled: true });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockReturnValueOnce(teamHubErrorResponse(503, "OFFLINE"));
    await act(() =>
      queryClient.refetchQueries({
        queryKey: tenantRoomActivityQueryKey("tenant-a"),
      }),
    );
    await waitFor(() => expect(result.current.runningRoomIds).toEqual([]));
    read.mockReturnValue(activitySnapshot());
    await act(() =>
      queryClient.refetchQueries({
        queryKey: tenantRoomActivityQueryKey("tenant-a"),
      }),
    );
    await waitFor(() =>
      expect(
        queryClient.getQueryState(tenantRoomActivityQueryKey("tenant-a"))
          ?.status,
      ).toBe("success"),
    );
    expect(result.current.runningRoomIds).toEqual([]);
    read.mockReturnValue(activitySnapshot(["room-b"]));
    rerender({ tenantId: "tenant-b", enabled: true });
    expect(result.current.runningRoomIds).toEqual([]);
    await waitFor(() =>
      expect(result.current.runningRoomIds).toEqual(["room-b"]),
    );
    rerender({ tenantId: "tenant-b", enabled: false });
    expect(result.current.runningRoomIds).toEqual([]);
    unmount();
    queryClient.clear();
  });

  it("pauses polling in the background, refreshes on return, and stops on unmount", async () => {
    vi.useFakeTimers();
    const { read, queryClient, wrapper } = setup();
    const { result, unmount } = renderHook(
      () => useRoomActivity("tenant-a", true),
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.runningRoomIds).toEqual(["room-a"]);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(read).toHaveBeenCalledTimes(2);
    act(() => focusManager.setFocused(false));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      focusManager.setFocused(true);
    });
    expect(read).toHaveBeenCalledTimes(3);
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(read).toHaveBeenCalledTimes(3);
    queryClient.clear();
  });

  it("aborts the old tenant request and does not request activity outside Room navigation", async () => {
    const { read, queryClient, wrapper } = setup();
    read.mockImplementation(() => new Promise(() => {}));
    const { rerender, unmount } = renderHook(
      ({ tenantId, enabled }) => useRoomActivity(tenantId, enabled),
      { initialProps: { tenantId: "tenant-a", enabled: false }, wrapper },
    );
    expect(read).not.toHaveBeenCalled();
    rerender({ tenantId: "tenant-a", enabled: true });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const oldSignal = read.mock.calls[0]![0].request.signal;
    rerender({ tenantId: "tenant-b", enabled: true });
    expect(oldSignal.aborted).toBe(true);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    unmount();
    expect(read.mock.calls[1]![0].request.signal.aborted).toBe(true);
    queryClient.clear();
  });

  it("returns failed Room IDs from the snapshot", async () => {
    const { read, wrapper } = setup();
    read.mockReturnValue(activitySnapshot([], ["room-failed"]));
    const { result } = renderHook(() => useRoomActivity("tenant-a", true), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.failedRoomIds).toEqual(["room-failed"]),
    );
    expect(result.current.runningRoomIds).toEqual([]);
  });

  it("uses the refreshed server state without retaining a local working marker", async () => {
    const { read, queryClient, wrapper } = setup();
    const { result } = renderHook(() => useRoomActivity("tenant-a", true), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.runningRoomIds).toEqual(["room-a"]),
    );
    read.mockReturnValue(activitySnapshot());
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: tenantRoomActivityQueryKey("tenant-a"),
      }),
    );
    await waitFor(() => expect(result.current.runningRoomIds).toEqual([]));
    queryClient.clear();
  });

  it("exposes runningTasks and groups them across origin_room_id and assignee_room_id without duplicates", async () => {
    const delegatedTask: TenantRunningTask = {
      assignee_agent_id: "actor-specialist",
      assignee_name: "Code Reviewer",
      assignee_room_id: "room-specialist-dm",
      latest_summary: "Running unit tests",
      origin_room_id: "room-another-me",
      started_at: "2026-07-24T10:00:00Z",
      status: "running",
      task_id: "task-1",
      title: "Review PR #337",
      work_item_id: "task-1",
    };
    const selfDirectTask: TenantRunningTask = {
      assignee_agent_id: "actor-another-me",
      assignee_name: "Another Me",
      assignee_room_id: "room-another-me",
      origin_room_id: "room-another-me",
      started_at: "2026-07-24T10:01:00Z",
      status: "waiting_for_approval",
      task_id: "task-2",
      title: "Confirm deployment",
      work_item_id: "task-2",
    };
    const { read, wrapper } = setup();
    read.mockReturnValue(
      activitySnapshot([], [], [delegatedTask, selfDirectTask]),
    );
    const { result } = renderHook(() => useRoomActivity("tenant-a", true), {
      wrapper,
    });
    await waitFor(() => expect(result.current.runningTasks).toHaveLength(2));
    expect(
      result.current.runningTasksByRoom
        .get("room-another-me")
        ?.map((item) => item.task_id),
    ).toEqual(["task-1", "task-2"]);
    expect(
      result.current.runningTasksByRoom
        .get("room-specialist-dm")
        ?.map((item) => item.task_id),
    ).toEqual(["task-1"]);
    expect(result.current.isHealthy).toBe(true);

    // Deduplicate identical task_ids even if repeated in raw input.
    const deduped = groupRunningTasksByRoom([delegatedTask, delegatedTask]);
    expect(deduped.get("room-another-me")).toHaveLength(1);
    expect(deduped.get("room-specialist-dm")).toHaveLength(1);
  });

  it("indexes failedRooms by both parent room_id and thread status_room_id while excluding running rooms", async () => {
    const failedThreadRun: TenantFailedRoomRun = {
      agent_actor_id: "actor-evolver",
      agent_display_name: "Linger Evolver",
      attempt_count: 2,
      event_ordinal: 4,
      failed_at: "2026-12-09T11:20:00Z",
      failure: {
        code: "model_service_error",
        detail: "HTTP 502 upstream gateway error",
        runtime_type: "codex",
      },
      latest_activity: "Checking PR #731",
      room_id: "room-evolver",
      run_id: "run-failed-thread",
      status_room_id: "thread-731",
      status_room_name: "PR #731",
    };
    const suppressedByRunning: TenantFailedRoomRun = {
      agent_actor_id: "actor-linger",
      agent_display_name: "Linger",
      attempt_count: 1,
      event_ordinal: 1,
      failed_at: "2026-12-09T11:19:00Z",
      room_id: "room-running",
      run_id: "run-old-failed",
    };
    const { read, wrapper } = setup();
    read.mockReturnValue(
      activitySnapshot(
        ["room-running"],
        ["room-running", "room-evolver"],
        [],
        [suppressedByRunning, failedThreadRun],
      ),
    );
    const { result } = renderHook(() => useRoomActivity("tenant-a", true), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.failedRoomIds).toEqual(["room-evolver"]),
    );
    expect(result.current.failedRooms).toEqual([failedThreadRun]);
    expect(result.current.failedRoomsByRoomId.get("room-evolver")).toEqual(
      failedThreadRun,
    );
    expect(result.current.failedRoomsByRoomId.get("thread-731")).toEqual(
      failedThreadRun,
    );
    expect(result.current.failedRoomsByRoomId.has("room-running")).toBe(false);
  });

  it("normalizes running_room_activities strictly into shell/python and ignores malformed values", async () => {
    const { read, wrapper } = setup();
    read.mockReturnValue({
      failed_room_ids: [],
      running_room_ids: ["room-sh", "room-py", "room-bad"],
      running_room_activities: {
        "room-sh": "shell",
        "room-py": "python",
        "room-bad": "raw-command-not-allowed" as unknown as "shell",
      },
    });
    const { result } = renderHook(() => useRoomActivity("tenant-a", true), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.runningRoomActivities).toEqual({
        "room-py": "python",
        "room-sh": "shell",
      }),
    );
  });
});
