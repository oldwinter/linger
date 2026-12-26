import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { TenantRunningTask } from "../use-room-activity";
import { buildAnotherMeTreeModel } from "../side-chat/another-me-channels-lingerx/another-me-tree-model";
import {
  buildLiveCenterModel,
  DEFAULT_LIVE_CENTER_FILTER,
} from "./live-center-model";
import { LiveCenterPanel } from "./live-center-panel";
import {
  buildLiveCenterUnreadsModel,
  clearRetainedReadNotification,
  selectUnreadNotificationItem,
} from "./live-center-unreads";

const TENANT_ID = "tenant-unreads";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  const updatedAt = overrides.updated_at ?? "2026-12-26T09:00:00Z";
  return {
    created_at: "2026-12-26T08:00:00Z",
    created_by: {
      display_name: "Alex",
      id: "actor_owner",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    id,
    kind: "room",
    latest_message: {
      author: {
        display_name: "Helper",
        id: "actor_agent",
        kind: "agent",
        tenant_id: TENANT_ID,
      },
      created_at: updatedAt,
      id: `msg_${id}`,
      raw_message: `Update in ${id}`,
      room_seq: 5,
    },
    latest_room_seq: 5,
    name: `Room ${id}`,
    read_through_room_seq: 3,
    tenant_id: TENANT_ID,
    unread_mention_count: 0,
    unread_message_count: 2,
    updated_at: updatedAt,
    ...overrides,
  };
}

function makeDecision(
  id: string,
  createdAt: string,
  kind: "connector_write" | "question" = "connector_write",
): TeamHubNeedsYouDecisionItem {
  return {
    card: {
      card_type: "personal_notice",
      decision_id: id,
      decision_owner: {
        display_name: "Alex",
        id: "actor_owner",
        kind: "human",
      },
      intent: "decision_requested",
      kind,
      requester: {
        display_name: "Research Helper",
        id: "actor_agent",
        kind: "agent",
      },
      status: "pending",
      title:
        kind === "question"
          ? "Which option should I pick?"
          : "Approve calendar invite",
      version: 1,
    },
    created_at: createdAt,
    decision_id: id,
    message_id: `msg_${id}`,
    room_id: `room_${id}`,
    room_kind: "direct",
    room_member_decision_allowed: false,
    room_name: kind === "question" ? "Planning Chat" : "Calendar Helper",
    snoozed: false,
  };
}

function makeInbox(
  decisions: TeamHubNeedsYouDecisionItem[] = [],
): TeamHubNeedsYouInbox {
  return {
    counts: {
      needs_you: decisions.filter((d) => !d.snoozed).length,
      snoozed: decisions.filter((d) => d.snoozed).length,
      waiting: 0,
    },
    decisions,
    due_tracking_items: [],
    generated_at: "2026-12-26T09:30:00Z",
    herdr_terminals: [],
    waiting_work_items: [],
  };
}

describe("live center unreads model state machine", () => {
  it("orders notifications strictly newest-first, retains clicked FYI read item without jumping, and locks actionable badges", () => {
    const fyiNewest = makeRoom("room_fyi_new", {
      name: "Weekly Digest",
      updated_at: "2026-12-26T09:20:00Z",
    });
    const decisionMiddle = makeDecision(
      "dec_approval",
      "2026-12-26T09:15:00Z",
      "connector_write",
    );
    const fyiOlder = makeRoom("room_fyi_old", {
      name: "Design Notes",
      updated_at: "2026-12-26T09:10:00Z",
    });
    const questionOldest = makeDecision(
      "dec_question",
      "2026-12-26T09:05:00Z",
      "question",
    );

    const rooms = [fyiOlder, fyiNewest];
    const inbox = makeInbox([questionOldest, decisionMiddle]);
    const liveModel = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox,
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });

    // 1. Strict newest-first order and initial badge count = 4 (2 actionable + 2 FYI).
    const initial = buildLiveCenterUnreadsModel({
      model: liveModel,
      retainedRead: null,
      rooms,
    });
    expect(initial.items.map((item) => item.id)).toEqual([
      "fyi_room:room_fyi_new",
      "decision:dec_approval",
      "fyi_room:room_fyi_old",
      "decision:dec_question",
    ]);
    expect(initial.badgeCount).toBe(4);
    expect(initial.actionableCount).toBe(2);
    expect(initial.fyiUnreadCount).toBe(2);

    // 2. Click FYI newest item: badge immediately drops 4 -> 3 while item stays anchored at index 0.
    const fyiTransition = selectUnreadNotificationItem(null, initial.items[0]!);
    expect(fyiTransition.shouldMarkRead).toBe(true);
    expect(fyiTransition.nextRetained?.id).toBe("fyi_room:room_fyi_new");

    const roomsAfterRead = rooms.map((room) =>
      room.id === "room_fyi_new"
        ? { ...room, unread_mention_count: 0, unread_message_count: 0 }
        : room,
    );
    const afterFyiClick = buildLiveCenterUnreadsModel({
      model: liveModel,
      retainedRead: fyiTransition.nextRetained,
      rooms: roomsAfterRead,
    });
    expect(afterFyiClick.items.map((item) => item.id)).toEqual([
      "fyi_room:room_fyi_new",
      "decision:dec_approval",
      "fyi_room:room_fyi_old",
      "decision:dec_question",
    ]);
    expect(afterFyiClick.items[0]?.retainedRead).toBe(true);
    expect(afterFyiClick.badgeCount).toBe(3);

    // 3. Click actionable approval item: previously retained FYI item naturally leaves,
    //    AND clicking the approval NEVER decrements the badge (stays 3).
    const approvalItem = afterFyiClick.items[1]!;
    const approvalTransition = selectUnreadNotificationItem(
      fyiTransition.nextRetained,
      approvalItem,
    );
    expect(approvalTransition.shouldMarkRead).toBe(false);
    expect(approvalTransition.nextRetained).toBeNull();

    const afterApprovalClick = buildLiveCenterUnreadsModel({
      model: liveModel,
      retainedRead: approvalTransition.nextRetained,
      rooms: roomsAfterRead,
    });
    expect(afterApprovalClick.items.map((item) => item.id)).toEqual([
      "decision:dec_approval",
      "fyi_room:room_fyi_old",
      "decision:dec_question",
    ]);
    expect(afterApprovalClick.badgeCount).toBe(3);
    expect(afterApprovalClick.actionableCount).toBe(2);

    // 4. Only resolving/snoozing the approval decrements the badge 3 -> 2 and removes it.
    const inboxAfterSnooze = makeInbox([
      questionOldest,
      { ...decisionMiddle, snoozed: true },
    ]);
    const modelAfterSnooze = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: inboxAfterSnooze,
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: roomsAfterRead,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const afterApprovalSnoozed = buildLiveCenterUnreadsModel({
      model: modelAfterSnooze,
      retainedRead: clearRetainedReadNotification(),
      rooms: roomsAfterRead,
    });
    expect(afterApprovalSnoozed.items.map((item) => item.id)).toEqual([
      "fyi_room:room_fyi_old",
      "decision:dec_question",
    ]);
    expect(afterApprovalSnoozed.badgeCount).toBe(2);
    expect(afterApprovalSnoozed.actionableCount).toBe(1);
  });

  it("pins waiting_for_approval sub-tasks above ordinary running tasks in Live Center", () => {
    const tasks: TenantRunningTask[] = [
      {
        assignee_agent_id: "agent_1",
        assignee_name: "Scout",
        origin_room_id: "room_a",
        started_at: "2026-12-26T09:00:00Z",
        status: "running",
        task_id: "task_bg_run",
        title: "Gather references",
        work_item_id: "wi_bg_run",
      },
      {
        assignee_agent_id: "agent_2",
        assignee_name: "Planner",
        origin_room_id: "room_a",
        started_at: "2026-12-26T09:05:00Z",
        status: "waiting_for_approval",
        task_id: "task_wait_approval",
        title: "Approve external post",
        work_item_id: "wi_wait_approval",
      },
    ];
    const model = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox(),
      nowMs: Date.parse("2026-12-26T09:10:00Z"),
      rooms: [makeRoom("room_a", { unread_message_count: 0 })],
      runningRoomIds: [],
      runningTasks: tasks,
      workItems: [],
    });
    expect(model.runningTasks.map((task) => task.task_id)).toEqual([
      "task_wait_approval",
      "task_bg_run",
    ]);

    const tree = buildAnotherMeTreeModel({
      channelRooms: [],
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: tasks,
      sideChats: [],
      threads: [],
    });
    expect(tree.visibleRunningTasks.map((task) => task.task_id)).toEqual([
      "task_wait_approval",
      "task_bg_run",
    ]);
  });
});

describe("LiveCenterPanel Unreads tab UI integration", () => {
  it("decrements badge immediately while retaining clicked FYI unread in place, evicts on tab switch/refresh, and locks actionable badge on click", async () => {
    const runtime = createTestTeamHubRuntime();
    const markReadCalls: Array<{ roomId: string; throughRoomSeq: number }> = [];
    const approvalDecision = makeDecision(
      "dec_ui_1",
      "2026-12-26T09:15:00Z",
      "connector_write",
    );
    const fyiRoomA = makeRoom("room_fyi_a", {
      name: "Morning Briefing",
      updated_at: "2026-12-26T09:20:00Z",
    });
    const fyiRoomB = makeRoom("room_fyi_b", {
      name: "Team Updates",
      updated_at: "2026-12-26T09:10:00Z",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () =>
        makeInbox([approvalDecision]),
      )
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("PUT", "/v0/rooms/{roomId}/read-state", ({ body, params }) => {
        const payload = (body ?? {}) as { through_room_seq?: number };
        const roomId = params.roomId ?? "";
        markReadCalls.push({
          roomId,
          throughRoomSeq: payload.through_room_seq ?? 0,
        });
        return {
          read_through_room_seq: payload.through_room_seq ?? 5,
          room_id: roomId,
        };
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterPanel
              failedRoomIds={[]}
              rooms={[fyiRoomB, fyiRoomA]}
              runningRoomIds={[]}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const unreadsTab = await screen.findByTestId("live-center-tab-unreads");
    await waitFor(() => expect(unreadsTab).toHaveTextContent("Unreads3"));

    fireEvent.click(unreadsTab);

    const list = await screen.findByTestId("live-center-unreads-list");
    const rowsBefore = within(list).getAllByRole("listitem");
    expect(rowsBefore.map((el) => el.getAttribute("data-testid"))).toEqual([
      "live-center-unread-item-fyi_room:room_fyi_a",
      "live-center-unread-item-decision:dec_ui_1",
      "live-center-unread-item-fyi_room:room_fyi_b",
    ]);

    // Click FYI item A: badge drops 3 -> 2 immediately, mark-read persists, item stays in place!
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );

    await waitFor(() => expect(unreadsTab).toHaveTextContent("Unreads2"));
    await waitFor(() =>
      expect(markReadCalls).toEqual([
        { roomId: "room_fyi_a", throughRoomSeq: 5 },
      ]),
    );
    const retainedRow = screen.getByTestId(
      "live-center-unread-item-fyi_room:room_fyi_a",
    );
    expect(retainedRow).toHaveAttribute("data-retained-read", "true");
    expect(retainedRow).toHaveAttribute("data-selected", "true");
    expect(
      within(screen.getByTestId("live-center-unreads-list"))
        .getAllByRole("listitem")
        .map((el) => el.getAttribute("data-testid")),
    ).toEqual([
      "live-center-unread-item-fyi_room:room_fyi_a",
      "live-center-unread-item-decision:dec_ui_1",
      "live-center-unread-item-fyi_room:room_fyi_b",
    ]);

    // Click actionable approval item: previously retained FYI item leaves,
    // AND approval badge stays locked at 2!
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-decision:dec_ui_1"),
    );

    expect(unreadsTab).toHaveTextContent("Unreads2");
    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_fyi_a"),
    ).toBeNull();
    expect(
      screen.getByTestId("live-center-unread-item-decision:dec_ui_1"),
    ).toHaveAttribute("data-actionable", "true");

    // Click FYI item B, then switch away from Unreads and come back: retained item B leaves cleanly.
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_b"),
    );
    await waitFor(() => expect(unreadsTab).toHaveTextContent("Unreads1"));
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toHaveAttribute("data-retained-read", "true");

    fireEvent.click(screen.getByTestId("live-center-tab-needs-you"));
    fireEvent.click(unreadsTab);
    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toBeNull();
    expect(unreadsTab).toHaveTextContent("Unreads1");
  });
});
