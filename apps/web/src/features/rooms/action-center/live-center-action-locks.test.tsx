import { QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { NeedsYouInboxController } from "./use-needs-you-inbox";
import { useLiveCenterActions } from "./use-live-center-actions";

describe("useLiveCenterActions synchronous ref locks (#1768)", () => {
  it("blocks same-frame double-invocations on stop task, stop room runs, and mark room read", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    let resolveTaskCancel!: (v: unknown) => void;
    const taskCancelSpy = vi.fn(
      () => new Promise((resolve) => (resolveTaskCancel = resolve)),
    );
    let resolveRunStatuses!: (v: unknown) => void;
    const runStatusesSpy = vi.fn(
      () => new Promise((resolve) => (resolveRunStatuses = resolve)),
    );
    let resolveRunCancel!: (v: unknown) => void;
    const runCancelSpy = vi.fn(
      () => new Promise((resolve) => (resolveRunCancel = resolve)),
    );
    let resolveReadState!: (v: unknown) => void;
    const readStateSpy = vi.fn(
      () => new Promise((resolve) => (resolveReadState = resolve)),
    );

    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
      taskCancelSpy,
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/run-statuses", runStatusesSpy);
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/runs/{runId}/cancel",
      runCancelSpy,
    );
    runtime.server.on("PUT", "/v0/rooms/{roomId}/read-state", readStateSpy);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fakeInbox = {
      refresh: vi.fn(async () => undefined),
      snoozeItem: vi.fn(async () => undefined),
      unsnoozeItem: vi.fn(async () => undefined),
    } as unknown as NeedsYouInboxController;

    const { result } = renderHook(() =>
      useLiveCenterActions({
        canFetch: false,
        inbox: fakeInbox,
        markIgnoredTask: vi.fn(),
        queryClient,
        refetchWorkItems: vi.fn(async () => undefined),
        runtime,
        tenantId,
        unignoreTask: vi.fn(),
      }),
    );

    const task = {
      origin_room_id: "room-1",
      status: "running",
      task_id: "bg-task-1",
    };

    let stopTask1!: Promise<void>;
    let stopTask2!: Promise<void>;
    act(() => {
      stopTask1 = result.current.handleStopBackgroundTask(task as never);
      stopTask2 = result.current.handleStopBackgroundTask(task as never);
    });
    await waitFor(() => expect(taskCancelSpy).toHaveBeenCalledTimes(1));
    resolveTaskCancel({ ok: true });
    await act(async () => {
      await Promise.all([stopTask1, stopTask2]);
    });
    expect(taskCancelSpy).toHaveBeenCalledTimes(1);

    let stopRoom1!: Promise<void>;
    let stopRoom2!: Promise<void>;
    act(() => {
      stopRoom1 = result.current.handleStopRoomRuns("room-1");
      stopRoom2 = result.current.handleStopRoomRuns("room-1");
    });
    await waitFor(() => expect(runStatusesSpy).toHaveBeenCalledTimes(1));
    resolveRunStatuses({
      items: [{ replied: false, run_id: "run-1", status: "active" }],
    });
    await waitFor(() => expect(runCancelSpy).toHaveBeenCalledTimes(1));
    resolveRunCancel({ ok: true });
    await act(async () => {
      await Promise.all([stopRoom1, stopRoom2]);
    });
    expect(runCancelSpy).toHaveBeenCalledTimes(1);

    const unreadRoom = {
      id: "room-1",
      latest_room_seq: 10,
      read_through_room_seq: 5,
      unread_count: 2,
      unread_mention_count: 1,
    } as unknown as TeamHubRoomListItem;

    let read1!: Promise<void>;
    let read2!: Promise<void>;
    act(() => {
      read1 = result.current.handleMarkRoomRead(unreadRoom);
      read2 = result.current.handleMarkRoomRead(unreadRoom);
    });
    await waitFor(() => expect(readStateSpy).toHaveBeenCalledTimes(1));
    resolveReadState({ through_room_seq: 10 });
    await act(async () => {
      await Promise.all([read1, read2]);
    });
    expect(readStateSpy).toHaveBeenCalledTimes(1);

    let resolveSingleDismiss!: (v: unknown) => void;
    let resolveBatchDismiss!: (v: unknown) => void;
    const dismissSpy = vi.fn(({ body }: { body: unknown }) => {
      const ids = (body as { run_ids?: string[] } | null)?.run_ids ?? [];
      return new Promise((resolve) => {
        if (ids.length > 1) resolveBatchDismiss = resolve;
        else resolveSingleDismiss = resolve;
      });
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/room-activity/failed-runs/dismiss",
      dismissSpy,
    );

    let dismiss1!: Promise<void>;
    let dismiss2!: Promise<void>;
    act(() => {
      dismiss1 = result.current.handleDismissFailedRun("run-fail-1");
      dismiss2 = result.current.handleDismissFailedRun("run-fail-1");
    });
    await waitFor(() => expect(dismissSpy).toHaveBeenCalledTimes(1));
    resolveSingleDismiss({ dismissed_count: 1 });
    await act(async () => {
      await Promise.all([dismiss1, dismiss2]);
    });
    expect(dismissSpy).toHaveBeenCalledTimes(1);

    let batch1!: Promise<void>;
    let batch2!: Promise<void>;
    act(() => {
      batch1 = result.current.handleDismissFailedRuns(
        ["run-fail-2", "run-fail-3"],
        { batch: true },
      );
      batch2 = result.current.handleDismissFailedRuns(
        ["run-fail-2", "run-fail-3"],
        { batch: true },
      );
    });
    await waitFor(() => expect(dismissSpy).toHaveBeenCalledTimes(2));
    resolveBatchDismiss({ dismissed_count: 2 });
    await act(async () => {
      await Promise.all([batch1, batch2]);
    });
    expect(dismissSpy).toHaveBeenCalledTimes(2);
  });
});
