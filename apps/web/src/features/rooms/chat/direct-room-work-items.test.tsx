import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";

import { DirectRoomWorkItemsPanel } from "./direct-room-work-items-panel";
import { workItemStatusBadgeClassName } from "./direct-room-work-item-inspector";
import { createRoomProjection } from "./room-projection";
import {
  createTestStorage,
  createTestTeamHubRuntime,
  renderRoomChat,
  testQueryClient,
} from "./room-chat.fixtures";
import {
  isRoomWorkItemActive,
  isRoomWorkItemExecuting,
  isRoomWorkItemRecentlyFinished,
  partitionDirectRoomWorkItems,
  roomWorkItemsQueryKey,
  roomWorkItemStatusKind,
} from "./use-room-work-items";

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> & { id: string; title: string },
): TeamHubWorkItem {
  const updatedAt = overrides.updated_at ?? "2026-12-05T03:55:00Z";
  return {
    assigned_externally: true,
    assignees: [
      {
        actor: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent",
          tenant_id: "tenant-northstar",
        },
        assigned_at: updatedAt,
        assigned_by: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: "tenant-northstar",
        },
      },
    ],
    created_at: "2026-12-05T03:45:00Z",
    created_by: {
      display_name: "Another Me",
      id: "actor-another-me",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    description: "Verify release checks and publish report.",
    explicit_access_grants: [],
    kind: "task",
    number: 42,
    origin_room_id: "room-all",
    origin_room_name: "Release War Room",
    priority: "high",
    referenced_actors: [],
    state: "in_progress",
    task_execution: {
      control_revision: 1,
      control_settled_revision: 1,
      desired_control: "run",
      execution_revision: 2,
      execution_updated_at: updatedAt,
      generation: 1,
      pending_control: false,
      status: "running",
    },
    tenant_id: "tenant-northstar",
    updated_at: updatedAt,
    updated_by: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    version: 2,
    ...overrides,
  };
}

describe("Direct Room assigned background Work Items", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
    defineGlobalProperty(window, "sessionStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("partitions and classifies active, waiting, and recently completed items", () => {
    const running = makeWorkItem({ id: "wi-run", title: "Run tests" });
    const waitingApproval = makeWorkItem({
      id: "wi-wait",
      state: "waiting",
      task_execution: {
        ...running.task_execution!,
        status: "waiting_for_approval",
      },
      title: "Await deploy approval",
    });
    const completed = makeWorkItem({
      id: "wi-done",
      resolution: "completed",
      state: "resolved",
      task_execution: { ...running.task_execution!, status: "idle" },
      title: "Audit dependencies",
    });
    const openIssue = makeWorkItem({
      assigned_externally: false,
      id: "wi-open",
      kind: "issue",
      state: "open",
      task_execution: undefined,
      title: "Investigate flaky test",
    });

    expect(isRoomWorkItemExecuting(running)).toBe(true);
    expect(isRoomWorkItemExecuting(waitingApproval)).toBe(true);
    expect(isRoomWorkItemActive(completed)).toBe(false);
    expect(isRoomWorkItemRecentlyFinished(completed)).toBe(true);
    expect(roomWorkItemStatusKind(running)).toBe("running");
    expect(roomWorkItemStatusKind(waitingApproval)).toBe(
      "waiting_for_approval",
    );
    expect(roomWorkItemStatusKind(completed)).toBe("completed");
    expect(roomWorkItemStatusKind(openIssue)).toBe("open");

    const partitioned = partitionDirectRoomWorkItems([
      running,
      waitingApproval,
      completed,
      openIssue,
    ]);
    expect(partitioned.active.map((item) => item.id)).toEqual([
      "wi-run",
      "wi-wait",
    ]);
    expect(partitioned.recentlyCompleted.map((item) => item.id)).toEqual([
      "wi-done",
    ]);
    expect(partitioned.other.map((item) => item.id)).toEqual(["wi-open"]);
  });

  it("renders the top live task bar in a Direct Room with messages and opens task inspection on click", async () => {
    const fixture = createTestTeamHubRuntime();
    const runningTask = makeWorkItem({
      id: "workitem-live-1",
      origin_room_id: "room-all",
      origin_room_name: "Release War Room",
      title: "Ship release candidate checks",
    });
    const secondTask = makeWorkItem({
      id: "workitem-live-2",
      origin_room_id: "room-dm-another-me",
      origin_room_name: "Another Me",
      state: "waiting",
      task_execution: {
        ...runningTask.task_execution!,
        status: "waiting_for_approval",
      },
      title: "Verify production migration",
    });

    fixture.server
      .on("GET", "/v0/rooms/{roomId}/work-items", ({ params }) => ({
        items:
          params.roomId === "room-dm-codex" ? [runningTask, secondTask] : [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}", () => runningTask)
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: runningTask.updated_at,
        generation: 1,
        run_spec: {
          attempt_policy: {
            max_attempts: 1,
            timeout_seconds: 600,
          },
          result_agent_actor_id: "actor-codex",
          schema_version: 1,
        },
        status: "running",
        task_id: runningTask.id,
      }))
      .on("GET", "/v0/tasks/{taskId}/conversation", () => ({
        cards: [],
        inputs: [
          {
            author: runningTask.created_by,
            body: "Run the release checklist and verify all gates.",
            created_at: runningTask.created_at,
            id: "input-1",
            source: "message",
          },
        ],
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
      }));

    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    const bar = await screen.findByTestId("direct-room-active-work-items-bar");
    expect(bar).toHaveTextContent("2 active background tasks");
    expect(bar).toHaveTextContent("Ship release candidate checks");
    expect(bar).toHaveTextContent("From Release War Room");
    expect(bar).toHaveTextContent("Running");

    // Expanding reveals the second active task.
    fireEvent.click(screen.getByRole("button", { name: "Show all (2)" }));
    expect(bar).toHaveTextContent("Verify production migration");
    expect(bar).toHaveTextContent("From Another Me");
    expect(bar).toHaveTextContent("Waiting for approval");

    // Clicking an active managed task opens the lazy-loaded TaskConversationDialog.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Inspect Ship release candidate checks",
      }),
    );
    expect(
      await screen.findByText(
        "Run the release checklist and verify all gates.",
        undefined,
        { timeout: 10_000 },
      ),
    ).toBeVisible();
  }, 15_000);

  it("replaces an empty Direct Room timeline with active and recently completed assigned tasks", async () => {
    const fixture = createTestTeamHubRuntime();
    const activeTask = makeWorkItem({
      id: "workitem-empty-active",
      origin_room_name: "Release War Room",
      title: "Benchmark latency regressions",
    });
    const completedTask = makeWorkItem({
      id: "workitem-empty-done",
      origin_room_name: "Another Me",
      resolution: "completed",
      state: "resolved",
      task_execution: {
        ...activeTask.task_execution!,
        status: "idle",
      },
      title: "Generate changelog summary",
    });

    fixture.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
        snapshot_room_seq: 1,
      }))
      .on("GET", "/v0/rooms/{roomId}/work-items", ({ params }) => ({
        items:
          params.roomId === "room-dm-codex" ? [activeTask, completedTask] : [],
        page: { has_more: false },
      }));

    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    const emptyPanel = await screen.findByTestId(
      "direct-room-work-items-empty-state",
    );
    expect(emptyPanel).toHaveTextContent(
      "Codex is working on background tasks",
    );
    expect(emptyPanel).toHaveTextContent("Benchmark latency regressions");
    expect(emptyPanel).toHaveTextContent("From Release War Room");
    expect(emptyPanel).toHaveTextContent("Generate changelog summary");
    expect(emptyPanel).toHaveTextContent("From Another Me");
    expect(emptyPanel).toHaveTextContent("Recently completed");
    expect(
      screen.queryByTestId("direct-room-active-work-items-bar"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Start the conversation"),
    ).not.toBeInTheDocument();
  });

  it("preserves the default empty chat state when a Direct Room has no messages and no assigned tasks", async () => {
    const fixture = createTestTeamHubRuntime();
    fixture.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
        snapshot_room_seq: 1,
      }))
      .on("GET", "/v0/rooms/{roomId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }));

    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    expect(await screen.findByText("Start the conversation")).toBeVisible();
    expect(
      screen.queryByTestId("direct-room-work-items-empty-state"),
    ).not.toBeInTheDocument();
  });

  it("displays externally assigned tasks with origin room and badge in the sidebar panel and opens detail drawer for issues", async () => {
    const fixture = createTestTeamHubRuntime();
    const externalIssue = makeWorkItem({
      assigned_externally: true,
      id: "workitem-issue-1",
      kind: "issue",
      origin_room_id: "room-all",
      origin_room_name: "Architecture Review",
      state: "in_progress",
      task_execution: undefined,
      title: "Investigate WebSocket reconnect jitter",
    });

    fixture.server
      .on("GET", "/v0/rooms/{roomId}/work-items", () => ({
        items: [externalIssue],
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}", () => externalIssue)
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = testQueryClient();
    const router = createMemoryRouter(
      [
        {
          element: (
            <DirectRoomWorkItemsPanel
              currentActorId="actor-jenny"
              roomId="room-dm-codex"
              tenantId="tenant-northstar"
            />
          ),
          path: "/",
        },
      ],
      { initialEntries: ["/"] },
    );

    render(
      <TeamHubRuntimeProvider runtime={fixture}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    const panel = await screen.findByTestId("direct-room-work-items-panel");
    await waitFor(() =>
      expect(panel).toHaveTextContent("Investigate WebSocket reconnect jitter"),
    );
    expect(panel).toHaveTextContent("From Architecture Review");
    expect(panel).toHaveTextContent("Delegated");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Inspect Investigate WebSocket reconnect jitter",
      }),
    );
    expect(
      await screen.findByRole(
        "complementary",
        {
          name: "Work Item details",
        },
        { timeout: 10_000 },
      ),
    ).toBeVisible();
  });

  it("refreshes the Room Work Items query when a work_item.changed Room Event arrives", async () => {
    const queryClient = testQueryClient();
    const key = roomWorkItemsQueryKey("tenant-northstar", "room-dm-codex");
    queryClient.setQueryData(key, { items: [], page: { has_more: false } });

    const projection = createRoomProjection({
      initialRoomSeq: 1,
      queryClient,
      roomId: "room-dm-codex",
      tenantId: "tenant-northstar",
    });

    await projection.applyEvent({
      actor: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      event_id: "event-wi-2",
      event_type: "work_item.changed",
      occurred_at: "2026-12-05T04:00:00Z",
      payload: {
        kind: "work_item.changed",
        version: 2,
        work_item_id: "workitem-live-1",
      },
      room_id: "room-dm-codex",
      room_seq: 2,
      tenant_id: "tenant-northstar",
    });

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("classifies stopped, failed, and legacy idle managed tasks as recently completed and paginates them", async () => {
    const staleCanceled = makeWorkItem({
      id: "wi-stale-canceled",
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: "2026-12-05T03:55:00Z",
        generation: 1,
        pending_control: false,
        status: "canceled",
      },
      title: "Stopped specialist job",
    });
    const staleFailed = makeWorkItem({
      id: "wi-stale-failed",
      state: "in_progress",
      task_execution: {
        ...staleCanceled.task_execution!,
        status: "failed",
      },
      title: "Failed specialist job",
    });
    const quotaWaiting = makeWorkItem({
      id: "wi-quota-wait",
      state: "waiting",
      task_execution: {
        ...staleCanceled.task_execution!,
        status: "idle",
      },
      title: "Quota waiting job",
    });

    expect(isRoomWorkItemActive(staleCanceled)).toBe(false);
    expect(isRoomWorkItemActive(staleFailed)).toBe(false);
    expect(isRoomWorkItemActive(quotaWaiting)).toBe(true);

    const completedBatch = Array.from({ length: 7 }, (_, index) =>
      makeWorkItem({
        id: `wi-recent-${index + 1}`,
        resolution: "completed",
        state: "resolved",
        task_execution: {
          ...staleCanceled.task_execution!,
          status: "idle",
        },
        title: `Completed specialist task ${index + 1}`,
      }),
    );

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/work-items", () => ({
      items: completedBatch,
      page: { has_more: false },
    }));

    const router = createMemoryRouter(
      [
        {
          element: (
            <DirectRoomWorkItemsPanel
              roomId="room-dm-codex"
              tenantId="tenant-northstar"
            />
          ),
          path: "/",
        },
      ],
      { initialEntries: ["/"] },
    );

    render(
      <QueryClientProvider client={testQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Completed specialist task 1"),
    ).toBeVisible();
    expect(
      screen.queryByText("Completed specialist task 6"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show more (2)" }));
    expect(
      await screen.findByText("Completed specialist task 7"),
    ).toBeVisible();
  });

  it("uses Town semantic status tokens instead of OS-bound Tailwind dark: classes on Direct Room badges", () => {
    for (const status of [
      "running",
      "waiting_for_approval",
      "in_progress",
      "waiting",
      "completed",
      "failed",
      "canceled",
      "open",
    ] as const) {
      expect(workItemStatusBadgeClassName(status)).not.toContain("dark:");
    }
    expect(workItemStatusBadgeClassName("completed")).toContain(
      "--app-status-success-text",
    );
    expect(workItemStatusBadgeClassName("waiting_for_approval")).toContain(
      "--app-status-warning-text",
    );
  });
});
