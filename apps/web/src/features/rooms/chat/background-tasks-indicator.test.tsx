import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteRequest } from "@/test/teamhub-test-server";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import type { TenantRunningTask } from "../use-room-activity";
import { RoomExecutionDock } from "./agent-streaming-status-dock";
import {
  OPEN_ACTION_CENTER_EVENT,
  runningFor,
  sortBackgroundTasks,
} from "./background-tasks-indicator";

const now = Date.parse("2026-10-28T14:31:00Z");

function makeTask(
  overrides: Partial<TenantRunningTask> & { task_id: string; title: string },
): TenantRunningTask {
  return {
    assignee_agent_id: "actor-codex",
    assignee_name: "Codex",
    latest_summary: "Inspecting release checklist…",
    origin_room_id: "room-1",
    started_at: "2026-10-28T14:05:00Z",
    status: "running",
    work_item_id: `wi-${overrides.task_id}`,
    ...overrides,
  };
}

function makeActiveRun(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
    created_at: "2026-10-28T14:30:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "run-1",
    status: "active",
    updated_at: "2026-10-28T14:30:10Z",
    ...overrides,
  };
}

const planEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
  {
    event: {
      steps: [
        { content: "Inspect codebase", status: "completed" },
        { content: "Implement unified dock", status: "in_progress" },
      ],
      type: "plan.updated",
    },
    event_ordinal: "1",
    segment_id: "seg-1",
  },
];

const tasks: TenantRunningTask[] = [
  makeTask({
    latest_summary: "Comparing competitor pricing rows…",
    started_at: "2026-10-28T14:05:00Z",
    task_id: "task-1",
    title: "Summarize last week's competitor table",
  }),
  makeTask({
    latest_summary: "Drafting launch announcement for Lena…",
    started_at: "2026-10-28T14:27:00Z",
    task_id: "task-2",
    title: "Draft the launch email to Lena",
  }),
];

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe("RoomExecutionDock", () => {
  it("renders nothing when foreground is idle and there are no background tasks", () => {
    const { container } = render(<RoomExecutionDock backgroundTasks={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders State A (foreground streaming only) without any background chip or floating offset", () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeActiveRun();
    const { container } = renderWithQuery(
      <RoomExecutionDock
        backgroundTasks={[]}
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-1",
          roomKind: "room",
          tenantId: "tenant-1",
        }}
        onViewActivity={vi.fn()}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: planEvents }}
      />,
    );

    const dock = screen.getByTestId("agent-streaming-status-dock");
    expect(dock).toHaveAttribute("data-dock-mode", "foreground");
    expect(screen.queryByTestId("room-execution-bg-chip")).toBeNull();
    expect(container.querySelector(".bottom-10")).toBeNull();
    expect(container.querySelector(".bottom-2")).toBeNull();
    expect(screen.getByRole("button", { name: "Activity" })).toBeVisible();
  });

  it("renders State B for a single cross-room running task with inline cancel, origin room, and task opening", async () => {
    const crossRoomTask = makeTask({
      origin_room_id: "room-war",
      started_at: "2026-10-28T14:25:00Z",
      task_id: "task-cross",
      title: "Audit release checks",
    });
    const onOpenTask = vi.fn();
    const onCancelTask = vi.fn().mockResolvedValue(undefined);

    render(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onCancelTask,
          onOpenTask,
          roomId: "room-dm-codex",
          roomNamesById: { "room-war": "Release War Room" },
          tenantId: "tenant-1",
        }}
        backgroundTasks={[crossRoomTask]}
      />,
    );

    const dock = screen.getByTestId("agent-streaming-status-dock");
    expect(dock).toHaveAttribute("data-dock-mode", "background");
    expect(dock).toHaveTextContent("Background task: Audit release checks");
    expect(dock).toHaveTextContent("From Release War Room");
    expect(dock).toHaveTextContent("6 min");

    fireEvent.click(
      screen.getByRole("button", { name: "Open task Audit release checks" }),
    );
    expect(onOpenTask).toHaveBeenCalledWith(crossRoomTask);

    fireEvent.click(
      screen.getByRole("button", { name: "Cancel Audit release checks" }),
    );
    await waitFor(() =>
      expect(onCancelTask).toHaveBeenCalledWith(crossRoomTask),
    );
  });

  it("renders State B for multiple running tasks with latest title and expands the upward popover", () => {
    render(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onOpenTask: vi.fn(),
          roomId: "room-1",
          tenantId: "tenant-1",
        }}
        backgroundTasks={tasks}
      />,
    );

    const dock = screen.getByTestId("agent-streaming-status-dock");
    expect(dock).toHaveTextContent(
      "2 background tasks running · Draft the launch email to Lena",
    );

    const expandButton = screen.getByRole("button", {
      name: "Expand background tasks",
    });
    expect(expandButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandButton);

    const popover = screen.getByRole("region", { name: "Background tasks" });
    expect(popover).toBeVisible();
    // Regression guard: BackgroundTasksPopover sits at `bottom-full` and must
    // never live inside `.room-notice-enter` or an `overflow-hidden` wrapper.
    expect(popover.closest(".room-notice-enter")).toBeNull();
    expect(popover.parentElement).toBe(dock);
    expect(dock).not.toHaveClass("room-notice-enter");
    expect(dock).not.toHaveClass("overflow-hidden");
    expect(within(popover).getByText("Background tasks (2)")).toBeVisible();
    expect(
      within(popover).getByText("Summarize last week's competitor table"),
    ).toBeVisible();
    expect(
      within(popover).getByText("Drafting launch announcement for Lena…"),
    ).toBeVisible();
    expect(within(popover).getByText("26 min")).toBeVisible();
    expect(within(popover).getByText("4 min")).toBeVisible();

    const collapseButton = screen.getByRole("button", {
      name: "Collapse background tasks",
    });
    expect(collapseButton).toHaveAttribute("aria-expanded", "true");
    expect(collapseButton).toHaveAttribute("aria-controls", popover.id);
    fireEvent.click(collapseButton);
    expect(screen.queryByTestId("background-tasks-popover")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Expand background tasks" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("resets open popover state when background tasks clear while foreground stays active", () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeActiveRun();
    const { rerender } = renderWithQuery(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onOpenTask: vi.fn(),
          roomId: "room-1",
          tenantId: "tenant-1",
        }}
        backgroundTasks={tasks}
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-1",
          roomKind: "room",
          tenantId: "tenant-1",
        }}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: planEvents }}
      />,
    );

    fireEvent.click(screen.getByTestId("room-execution-bg-chip"));
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <RoomExecutionDock
          backgroundTaskControls={{
            now,
            onOpenTask: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={[]}
          liveRunControls={{
            client: runtime.client,
            onSendSteer: vi.fn(),
            roomId: "room-1",
            roomKind: "room",
            tenantId: "tenant-1",
          }}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{ [run.id]: planEvents }}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("background-tasks-popover")).toBeNull();

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <RoomExecutionDock
          backgroundTaskControls={{
            now,
            onOpenTask: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={tasks}
          liveRunControls={{
            client: runtime.client,
            onSendSteer: vi.fn(),
            roomId: "room-1",
            roomKind: "room",
            tenantId: "tenant-1",
          }}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{ [run.id]: planEvents }}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("background-tasks-popover")).toBeNull();
  });

  it("renders State D waiting_for_approval amber override and pins waiting tasks at the top of the popover", () => {
    const runningTask = makeTask({
      started_at: "2026-10-28T14:00:00Z",
      status: "running",
      task_id: "task-run",
      title: "Run nightly tests",
    });
    const waitingTask = makeTask({
      latest_summary: "Waiting for deploy confirmation",
      origin_room_id: "room-release",
      started_at: "2026-10-28T14:20:00Z",
      status: "waiting_for_approval",
      task_id: "task-wait",
      title: "Confirm production deploy",
    });

    render(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onOpenTask: vi.fn(),
          roomId: "room-1",
          roomNamesById: { "room-release": "Release Room" },
          tenantId: "tenant-1",
        }}
        backgroundTasks={[runningTask, waitingTask]}
      />,
    );

    const warningRow = screen.getByTestId("room-execution-warning-row");
    expect(warningRow.className).toContain("bg-(--app-status-warning-surface)");
    expect(warningRow.className).toContain("text-(--app-status-warning-text)");
    expect(warningRow.className).not.toContain("dark:");
    expect(warningRow).toHaveTextContent("1 waiting for approval · 2 tasks");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Review background tasks waiting for approval",
      }),
    );

    const popover = screen.getByTestId("background-tasks-popover");
    const items = within(popover).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Confirm production deploy");
    expect(items[0]).toHaveTextContent("Waiting for approval");
    expect(items[0]).toHaveTextContent("From Release Room");
    expect(items[1]).toHaveTextContent("Run nightly tests");
  });

  it("renders State C (foreground + background) with compact chip, narrow-container classes, and mutually exclusive expansion", async () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeActiveRun();
    const waitingTask = makeTask({
      status: "waiting_for_approval",
      task_id: "task-wait-c",
      title: "Approve migration",
    });

    renderWithQuery(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onOpenTask: vi.fn(),
          roomId: "room-1",
          tenantId: "tenant-1",
        }}
        backgroundTasks={[waitingTask, tasks[0]!]}
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-1",
          roomKind: "room",
          tenantId: "tenant-1",
        }}
        onViewActivity={vi.fn()}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: planEvents }}
      />,
    );

    const dock = screen.getByTestId("agent-streaming-status-dock");
    expect(dock).toHaveAttribute("data-dock-mode", "combined");
    expect(dock).toHaveClass("@container");

    const chip = screen.getByTestId("room-execution-bg-chip");
    expect(chip).toHaveAttribute("data-tone", "warning");
    expect(chip.className).toContain("bg-(--app-status-warning-surface)");
    expect(chip.className).toContain("text-(--app-status-warning-text)");
    expect(within(chip).getByText("1 approval")).toHaveClass(
      "@max-[520px]:hidden",
    );
    expect(within(chip).getByText("1")).toHaveClass(
      "hidden",
      "@max-[520px]:inline",
    );

    const activityBtn = screen.getByRole("button", { name: "Activity" });
    expect(activityBtn).toHaveClass("@max-[520px]:hidden");

    // Open Background Tasks Popover first.
    fireEvent.click(chip);
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();
    expect(screen.queryByTestId("live-run-details-panel")).toBeNull();

    // Expanding LiveRunDetailsPanel closes Background Tasks Popover (mutually exclusive).
    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );
    expect(await screen.findByTestId("live-run-details-panel")).toBeVisible();
    expect(screen.queryByTestId("background-tasks-popover")).toBeNull();

    // Opening Background Tasks Popover closes LiveRunDetailsPanel.
    fireEvent.click(chip);
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();
    expect(screen.queryByTestId("live-run-details-panel")).toBeNull();
  });

  it("guards Escape dismissal during IME composition and swallows outside clicks", () => {
    render(
      <RoomExecutionDock
        backgroundTaskControls={{
          now,
          onOpenTask: vi.fn(),
          roomId: "room-1",
          tenantId: "tenant-1",
        }}
        backgroundTasks={tasks}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand background tasks" }),
    );
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();

    // Escape while IME is composing must NOT close the popover.
    const imeEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Escape",
    });
    act(() => {
      document.dispatchEvent(imeEscape);
    });
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();

    // Legacy keyCode 229 IME guard must also NOT close the popover.
    const legacyImeEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    Object.defineProperty(legacyImeEscape, "keyCode", { value: 229 });
    act(() => {
      document.dispatchEvent(legacyImeEscape);
    });
    expect(screen.getByTestId("background-tasks-popover")).toBeVisible();

    // Plain Escape closes the popover and prevents default.
    const plainEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    act(() => {
      document.dispatchEvent(plainEscape);
    });
    expect(plainEscape.defaultPrevented).toBe(true);
    expect(screen.queryByTestId("background-tasks-popover")).toBeNull();

    // Reopen and verify outside click swallows the follow-up click.
    fireEvent.click(
      screen.getByRole("button", { name: "Expand background tasks" }),
    );
    const under = document.createElement("button");
    const onUnder = vi.fn();
    under.addEventListener("click", onUnder);
    document.body.append(under);
    try {
      fireEvent.pointerDown(under, { button: 0, pointerId: 1 });
      fireEvent.click(under, { pointerId: 1 });
      expect(screen.queryByTestId("background-tasks-popover")).toBeNull();
      expect(onUnder).not.toHaveBeenCalled();
    } finally {
      under.remove();
    }
  });

  it("dispatches linger:open-action-center with running or needs-you tab from popover header", () => {
    const received: Array<{ tab?: string }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<{ tab?: string }>).detail);
    };
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, listener);
    try {
      const { rerender } = render(
        <RoomExecutionDock
          backgroundTaskControls={{
            now,
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={tasks}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Expand background tasks" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Open Action center" }),
      );
      expect(received).toEqual([{ tab: "running" }]);
      expect(screen.queryByTestId("background-tasks-popover")).toBeNull();

      rerender(
        <RoomExecutionDock
          backgroundTaskControls={{
            now,
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={[
            makeTask({
              status: "waiting_for_approval",
              task_id: "task-approve",
              title: "Needs sign-off",
            }),
          ]}
        />,
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "Review background tasks waiting for approval",
        }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Open Action center" }),
      );
      expect(received).toEqual([{ tab: "running" }, { tab: "needs-you" }]);
    } finally {
      window.removeEventListener(OPEN_ACTION_CENTER_EVENT, listener);
    }
  });

  it("cancels a cross-room task against its origin_room_id through TeamHub API", async () => {
    const { client, server } = createTestTeamHubRuntime();
    const cancel = vi.fn(({ params }: TestRouteRequest) => ({
      status: "canceled",
      task_id: params.taskId,
    }));
    server.on(
      "POST",
      "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
      cancel,
    );
    const crossTask = makeTask({
      origin_room_id: "room-origin",
      task_id: "task-cross-cancel",
      title: "Cross-room audit",
    });

    renderWithQuery(
      <RoomExecutionDock
        backgroundTaskControls={{
          client,
          now,
          roomId: "room-dm-codex",
          roomNamesById: { "room-origin": "Ops Room" },
          tenantId: "tenant-1",
        }}
        backgroundTasks={[crossTask]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Cancel Cross-room audit" }),
    );
    await waitFor(() =>
      expect(cancel).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { roomId: "room-origin", taskId: "task-cross-cancel" },
        }),
      ),
    );
  });

  it("refreshes relative timestamps on a 30s interval without recreating it on unrelated rerenders", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    try {
      const start = Date.parse("2026-10-28T14:31:00Z");
      vi.setSystemTime(start);
      const active: TenantRunningTask[] = [
        makeTask({
          started_at: "2026-10-28T14:30:40Z",
          task_id: "task-live",
          title: "Check release notes",
        }),
      ];
      const view = render(
        <RoomExecutionDock
          backgroundTaskControls={{
            onOpenTask: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={active}
        />,
      );
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      expect(screen.getByText(/just now/)).toBeVisible();

      view.rerender(
        <RoomExecutionDock
          backgroundTaskControls={{
            onOpenTask: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={[...active]}
        />,
      );
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(screen.getByText(/1 min/)).toBeVisible();

      view.rerender(
        <RoomExecutionDock
          backgroundTaskControls={{
            onOpenTask: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-1",
          }}
          backgroundTasks={[]}
        />,
      );
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

      view.unmount();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe("sortBackgroundTasks and runningFor", () => {
  it("pins waiting_for_approval tasks first and keeps oldest-started order within each group", () => {
    const ordered = sortBackgroundTasks([
      makeTask({
        started_at: "2026-10-28T14:10:00Z",
        status: "running",
        task_id: "run-newer",
        title: "Run newer",
      }),
      makeTask({
        started_at: "2026-10-28T14:20:00Z",
        status: "waiting_for_approval",
        task_id: "wait-newer",
        title: "Wait newer",
      }),
      makeTask({
        started_at: "2026-10-28T14:01:00Z",
        status: "running",
        task_id: "run-older",
        title: "Run older",
      }),
      makeTask({
        started_at: "2026-10-28T14:05:00Z",
        status: "waiting_for_approval",
        task_id: "wait-older",
        title: "Wait older",
      }),
    ]);

    expect(ordered.map((task) => task.task_id)).toEqual([
      "wait-older",
      "wait-newer",
      "run-older",
      "run-newer",
    ]);
  });

  it("uses the coarsest unit that fits", () => {
    expect(runningFor("2026-10-28T14:30:30Z", now, translate)).toBe("just now");
    expect(runningFor("2026-10-28T12:00:00Z", now, translate)).toBe("2 h");
    expect(runningFor("2026-10-25T14:31:00Z", now, translate)).toBe("3 d");
  });
});
