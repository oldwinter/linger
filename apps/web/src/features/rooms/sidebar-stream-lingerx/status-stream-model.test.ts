// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  buildSidebarSections,
  customSectionKey,
} from "../sidebar-organization/sidebar-organization";
import type { RoomSidebarOrganization } from "../sidebar-organization/sidebar-organization-storage";
import type { TenantRunningTask } from "../use-room-activity";
import {
  formatCollapsedSignalCount,
  resolveCollapsedRowSignal,
} from "./collapsed-row-signal";
import {
  clearSidebarStreamPreferences,
  hasSidebarStreamPreferences,
  normalizeSidebarStreamPreferences,
  readSidebarStreamPreferences,
  toggleHiddenSectionId,
  useSidebarStreamPreferences,
  writeSidebarStreamPreferences,
} from "./sidebar-stream-storage";
import {
  applySidebarSectionVisibility,
  partitionRoomsByStatus,
} from "./status-stream-model";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-20T09:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function makeAgentRoom(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return makeRoom(id, {
    direct_peer: {
      display_name: name,
      id: `actor-${id}`,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    kind: "direct",
    name,
    ...overrides,
  });
}

function makeTask(
  taskId: string,
  originRoomId: string,
  status: TenantRunningTask["status"] = "running",
): TenantRunningTask {
  return {
    assignee_agent_id: "actor-helper",
    assignee_name: "Helper",
    origin_room_id: originRoomId,
    started_at: "2026-12-20T10:00:00Z",
    status,
    task_id: taskId,
    title: `Task ${taskId}`,
    work_item_id: `wi-${taskId}`,
  };
}

describe("partitionRoomsByStatus", () => {
  it("partitions overlapping room states into 3 strictly disjoint buckets with priority needs-attention > in-progress > done", () => {
    const failedAndRunning = makeRoom("room-failed-running", {
      unread_message_count: 2,
    });
    const waitingAndRunning = makeRoom("room-waiting-running");
    const unreadOnly = makeRoom("room-unread", {
      unread_message_count: 3,
    });
    const runningOnly = makeRoom("room-running");
    const idleRoom = makeRoom("room-idle");
    const archivedRoom = makeRoom("room-archived", {
      archived_at: "2026-12-19T10:00:00Z",
      unread_message_count: 5,
    });

    const buckets = partitionRoomsByStatus({
      activeActivityRoomIds: new Set([
        failedAndRunning.id,
        waitingAndRunning.id,
        runningOnly.id,
      ]),
      failedRoomIds: new Set([failedAndRunning.id]),
      rooms: [
        idleRoom,
        runningOnly,
        unreadOnly,
        waitingAndRunning,
        failedAndRunning,
        // Intentional duplicate input to prove zero-duplication invariant.
        failedAndRunning,
        archivedRoom,
      ],
      runningRoomIds: new Set([
        failedAndRunning.id,
        waitingAndRunning.id,
        runningOnly.id,
      ]),
      runningTasksByRoom: new Map([
        [
          waitingAndRunning.id,
          [makeTask("t-wait", waitingAndRunning.id, "waiting_for_approval")],
        ],
        [runningOnly.id, [makeTask("t-run", runningOnly.id, "running")]],
      ]),
    });

    const byId = new Map(buckets.map((bucket) => [bucket.id, bucket]));
    expect(byId.get("needs-attention")?.rooms.map((r) => r.id)).toEqual([
      "room-failed-running",
      "room-waiting-running",
      "room-unread",
    ]);
    expect(byId.get("needs-attention")?.hasFailed).toBe(true);
    expect(byId.get("in-progress")?.rooms.map((r) => r.id)).toEqual([
      "room-running",
    ]);
    expect(byId.get("done")?.rooms.map((r) => r.id)).toEqual([
      "room-archived",
      "room-idle",
    ]);

    // Hard invariant: zero room ID duplication across all buckets.
    const allIds = buckets.flatMap((bucket) => bucket.rooms.map((r) => r.id));
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it("preserves custom sections and manual sort order losslessly when round-tripping default <-> status view", () => {
    const roomA = makeRoom("room-a");
    const roomB = makeRoom("room-b");
    const roomC = makeAgentRoom("agent-c", "Ops Helper");
    const organization: RoomSidebarOrganization = {
      collapsedSections: {},
      customSections: [{ id: "sec_ops", name: "Ops", roomIds: ["room-b"] }],
      manualOrder: ["agent-c", "room-a"],
      pinnedOrder: [],
      sortMode: "manual",
    };

    const beforeSections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization,
      rooms: [roomA, roomB, roomC],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });

    partitionRoomsByStatus({
      activeActivityRoomIds: new Set(["room-a"]),
      failedRoomIds: new Set(),
      rooms: [roomA, roomB, roomC],
      runningRoomIds: new Set(["room-a"]),
      runningTasksByRoom: new Map(),
    });

    const afterSections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization,
      rooms: [roomA, roomB, roomC],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });

    expect(afterSections.map((s) => [s.id, s.rooms.map((r) => r.id)])).toEqual(
      beforeSections.map((s) => [s.id, s.rooms.map((r) => r.id)]),
    );
  });
});

describe("applySidebarSectionVisibility", () => {
  it("hides toggled sections while guaranteeing the active open room is NEVER hidden", () => {
    const pinnedRoom = makeRoom("room-pinned", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const customActive = makeRoom("room-custom-active");
    const customOther = makeRoom("room-custom-other");
    const groupRoom = makeRoom("room-group");
    const agentRoom = makeAgentRoom("agent-helper", "Design Helper");
    const archivedActive = makeRoom("room-archived-active", {
      archived_at: "2026-12-19T09:00:00Z",
    });
    const archivedOther = makeRoom("room-archived-other", {
      archived_at: "2026-12-18T09:00:00Z",
    });

    const organization: RoomSidebarOrganization = {
      collapsedSections: {},
      customSections: [
        {
          id: "sec_design",
          name: "Design",
          roomIds: [customActive.id, customOther.id],
        },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    };

    const sections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization,
      rooms: [pinnedRoom, customActive, customOther, groupRoom, agentRoom],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });

    const customKey = customSectionKey("sec_design");
    const hiddenAll = applySidebarSectionVisibility({
      activeRoomId: customActive.id,
      archivedRooms: [archivedActive, archivedOther],
      customSectionIds: [customKey],
      effectiveActiveParentRoomId: customActive.id,
      hiddenSectionIds: [
        "pinned",
        customKey,
        "groups",
        "agents",
        "snoozed",
        "archived",
      ],
      sections,
    });

    expect(hiddenAll.visibleSections).toEqual([]);
    expect(hiddenAll.showSnoozed).toBe(false);
    expect(hiddenAll.visibleArchivedRooms).toEqual([]);
    // Hard invariant: active room from hidden custom section stays visible!
    expect(hiddenAll.activeFallbackRooms.map((r) => r.id)).toEqual([
      customActive.id,
    ]);
    expect(hiddenAll.effectiveHiddenCount).toBe(6);

    // Hard invariant also holds when the currently open room is an archived room.
    const hiddenWithArchivedActive = applySidebarSectionVisibility({
      activeRoomId: archivedActive.id,
      archivedRooms: [archivedActive, archivedOther],
      customSectionIds: [customKey],
      effectiveActiveParentRoomId: archivedActive.id,
      hiddenSectionIds: ["archived"],
      sections,
    });
    expect(
      hiddenWithArchivedActive.visibleArchivedRooms.map((r) => r.id),
    ).toEqual([archivedActive.id]);
  });

  it("handles hidden built-in buckets when buildSidebarSections collapses a single bucket into kind='all'", () => {
    const agentActive = makeAgentRoom("agent-open", "Open Helper");
    const agentHidden = makeAgentRoom("agent-idle", "Idle Helper");
    const sections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: {
        collapsedSections: {},
        customSections: [],
        manualOrder: [],
        pinnedOrder: [],
        sortMode: "default",
      },
      rooms: [agentActive, agentHidden],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(sections[0]?.kind).toBe("all");

    const result = applySidebarSectionVisibility({
      activeRoomId: agentActive.id,
      archivedRooms: [],
      customSectionIds: [],
      effectiveActiveParentRoomId: agentActive.id,
      hiddenSectionIds: ["agents"],
      sections,
    });
    expect(result.visibleSections).toEqual([]);
    expect(result.activeFallbackRooms.map((r) => r.id)).toEqual([
      agentActive.id,
    ]);
  });
});

describe("resolveCollapsedRowSignal", () => {
  it("enforces strict priority error > attention > running > null", () => {
    expect(resolveCollapsedRowSignal({})).toBeNull();

    // Error beats attention + running.
    expect(
      resolveCollapsedRowSignal({
        failedCount: 1,
        hasRunning: true,
        runningCount: 3,
        unreadCount: 5,
        waitingApprovalCount: 2,
      }),
    ).toEqual({ count: null, rawCount: 1, tone: "error" });

    // Multi-failure displays compact count > 1.
    expect(resolveCollapsedRowSignal({ failedCount: 3 })).toEqual({
      count: 3,
      rawCount: 3,
      tone: "error",
    });

    // Attention/unread beats running, showing unread count even when 1.
    expect(
      resolveCollapsedRowSignal({
        hasRunning: true,
        runningCount: 2,
        unreadCount: 1,
      }),
    ).toEqual({ count: 1, rawCount: 1, tone: "attention" });

    // Waiting approval without unread shows dot-only for 1, count for > 1.
    expect(resolveCollapsedRowSignal({ waitingApprovalCount: 1 })).toEqual({
      count: null,
      rawCount: 1,
      tone: "attention",
    });
    expect(resolveCollapsedRowSignal({ waitingApprovalCount: 2 })).toEqual({
      count: 2,
      rawCount: 2,
      tone: "attention",
    });

    // Running only: dot-only for 1, count for > 1.
    expect(resolveCollapsedRowSignal({ hasRunning: true })).toEqual({
      count: null,
      rawCount: 1,
      tone: "running",
    });
    expect(resolveCollapsedRowSignal({ runningCount: 4 })).toEqual({
      count: 4,
      rawCount: 4,
      tone: "running",
    });

    expect(formatCollapsedSignalCount(99)).toBe("99");
    expect(formatCollapsedSignalCount(120)).toBe("99+");
  });
});

describe("sidebar-stream-storage cross-tenant isolation & logout cleanup", () => {
  beforeEach(() => {
    localStorage.clear();
    clearSidebarStreamPreferences();
  });

  it("isolates view mode and hidden sections strictly per tenant and clears on logout", () => {
    writeSidebarStreamPreferences("acct-1", "tenant-a", {
      hiddenSectionIds: ["pinned", "groups"],
      viewMode: "status",
    });
    writeSidebarStreamPreferences("acct-1", "tenant-b", {
      hiddenSectionIds: ["archived"],
      viewMode: "default",
    });

    expect(readSidebarStreamPreferences("acct-1", "tenant-a")).toEqual({
      hiddenSectionIds: ["pinned", "groups"],
      viewMode: "status",
    });
    expect(readSidebarStreamPreferences("acct-1", "tenant-b")).toEqual({
      hiddenSectionIds: ["archived"],
      viewMode: "default",
    });
    expect(readSidebarStreamPreferences("acct-1", "tenant-c")).toEqual({
      hiddenSectionIds: [],
      viewMode: "default",
    });
    expect(hasSidebarStreamPreferences()).toBe(true);

    // Offline/no-account mode still persists locally per tenant.
    writeSidebarStreamPreferences(undefined, "tenant-offline", {
      hiddenSectionIds: ["snoozed"],
      viewMode: "status",
    });
    expect(readSidebarStreamPreferences(undefined, "tenant-offline")).toEqual({
      hiddenSectionIds: ["snoozed"],
      viewMode: "status",
    });

    // Corrupt storage degrades safely to defaults.
    localStorage.setItem("lingerx:sidebar-stream:v1:acct-1:tenant-bad", "{bad");
    expect(readSidebarStreamPreferences("acct-1", "tenant-bad")).toEqual({
      hiddenSectionIds: [],
      viewMode: "default",
    });
    expect(
      normalizeSidebarStreamPreferences({
        hiddenSectionIds: ["pinned", "pinned", "", 42],
        viewMode: "invalid",
      }),
    ).toEqual({
      hiddenSectionIds: ["pinned"],
      viewMode: "default",
    });

    const toggledOff = toggleHiddenSectionId(
      { hiddenSectionIds: [], viewMode: "default" },
      "pinned",
    );
    expect(toggledOff.hiddenSectionIds).toEqual(["pinned"]);
    const toggledBack = toggleHiddenSectionId(toggledOff, "pinned");
    expect(toggledBack.hiddenSectionIds).toEqual([]);

    // Logout scrubs all sidebar stream keys cleanly.
    clearLocalAuthenticatedState(new QueryClient());
    expect(hasSidebarStreamPreferences()).toBe(false);
    expect(readSidebarStreamPreferences("acct-1", "tenant-a")).toEqual({
      hiddenSectionIds: [],
      viewMode: "default",
    });
  });

  it("filters prototype-pollution reserved keys from persisted JSON and toggle calls", () => {
    localStorage.setItem(
      "lingerx:sidebar-stream:v1:acct-sec:tenant-sec",
      '{"viewMode":"default","hiddenSectionIds":["__proto__","constructor","prototype","  __proto__  "]}',
    );
    expect(readSidebarStreamPreferences("acct-sec", "tenant-sec")).toEqual({
      hiddenSectionIds: [],
      viewMode: "default",
    });
    expect(
      normalizeSidebarStreamPreferences({
        hiddenSectionIds: ["__proto__", "pinned", "constructor", "prototype"],
        viewMode: "default",
      }),
    ).toEqual({
      hiddenSectionIds: ["pinned"],
      viewMode: "default",
    });
    expect(
      toggleHiddenSectionId(
        { hiddenSectionIds: [], viewMode: "default" },
        "__proto__",
      ),
    ).toEqual({
      hiddenSectionIds: [],
      viewMode: "default",
    });
  });

  it("retains unsaved preferences across unrelated storage events until reset", () => {
    const { result, unmount } = renderHook(() =>
      useSidebarStreamPreferences("acct", "tenant"),
    );
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    act(() => result.current.setViewMode("status"));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    });
    expect(result.current.preferences.viewMode).toBe("status");
    expect(hasSidebarStreamPreferences()).toBe(true);
    act(clearSidebarStreamPreferences);
    expect(result.current.preferences.viewMode).toBe("default");
    unmount();
  });

  it("preserves consecutive in-memory updates when localStorage throws SecurityError and resets cleanly on tenant switch", () => {
    const securityError = new DOMException(
      "Access is denied for this document.",
      "SecurityError",
    );
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw securityError;
      });
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw securityError;
      });

    try {
      const { rerender, result } = renderHook(
        ({ tenantId }: { tenantId: string }) =>
          useSidebarStreamPreferences("acct-sec", tenantId),
        { initialProps: { tenantId: "tenant-a" } },
      );

      expect(result.current.preferences).toEqual({
        hiddenSectionIds: [],
        viewMode: "default",
      });

      // Two consecutive updates must both be preserved in memory despite SecurityError.
      act(() => {
        result.current.setViewMode("status");
      });
      act(() => {
        result.current.toggleSectionVisibility("pinned");
      });
      expect(result.current.preferences).toEqual({
        hiddenSectionIds: ["pinned"],
        viewMode: "status",
      });

      // Switching tenantId must reset cleanly without bleeding Tenant A's in-memory state.
      rerender({ tenantId: "tenant-b" });
      expect(result.current.preferences).toEqual({
        hiddenSectionIds: [],
        viewMode: "default",
      });
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});
