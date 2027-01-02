import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { tenantRoomsQueryKey } from "../room-queries";
import type { TenantRunningTask } from "../use-room-activity";
import { buildAnotherMeTreeModel } from "../side-chat/another-me-channels-lingerx/another-me-tree-model";
import {
  buildLiveCenterModel,
  DEFAULT_LIVE_CENTER_FILTER,
} from "./live-center-model";
import { LiveCenterPanel } from "./live-center-panel";
import {
  buildLiveCenterUnreadsModel,
  captureOptimisticRoomReadWatermark,
  clearRetainedReadNotification,
  clearRetainedReadNotificationForRoom,
  reconcileOptimisticRoomReads,
  selectUnreadNotificationItem,
} from "./live-center-unreads";
import { useLiveCenterActions } from "./use-live-center-actions";
import type { NeedsYouInboxController } from "./use-needs-you-inbox";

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
  roomId = `room_${id}`,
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
    room_id: roomId,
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
  it("pins actionable approvals above FYI items, sorts newest-first within each tier, retains clicked FYI read item without jumping, and locks actionable badges", () => {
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

    // 1. Actionable approvals/questions pin above ordinary FYI items (even when
    //    FYI is newer), with strict newest-first order within each tier.
    const initial = buildLiveCenterUnreadsModel({
      model: liveModel,
      retainedRead: null,
      rooms,
    });
    expect(initial.items.map((item) => item.id)).toEqual([
      "decision:dec_approval",
      "decision:dec_question",
      "fyi_room:room_fyi_new",
      "fyi_room:room_fyi_old",
    ]);
    expect(initial.badgeCount).toBe(4);
    expect(initial.actionableCount).toBe(2);
    expect(initial.fyiUnreadCount).toBe(2);

    // 2. Click FYI newest item: badge immediately drops 4 -> 3 while item stays anchored at index 2.
    const fyiTransition = selectUnreadNotificationItem(null, initial.items[2]!);
    expect(fyiTransition.shouldMarkRead).toBe(true);
    expect(fyiTransition.nextRetained?.id).toBe("fyi_room:room_fyi_new");

    const roomsAfterRead = rooms.map((room) =>
      room.id === "room_fyi_new"
        ? {
            ...room,
            read_through_room_seq: 5,
            unread_mention_count: 0,
            unread_message_count: 0,
          }
        : room,
    );
    const afterFyiClick = buildLiveCenterUnreadsModel({
      model: liveModel,
      retainedRead: fyiTransition.nextRetained,
      rooms: roomsAfterRead,
    });
    expect(afterFyiClick.items.map((item) => item.id)).toEqual([
      "decision:dec_approval",
      "decision:dec_question",
      "fyi_room:room_fyi_new",
      "fyi_room:room_fyi_old",
    ]);
    expect(afterFyiClick.items[2]?.retainedRead).toBe(true);
    expect(afterFyiClick.badgeCount).toBe(3);

    // 3. Click actionable approval item: previously retained FYI item naturally leaves,
    //    AND clicking the approval NEVER decrements the badge (stays 3).
    const approvalItem = afterFyiClick.items[0]!;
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
      "decision:dec_question",
      "fyi_room:room_fyi_old",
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
      "decision:dec_question",
      "fyi_room:room_fyi_old",
    ]);
    expect(afterApprovalSnoozed.badgeCount).toBe(2);
    expect(afterApprovalSnoozed.actionableCount).toBe(1);
  });

  it("lets a live new FYI unread or approval supersede a retained read snapshot on the same room", () => {
    const roomA = makeRoom("room_a", {
      name: "Release Room",
      updated_at: "2026-12-26T09:10:00Z",
    });
    const baseModel = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox(),
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: [roomA],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const initial = buildLiveCenterUnreadsModel({
      model: baseModel,
      retainedRead: null,
      rooms: [roomA],
    });
    const clickFyi = selectUnreadNotificationItem(null, initial.items[0]!);
    const watermarks = new Map([
      [roomA.id, captureOptimisticRoomReadWatermark(roomA)],
    ]);

    // While staying on the retained FYI row, a newer FYI message arrives in room_a.
    const roomANewMessage = makeRoom("room_a", {
      latest_message: {
        author: {
          display_name: "Helper",
          id: "actor_agent",
          kind: "agent",
          tenant_id: TENANT_ID,
        },
        created_at: "2026-12-26T09:15:00Z",
        id: "msg_room_a_v2",
        raw_message: "Brand new urgent update",
        room_seq: 6,
      },
      latest_room_seq: 6,
      name: "Release Room",
      read_through_room_seq: 5,
      unread_message_count: 1,
      updated_at: "2026-12-26T09:15:00Z",
    });
    const prunedWatermarks = reconcileOptimisticRoomReads(watermarks, [
      roomANewMessage,
    ]);
    expect(prunedWatermarks.size).toBe(0);

    const afterNewFyi = buildLiveCenterUnreadsModel({
      model: baseModel,
      optimisticReadWatermarks: prunedWatermarks,
      retainedRead: clickFyi.nextRetained,
      rooms: [roomANewMessage],
    });
    expect(afterNewFyi.retainedReadSuperseded).toBe(true);
    expect(afterNewFyi.badgeCount).toBe(1);
    expect(afterNewFyi.fyiUnreadCount).toBe(1);
    expect(afterNewFyi.items).toHaveLength(1);
    expect(afterNewFyi.items[0]?.retainedRead).toBe(false);
    expect(afterNewFyi.items[0]?.preview).toBe("Brand new urgent update");
    expect(afterNewFyi.items[0]?.unreadCount).toBe(1);

    // Clicking the newly arrived live unread in the same room marks IT read even
    // if currentRetained still pointed to the older snapshot ID.
    const clickNewFyi = selectUnreadNotificationItem(
      clickFyi.nextRetained,
      afterNewFyi.items[0]!,
    );
    expect(clickNewFyi.shouldMarkRead).toBe(true);

    // While staying on the retained FYI row, an approval arrives in the SAME room_a.
    const roomAApproval = makeDecision(
      "dec_room_a",
      "2026-12-26T09:16:00Z",
      "connector_write",
      "room_a",
    );
    const modelWithApproval = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox([roomAApproval]),
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: [
        {
          ...roomA,
          read_through_room_seq: 5,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
      ],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const afterSameRoomApproval = buildLiveCenterUnreadsModel({
      model: modelWithApproval,
      retainedRead: clickFyi.nextRetained,
      rooms: [
        {
          ...roomA,
          read_through_room_seq: 5,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
      ],
    });
    expect(afterSameRoomApproval.retainedReadSuperseded).toBe(true);
    expect(afterSameRoomApproval.items.map((item) => item.id)).toEqual([
      "decision:dec_room_a",
    ]);
    expect(afterSameRoomApproval.items[0]?.actionable).toBe(true);
    expect(afterSameRoomApproval.badgeCount).toBe(1);
  });

  it("does not let a stale retained snapshot mask a rolled-back live unread and clears only matching room watermarks", () => {
    const roomA = makeRoom("room_a", {
      name: "Release Room",
      unread_message_count: 2,
      updated_at: "2026-12-26T09:10:00Z",
    });
    const roomB = makeRoom("room_b", {
      name: "Design Notes",
      unread_message_count: 1,
      updated_at: "2026-12-26T09:05:00Z",
    });
    const baseModel = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox(),
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: [roomA, roomB],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const initial = buildLiveCenterUnreadsModel({
      model: baseModel,
      retainedRead: null,
      rooms: [roomA, roomB],
    });
    expect(initial.badgeCount).toBe(2);

    const clickA = selectUnreadNotificationItem(null, initial.items[0]!);
    expect(clickA.shouldMarkRead).toBe(true);
    expect(clickA.nextRetained?.roomId).toBe("room_a");

    // Helper clears matching room + watermark, but preserves another room or newer watermark.
    expect(
      clearRetainedReadNotificationForRoom(
        clickA.nextRetained,
        "room_b",
        clickA.nextRetained?.watermark,
      ),
    ).toBe(clickA.nextRetained);
    const otherWatermark = captureOptimisticRoomReadWatermark({
      ...roomA,
      latest_room_seq: 6,
    });
    expect(
      clearRetainedReadNotificationForRoom(
        clickA.nextRetained,
        "room_a",
        otherWatermark,
      ),
    ).toBe(clickA.nextRetained);
    expect(
      clearRetainedReadNotificationForRoom(
        clickA.nextRetained,
        "room_a",
        clickA.nextRetained?.watermark,
      ),
    ).toBeNull();

    // Even if a caller still holds the stale retained snapshot after rolling back
    // optimisticReadWatermarks, the unacknowledged live unread MUST win (never masked).
    const afterRollback = buildLiveCenterUnreadsModel({
      model: baseModel,
      optimisticReadWatermarks: new Map(),
      retainedRead: clickA.nextRetained,
      rooms: [roomA, roomB],
    });
    expect(afterRollback.retainedReadSuperseded).toBe(true);
    expect(afterRollback.badgeCount).toBe(2);
    expect(afterRollback.fyiUnreadCount).toBe(2);
    expect(afterRollback.items[0]?.id).toBe("fyi_room:room_a");
    expect(afterRollback.items[0]?.retainedRead).toBe(false);
    expect(afterRollback.items[0]?.unreadCount).toBe(2);

    // Clicking the restored unread row triggers a fresh mark-read retry.
    const retry = selectUnreadNotificationItem(null, afterRollback.items[0]!);
    expect(retry.shouldMarkRead).toBe(true);
  });

  it("ignores a retained read snapshot from another tenant as defense in depth", () => {
    const roomTenantA = makeRoom("room_tenant_a", {
      name: "Workspace A Secret Room",
      tenant_id: "tenant-a",
      unread_message_count: 1,
    });
    const roomTenantB = makeRoom("room_tenant_b", {
      name: "Workspace B Public Room",
      tenant_id: "tenant-b",
      unread_message_count: 1,
    });
    const modelA = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox(),
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: [roomTenantA],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const initialA = buildLiveCenterUnreadsModel({
      model: modelA,
      retainedRead: null,
      rooms: [roomTenantA],
      tenantId: "tenant-a",
    });
    const clickA = selectUnreadNotificationItem(null, initialA.items[0]!);
    expect(clickA.nextRetained?.snapshot.room?.tenant_id).toBe("tenant-a");

    const modelB = buildLiveCenterModel({
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: makeInbox(),
      nowMs: Date.parse("2026-12-26T09:30:00Z"),
      rooms: [roomTenantB],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });
    const unreadsB = buildLiveCenterUnreadsModel({
      model: modelB,
      retainedRead: clickA.nextRetained,
      rooms: [roomTenantB],
      tenantId: "tenant-b",
    });
    expect(unreadsB.retainedReadSuperseded).toBe(true);
    expect(unreadsB.items.map((item) => item.id)).toEqual([
      "fyi_room:room_tenant_b",
    ]);
    expect(unreadsB.badgeCount).toBe(1);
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
  async function openUnreadsViewAndExpectBadge(expected: string | RegExp) {
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const option = await screen.findByTestId("live-center-filter-view-unreads");
    await waitFor(() => expect(option).toHaveTextContent(expected));
    fireEvent.click(option);
  }

  async function expectUnreadsFilterBadge(expected: string | RegExp) {
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const option = await screen.findByTestId("live-center-filter-view-unreads");
    try {
      await waitFor(() => expect(option).toHaveTextContent(expected));
    } finally {
      fireEvent.click(screen.getByTestId("live-center-filter-button"));
    }
  }

  it("pins approvals above FYI, retains clicked FYI read item in place, clears optimistic watermark so future unreads reappear, and lets same-room live unreads beat retention", async () => {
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

    const renderPanel = (roomsProp: TeamHubRoomListItem[]) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterPanel
              failedRoomIds={[]}
              rooms={roomsProp}
              runningRoomIds={[]}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );

    const { rerender } = render(renderPanel([fyiRoomB, fyiRoomA]));

    await openUnreadsViewAndExpectBadge("Unreads3");

    const list = await screen.findByTestId("live-center-unreads-list");
    const rowsBefore = within(list).getAllByRole("listitem");
    expect(rowsBefore.map((el) => el.getAttribute("data-testid"))).toEqual([
      "live-center-unread-item-decision:dec_ui_1",
      "live-center-unread-item-fyi_room:room_fyi_a",
      "live-center-unread-item-fyi_room:room_fyi_b",
    ]);

    // Click FYI item A: badge drops 3 -> 2 immediately, mark-read persists, item stays in place!
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );

    await expectUnreadsFilterBadge("Unreads2");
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
      "live-center-unread-item-decision:dec_ui_1",
      "live-center-unread-item-fyi_room:room_fyi_a",
      "live-center-unread-item-fyi_room:room_fyi_b",
    ]);

    // Server confirms room_fyi_a is read (unread_message_count: 0, read_through_room_seq: 5).
    const fyiRoomAConfirmedRead: TeamHubRoomListItem = {
      ...fyiRoomA,
      read_through_room_seq: 5,
      unread_mention_count: 0,
      unread_message_count: 0,
    };
    rerender(renderPanel([fyiRoomB, fyiRoomAConfirmedRead]));

    // P2-1 & P1-1: While user is STILL on the retained row for room_fyi_a,
    // a brand new unread message arrives in room_fyi_a!
    // It MUST NOT be swallowed by optimisticReadWatermarks OR retainedRead!
    const fyiRoomANewUnread: TeamHubRoomListItem = {
      ...fyiRoomAConfirmedRead,
      latest_message: {
        ...fyiRoomA.latest_message!,
        created_at: "2026-12-26T09:25:00Z",
        id: "msg_room_fyi_a_new",
        raw_message: "Follow-up summary just arrived",
        room_seq: 6,
      },
      latest_room_seq: 6,
      unread_message_count: 1,
      updated_at: "2026-12-26T09:25:00Z",
    };
    rerender(renderPanel([fyiRoomB, fyiRoomANewUnread]));

    await expectUnreadsFilterBadge("Unreads3");
    const liveRowA = screen.getByTestId(
      "live-center-unread-item-fyi_room:room_fyi_a",
    );
    expect(liveRowA).not.toHaveAttribute("data-retained-read", "true");
    expect(liveRowA).toHaveTextContent("Follow-up summary just arrived");

    // Clicking the newly arrived unread in room_fyi_a marks seq 6 read!
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );
    await waitFor(() =>
      expect(markReadCalls).toEqual([
        { roomId: "room_fyi_a", throughRoomSeq: 5 },
        { roomId: "room_fyi_a", throughRoomSeq: 6 },
      ]),
    );
    await expectUnreadsFilterBadge("Unreads2");

    // Click actionable approval item: previously retained FYI item leaves,
    // AND approval badge stays locked at 2!
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-decision:dec_ui_1"),
    );

    await expectUnreadsFilterBadge("Unreads2");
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
    await expectUnreadsFilterBadge("Unreads1");
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toHaveAttribute("data-retained-read", "true");

    fireEvent.click(screen.getByTestId("live-center-tab-needs-you"));
    await openUnreadsViewAndExpectBadge("Unreads1");
    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toBeNull();
  });

  it("clears retainedReadNotification on mark-read PUT failure, restores unread state and badge count, and retries on second click", async () => {
    const runtime = createTestTeamHubRuntime();
    const markReadCalls: Array<{ roomId: string; throughRoomSeq: number }> = [];
    let failNextPut = true;
    const fyiRoomA = makeRoom("room_fyi_a", {
      name: "Morning Briefing",
      unread_message_count: 2,
      updated_at: "2026-12-26T09:20:00Z",
    });
    const fyiRoomB = makeRoom("room_fyi_b", {
      name: "Team Updates",
      unread_message_count: 1,
      updated_at: "2026-12-26T09:10:00Z",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => makeInbox())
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
        if (failNextPut) {
          failNextPut = false;
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "mark-read down");
        }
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

    await openUnreadsViewAndExpectBadge("Unreads2");
    await screen.findByTestId("live-center-unreads-list");

    // 1. Click FYI unread item A -> PUT fails -> retainedReadNotification MUST be cleared,
    //    badge restores to Unreads2, and row A returns to unread state (not masked as Read).
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );

    await waitFor(() =>
      expect(markReadCalls).toEqual([
        { roomId: "room_fyi_a", throughRoomSeq: 5 },
      ]),
    );
    await expectUnreadsFilterBadge("Unreads2");
    const restoredRowA = screen.getByTestId(
      "live-center-unread-item-fyi_room:room_fyi_a",
    );
    expect(restoredRowA).not.toHaveAttribute("data-retained-read", "true");
    expect(restoredRowA).toHaveTextContent("2 unread");

    // 2. Clicking the restored unread row again retries mark-read PUT and succeeds.
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );

    await waitFor(() =>
      expect(markReadCalls).toEqual([
        { roomId: "room_fyi_a", throughRoomSeq: 5 },
        { roomId: "room_fyi_a", throughRoomSeq: 5 },
      ]),
    );
    await expectUnreadsFilterBadge("Unreads1");
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_a"),
    ).toHaveAttribute("data-retained-read", "true");
  });

  it("preserves a different room's retainedReadNotification when an earlier room's mark-read PUT fails late", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectRoomA!: (error: Error) => void;
    const fyiRoomA = makeRoom("room_fyi_a", {
      name: "Morning Briefing",
      unread_message_count: 2,
      updated_at: "2026-12-26T09:20:00Z",
    });
    const fyiRoomB = makeRoom("room_fyi_b", {
      name: "Team Updates",
      unread_message_count: 1,
      updated_at: "2026-12-26T09:10:00Z",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => makeInbox())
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
        if (roomId === "room_fyi_a") {
          return new Promise((_resolve, reject) => {
            rejectRoomA = reject;
          });
        }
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

    await openUnreadsViewAndExpectBadge("Unreads2");
    await screen.findByTestId("live-center-unreads-list");

    // Click room A (PUT hangs), then immediately click room B (PUT succeeds and retains room B).
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_a"),
    );
    await waitFor(() => expect(typeof rejectRoomA).toBe("function"));

    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_fyi_b"),
    );
    await expectUnreadsFilterBadge(/^Unreads$/u);
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toHaveAttribute("data-retained-read", "true");

    // Room A's PUT now fails late: room A restores as unread (Unreads1) while room B stays retained!
    rejectRoomA(new Error("late network error"));

    await expectUnreadsFilterBadge("Unreads1");
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_a"),
    ).not.toHaveAttribute("data-retained-read", "true");
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_fyi_b"),
    ).toHaveAttribute("data-retained-read", "true");
  });

  it("resets retainedReadNotification, selectedUnreadId, and optimisticReadWatermarks across tenant switches without leaking Workspace A rooms into Workspace B", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantA = "tenant-alpha";
    const tenantB = "tenant-beta";
    const roomA = makeRoom("room_alpha", {
      latest_message: {
        author: {
          display_name: "Helper A",
          id: "actor_agent_a",
          kind: "agent",
          tenant_id: tenantA,
        },
        created_at: "2026-12-26T09:20:00Z",
        id: "msg_alpha",
        raw_message: "Confidential Alpha payload",
        room_seq: 5,
      },
      name: "Alpha Secret Room",
      tenant_id: tenantA,
      unread_message_count: 2,
      updated_at: "2026-12-26T09:20:00Z",
    });
    const roomB = makeRoom("room_beta", {
      latest_message: {
        author: {
          display_name: "Helper B",
          id: "actor_agent_b",
          kind: "agent",
          tenant_id: tenantB,
        },
        created_at: "2026-12-26T09:15:00Z",
        id: "msg_beta",
        raw_message: "Beta team update",
        room_seq: 5,
      },
      name: "Beta General Room",
      tenant_id: tenantB,
      unread_message_count: 1,
      updated_at: "2026-12-26T09:15:00Z",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => makeInbox())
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
        return {
          read_through_room_seq: payload.through_room_seq ?? 5,
          room_id: params.roomId ?? "",
        };
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderForTenant = (
      activeTenantId: string,
      tenantRooms: TeamHubRoomListItem[],
    ) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterPanel
              failedRoomIds={[]}
              rooms={tenantRooms}
              runningRoomIds={[]}
              tenantId={activeTenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );

    const { rerender } = render(renderForTenant(tenantA, [roomA]));

    await openUnreadsViewAndExpectBadge("Unreads1");

    // Click Alpha room -> retained read and selected in Tenant A.
    fireEvent.click(
      screen.getByTestId("live-center-unread-select-fyi_room:room_alpha"),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("live-center-unread-item-fyi_room:room_alpha"),
      ).toHaveAttribute("data-retained-read", "true"),
    );
    expect(
      screen.getByTestId("live-center-unread-item-fyi_room:room_alpha"),
    ).toHaveAttribute("data-selected", "true");

    // Switch tenant WITHOUT remounting LiveCenterPanel (same instance as ActionCenterDrawer):
    // Tenant A's retained room/preview MUST NOT leak into Tenant B (neither on frame 1 nor after load)!
    rerender(renderForTenant(tenantB, [roomB]));

    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_alpha"),
    ).toBeNull();
    expect(screen.queryByText("Alpha Secret Room")).toBeNull();
    expect(screen.queryByText("Confidential Alpha payload")).toBeNull();
    await expectUnreadsFilterBadge("Unreads1");
    const betaRow = await screen.findByTestId(
      "live-center-unread-item-fyi_room:room_beta",
    );
    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_alpha"),
    ).toBeNull();
    expect(screen.queryByText("Alpha Secret Room")).toBeNull();
    expect(betaRow).not.toHaveAttribute("data-retained-read", "true");
    expect(betaRow).not.toHaveAttribute("data-selected", "true");

    // Switching back to Tenant A (where roomA is already read) must NOT resurrect the stale retained item.
    rerender(
      renderForTenant(tenantA, [
        {
          ...roomA,
          read_through_room_seq: 5,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
      ]),
    );
    expect(
      screen.queryByTestId("live-center-unread-item-fyi_room:room_alpha"),
    ).toBeNull();
  });

  it("rolls back only the failed room in the workspace rooms QueryClient cache without clobbering concurrent room mark-read updates", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectRoomA!: (error: Error) => void;
    const roomA = makeRoom("room_cache_a", {
      latest_room_seq: 5,
      name: "Room A",
      read_through_room_seq: 3,
      unread_mention_count: 1,
      unread_message_count: 2,
    });
    const roomB = makeRoom("room_cache_b", {
      latest_room_seq: 8,
      name: "Room B",
      read_through_room_seq: 6,
      unread_mention_count: 0,
      unread_message_count: 2,
    });

    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/read-state",
      ({ body, params }) => {
        const payload = (body ?? {}) as { through_room_seq?: number };
        const roomId = params.roomId ?? "";
        if (roomId === "room_cache_a") {
          return new Promise((_resolve, reject) => {
            rejectRoomA = reject;
          });
        }
        return {
          read_through_room_seq: payload.through_room_seq ?? 8,
          room_id: roomId,
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const roomsKey = tenantRoomsQueryKey(TENANT_ID);
    queryClient.setQueryData<TeamHubRoomPage>(roomsKey, {
      items: [roomA, roomB],
      page: { has_more: false },
    });

    const inbox: NeedsYouInboxController = {
      data: makeInbox(),
      error: null,
      isAvailable: true,
      isLoading: false,
      isRefreshing: false,
      pendingKeys: new Set<string>(),
      refresh: vi.fn(async () => undefined),
      resumeWorkItem: vi.fn(async () => undefined),
      sendTerminalReply: vi.fn(async () => undefined),
      snoozeItem: vi.fn(async () => undefined),
      unsnoozeItem: vi.fn(async () => undefined),
    };

    const { result } = renderHook(() =>
      useLiveCenterActions({
        canFetch: true,
        inbox,
        markIgnoredTask: vi.fn(),
        queryClient,
        refetchWorkItems: vi.fn(async () => undefined),
        runtime,
        tenantId: TENANT_ID,
        unignoreTask: vi.fn(),
      }),
    );

    // 1. Start slow PUT for Room A (optimistically marks Room A read).
    const onFailedA = vi.fn();
    let promiseA!: Promise<void>;
    act(() => {
      promiseA = result.current.handleMarkRoomRead(roomA, {
        onFailed: onFailedA,
      });
    });
    await waitFor(() => expect(typeof rejectRoomA).toBe("function"));

    // 2. While Room A PUT is still in flight, mark Room B read and let it succeed.
    await act(async () => {
      await result.current.handleMarkRoomRead(roomB);
    });
    const afterB = queryClient.getQueryData<TeamHubRoomPage>(roomsKey);
    expect(
      afterB?.items.find((r) => r.id === "room_cache_b")?.unread_message_count,
    ).toBe(0);

    // 3. Reject Room A PUT: ONLY Room A rolls back; Room B MUST stay read (0 unread)!
    await act(async () => {
      rejectRoomA(new Error("room A failed"));
      await promiseA;
    });
    expect(onFailedA).toHaveBeenCalledTimes(1);

    const afterAFailed = queryClient.getQueryData<TeamHubRoomPage>(roomsKey);
    const cachedA = afterAFailed?.items.find((r) => r.id === "room_cache_a");
    const cachedB = afterAFailed?.items.find((r) => r.id === "room_cache_b");
    expect(cachedA?.unread_message_count).toBe(2);
    expect(cachedA?.unread_mention_count).toBe(1);
    expect(cachedA?.read_through_room_seq).toBe(3);
    expect(cachedB?.unread_message_count).toBe(0);
    expect(cachedB?.read_through_room_seq).toBe(8);
  });
});
