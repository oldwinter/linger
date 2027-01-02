// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";

import type { TenantRunningTask } from "../use-room-activity";
import {
  reorderCustomSections,
  shiftCustomSection,
} from "./custom-section-reorder";
import {
  BUILTIN_SECTION_IDS,
  assignRoomToCustomSection,
  buildSidebarSections,
  createCustomSection,
  customSectionKey,
  deleteCustomSection,
  findRoomCustomSectionId,
  hasDuplicateSectionName,
  renameCustomSection,
  reorderRoomInSection,
  setSidebarSortMode,
  shiftRoomInSection,
  summarizeSectionActivity,
  toggleSidebarSectionCollapsed,
} from "./sidebar-organization";
import {
  DEFAULT_SIDEBAR_ORGANIZATION,
  MAX_CUSTOM_SECTION_NAME_LENGTH,
  clearRoomSidebarOrganization,
  hasRoomSidebarOrganization,
  normalizeSidebarOrganization,
  readRoomSidebarOrganization,
  subscribeRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "./sidebar-organization-storage";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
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
    updated_at: "2026-07-24T10:00:00Z",
    ...overrides,
  };
}

function makeAgentRoom(
  id: string,
  displayName: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return makeRoom(id, {
    direct_peer: {
      display_name: displayName,
      id: `actor-${id}`,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    kind: "direct",
    name: displayName,
    ...overrides,
  });
}

function makeTask(
  taskId: string,
  originRoomId: string,
  overrides: Partial<TenantRunningTask> = {},
): TenantRunningTask {
  return {
    assignee_agent_id: "actor-bot",
    assignee_name: "Code Reviewer",
    origin_room_id: originRoomId,
    started_at: "2026-07-24T10:00:00Z",
    status: "running",
    task_id: taskId,
    title: `Task ${taskId}`,
    work_item_id: taskId,
    ...overrides,
  };
}

describe("sidebar-organization-storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns default organization when empty, unauthenticated, or corrupt", () => {
    expect(readRoomSidebarOrganization(undefined)).toEqual(
      DEFAULT_SIDEBAR_ORGANIZATION,
    );
    expect(readRoomSidebarOrganization("account-a")).toEqual(
      DEFAULT_SIDEBAR_ORGANIZATION,
    );

    window.localStorage.setItem(
      "room-sidebar-organization.v1:account-a",
      "{not-valid-json",
    );
    expect(readRoomSidebarOrganization("account-a")).toEqual(
      DEFAULT_SIDEBAR_ORGANIZATION,
    );

    window.localStorage.setItem(
      "room-sidebar-organization.v1:account-a",
      JSON.stringify(["unexpected", "array"]),
    );
    expect(readRoomSidebarOrganization("account-a")).toEqual(
      DEFAULT_SIDEBAR_ORGANIZATION,
    );
  });

  it("normalizes untrusted fields, deduplicates room memberships, and trims section names", () => {
    const longName = "A".repeat(MAX_CUSTOM_SECTION_NAME_LENGTH + 20);
    const normalized = normalizeSidebarOrganization({
      collapsedSections: {
        agents: true,
        groups: false,
        pinned: "yes",
        "   ": true,
      },
      customSections: [
        null,
        {
          id: "sec-1",
          name: `  ${longName}  `,
          roomIds: ["r1", "r1", 42, "r2"],
        },
        { id: "sec-1", name: "Duplicate ID ignored", roomIds: ["r3"] },
        { id: "sec-empty", name: "   ", roomIds: ["r3"] },
        { id: "sec-2", name: "Daily Tools", roomIds: ["r2", "r3"] },
      ],
      manualOrder: ["r2", "", "r2", "r1"],
      pinnedOrder: ["p1", "p1", null, "p2"],
      sortMode: "invalid-mode",
    });

    expect(normalized).toEqual({
      collapsedSections: { agents: true },
      customSections: [
        {
          id: "sec-1",
          name: "A".repeat(MAX_CUSTOM_SECTION_NAME_LENGTH),
          roomIds: ["r1", "r2"],
        },
        {
          id: "sec-2",
          name: "Daily Tools",
          // r2 stayed in sec-1 so no room belongs to two custom sections.
          roomIds: ["r3"],
        },
      ],
      manualOrder: ["r2", "r1"],
      pinnedOrder: ["p1", "p2"],
      sortMode: "default",
    });
  });

  it("persists non-default preferences, removes storage on default reset, and syncs cross-tab", () => {
    const listener = vi.fn();
    const stop = subscribeRoomSidebarOrganization(listener);
    try {
      expect(hasRoomSidebarOrganization()).toBe(false);

      writeRoomSidebarOrganization("account-a", {
        ...DEFAULT_SIDEBAR_ORGANIZATION,
        sortMode: "running-first",
      });
      expect(hasRoomSidebarOrganization()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(readRoomSidebarOrganization("account-a").sortMode).toBe(
        "running-first",
      );

      // Cross-tab storage event notifies subscribers.
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "room-sidebar-organization.v1:account-a",
        }),
      );
      expect(listener).toHaveBeenCalledTimes(2);

      // Returning to default removes the stored key cleanly.
      writeRoomSidebarOrganization("account-a", DEFAULT_SIDEBAR_ORGANIZATION);
      expect(hasRoomSidebarOrganization()).toBe(false);
      expect(
        window.localStorage.getItem("room-sidebar-organization.v1:account-a"),
      ).toBeNull();
    } finally {
      stop();
    }
  });

  it("clears stored preferences on logout (clearAccountPreferenceKeys) and browser preference reset", () => {
    writeRoomSidebarOrganization("account-a", {
      ...DEFAULT_SIDEBAR_ORGANIZATION,
      pinnedOrder: ["r1"],
    });
    window.localStorage.setItem("unrelated-key", "keep");

    clearAccountPreferenceKeys();
    expect(hasRoomSidebarOrganization()).toBe(false);
    expect(window.localStorage.getItem("unrelated-key")).toBe("keep");

    writeRoomSidebarOrganization("account-b", {
      ...DEFAULT_SIDEBAR_ORGANIZATION,
      sortMode: "manual",
    });
    expect(hasRoomSidebarOrganization()).toBe(true);

    clearRoomSidebarOrganization();
    expect(hasRoomSidebarOrganization()).toBe(false);
    expect(window.localStorage.getItem("unrelated-key")).toBe("keep");
  });
});

describe("sidebar-organization sorting, sections, and mutations", () => {
  it("omits redundant section headers when only one default kind exists and partitions when both exist", () => {
    const groupA = makeRoom("g1", { created_at: "2026-07-24T09:00:00Z" });
    const groupB = makeRoom("g2", { created_at: "2026-07-24T10:00:00Z" });
    const botA = makeAgentRoom("b1", "Reviewer", {
      created_at: "2026-07-24T11:00:00Z",
    });

    const singleKind = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: DEFAULT_SIDEBAR_ORGANIZATION,
      rooms: [groupA, groupB],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(singleKind).toHaveLength(1);
    expect(singleKind[0]!.kind).toBe("all");
    expect(singleKind[0]!.showHeader).toBe(false);
    expect(singleKind[0]!.rooms.map((r) => r.id)).toEqual(["g2", "g1"]);

    const mixed = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: DEFAULT_SIDEBAR_ORGANIZATION,
      rooms: [groupA, botA, groupB],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(mixed.map((s) => s.id)).toEqual([
      BUILTIN_SECTION_IDS.groups,
      BUILTIN_SECTION_IDS.agents,
    ]);
    expect(mixed.every((s) => s.showHeader)).toBe(true);
    expect(mixed[0]!.rooms.map((r) => r.id)).toEqual(["g2", "g1"]);
    expect(mixed[1]!.rooms.map((r) => r.id)).toEqual(["b1"]);
  });

  it("promotes rooms with active runs or background tasks to the top in running-first mode", () => {
    const idlePinned = makeRoom("pinned-idle", {
      pinned_at: "2026-07-24T12:00:00Z",
    });
    const idleGroup = makeRoom("group-idle");
    const turnBot = makeAgentRoom("bot-turn", "Turn Bot");
    const taskBot = makeAgentRoom("bot-tasks", "Task Bot");
    const approvalBot = makeAgentRoom("bot-approval", "Approval Bot");

    const runningTasksByRoom = new Map<string, readonly TenantRunningTask[]>([
      [taskBot.id, [makeTask("t1", taskBot.id), makeTask("t2", taskBot.id)]],
      [
        approvalBot.id,
        [
          makeTask("t3", approvalBot.id, {
            status: "waiting_for_approval",
          }),
        ],
      ],
    ]);
    const runningRoomIds = new Set([turnBot.id]);
    const activeActivityRoomIds = new Set([
      turnBot.id,
      taskBot.id,
      approvalBot.id,
    ]);

    const sections = buildSidebarSections({
      activeActivityRoomIds,
      filterMode: "all",
      organization: setSidebarSortMode(
        DEFAULT_SIDEBAR_ORGANIZATION,
        "running-first",
      ),
      rooms: [idlePinned, idleGroup, turnBot, taskBot, approvalBot],
      runningRoomIds,
      runningTasksByRoom,
    });

    expect(sections[0]!.id).toBe(BUILTIN_SECTION_IDS.running);
    // Waiting-for-approval first, then higher task count, then active chat turn.
    expect(sections[0]!.rooms.map((r) => r.id)).toEqual([
      "bot-approval",
      "bot-tasks",
      "bot-turn",
    ]);
    expect(sections[1]!.id).toBe(BUILTIN_SECTION_IDS.pinned);
    expect(sections[1]!.rooms.map((r) => r.id)).toEqual(["pinned-idle"]);
  });

  it("reorders pinned rooms without changing sortMode, and transitions default unpinned drags to manual", () => {
    const pinnedResult = reorderRoomInSection(DEFAULT_SIDEBAR_ORGANIZATION, {
      allVisibleUnpinnedIds: ["u1", "u2"],
      position: "before",
      sectionKind: "pinned",
      sectionRoomIds: ["p1", "p2", "p3"],
      sourceRoomId: "p3",
      targetRoomId: "p1",
    });
    expect(pinnedResult.switchedToManual).toBe(false);
    expect(pinnedResult.organization.sortMode).toBe("default");
    expect(pinnedResult.organization.pinnedOrder).toEqual(["p3", "p1", "p2"]);

    const unpinnedResult = shiftRoomInSection(pinnedResult.organization, {
      allVisibleUnpinnedIds: ["u1", "u2", "u3"],
      direction: "up",
      roomId: "u3",
      sectionKind: "groups",
      sectionRoomIds: ["u1", "u2", "u3"],
    });
    expect(unpinnedResult.switchedToManual).toBe(true);
    expect(unpinnedResult.organization.sortMode).toBe("manual");
    expect(unpinnedResult.organization.manualOrder).toEqual(["u1", "u3", "u2"]);

    // Manual mode preserves locked order and appends brand-new rooms at the end.
    const sections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: unpinnedResult.organization,
      rooms: [
        makeRoom("u1", { created_at: "2026-07-24T09:00:00Z" }),
        makeRoom("u2", { created_at: "2026-07-24T10:00:00Z" }),
        makeRoom("u3", { created_at: "2026-07-24T11:00:00Z" }),
        makeRoom("u-brand-new", { created_at: "2026-07-25T12:00:00Z" }),
      ],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(sections[0]!.rooms.map((r) => r.id)).toEqual([
      "u1",
      "u3",
      "u2",
      "u-brand-new",
    ]);
  });

  it("supports custom section CRUD, duplicate-name checks, and releases rooms safely on delete", () => {
    const created = createCustomSection(
      DEFAULT_SIDEBAR_ORGANIZATION,
      "LingerX Dev",
      { id: "sec-dev", initialRoomId: "r1" },
    )!;
    expect(created.section).toEqual({
      id: "sec-dev",
      name: "LingerX Dev",
      roomIds: ["r1"],
    });
    expect(hasDuplicateSectionName(created.organization, "lingerx dev")).toBe(
      true,
    );
    expect(
      hasDuplicateSectionName(created.organization, "lingerx dev", "sec-dev"),
    ).toBe(false);

    let org = assignRoomToCustomSection(created.organization, "r2", "sec-dev");
    expect(findRoomCustomSectionId(org, "r2")).toBe("sec-dev");

    // Reorder inside custom section keeps sortMode unchanged in default mode.
    const reordered = shiftRoomInSection(org, {
      allVisibleUnpinnedIds: ["r1", "r2"],
      customSectionId: "sec-dev",
      direction: "up",
      roomId: "r2",
      sectionKind: "custom",
      sectionRoomIds: ["r1", "r2"],
    });
    expect(reordered.switchedToManual).toBe(false);
    expect(reordered.organization.customSections[0]!.roomIds).toEqual([
      "r2",
      "r1",
    ]);

    org = renameCustomSection(reordered.organization, "sec-dev", "Core Dev");
    expect(org.customSections[0]!.name).toBe("Core Dev");

    org = toggleSidebarSectionCollapsed(org, customSectionKey("sec-dev"));
    expect(org.collapsedSections[customSectionKey("sec-dev")]).toBe(true);

    // Deleting removes the section and its collapse marker, releasing r1 and r2.
    const afterDelete = deleteCustomSection(org, "sec-dev");
    expect(afterDelete.customSections).toEqual([]);
    expect(afterDelete.collapsedSections).toEqual({});
    expect(findRoomCustomSectionId(afterDelete, "r1")).toBeNull();
    expect(findRoomCustomSectionId(afterDelete, "r2")).toBeNull();
  });

  it("summarizes unread counts and deduplicated running tasks for collapsed section badges", () => {
    const origin = makeRoom("r-origin", { unread_message_count: 3 });
    const assignee = makeAgentRoom("b-assignee", "UX Bot", {
      unread_mention_count: 2,
      unread_message_count: 1,
    });
    const turnOnly = makeAgentRoom("b-turn", "Quick Bot");

    const sharedTask = makeTask("task-shared", origin.id, {
      assignee_room_id: assignee.id,
      status: "waiting_for_approval",
    });
    const extraTask = makeTask("task-extra", assignee.id);

    const summary = summarizeSectionActivity(
      [origin, assignee, turnOnly],
      new Set([turnOnly.id]),
      new Map([
        [origin.id, [sharedTask]],
        [assignee.id, [sharedTask, extraTask]],
      ]),
    );

    expect(summary).toEqual({
      // 2 unique background tasks + 1 chat actively running without tasks.
      activeWorkCount: 3,
      hasMentions: true,
      hasWaitingApproval: true,
      runningTaskCount: 2,
      unreadCount: 5,
    });
  });

  it("flattens filtered views by hiding empty custom sections and auto-expanding collapsed matches", () => {
    let org = createCustomSection(DEFAULT_SIDEBAR_ORGANIZATION, "Empty Group", {
      id: "sec-empty",
    })!.organization;
    org = createCustomSection(org, "Active Team", {
      id: "sec-active",
      initialRoomId: "r-unread",
    })!.organization;
    org = toggleSidebarSectionCollapsed(org, customSectionKey("sec-active"));

    const allSections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: org,
      rooms: [makeRoom("r-unread", { unread_message_count: 2 })],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    // Unfiltered shows both custom sections and honors collapsed state.
    expect(allSections.map((s) => s.id)).toEqual([
      customSectionKey("sec-empty"),
      customSectionKey("sec-active"),
    ]);
    expect(allSections[1]!.collapsed).toBe(true);

    const filteredSections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "unread",
      organization: org,
      rooms: [makeRoom("r-unread", { unread_message_count: 2 })],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    // Filtered view omits empty custom section and auto-expands matching section.
    expect(filteredSections.map((s) => s.id)).toEqual([
      customSectionKey("sec-active"),
    ]);
    expect(filteredSections[0]!.collapsed).toBe(false);
  });

  it("reorders and shifts custom sections while preserving pinned/hidden sections, collapse state, and sort mode", () => {
    const base = {
      collapsedSections: {
        [customSectionKey("sec-life")]: true,
        [customSectionKey("sec-agents")]: true,
      },
      customSections: [
        { id: "sec-life", name: "Daily Life", roomIds: ["r1"] },
        { id: "sec-pinned", name: "Pinned Folder", roomIds: ["r2"] },
        { id: "sec-team", name: "Team Groups", roomIds: ["r3"] },
        { id: "sec-agents", name: "Focus Agents", roomIds: ["r4"] },
      ],
      manualOrder: [],
      pinnedOrder: [customSectionKey("sec-pinned")],
      sortMode: "default" as const,
    };

    // Moving bottom group before top group preserves sortMode, collapsedSections, and pinnedOrder.
    const movedUp = reorderCustomSections(base, {
      position: "before",
      sourceSectionId: "sec-agents",
      targetSectionId: "sec-life",
    });
    expect(movedUp.customSections.map((s) => s.id)).toEqual([
      "sec-agents",
      "sec-life",
      "sec-pinned",
      "sec-team",
    ]);
    expect(movedUp.sortMode).toBe("default");
    expect(movedUp.collapsedSections).toEqual(base.collapsedSections);
    expect(movedUp.pinnedOrder).toEqual(base.pinnedOrder);

    // Moving top group after bottom group.
    const movedDown = reorderCustomSections(movedUp, {
      position: "after",
      sourceSectionId: "sec-agents",
      targetSectionId: "sec-team",
    });
    expect(movedDown.customSections.map((s) => s.id)).toEqual([
      "sec-life",
      "sec-pinned",
      "sec-team",
      "sec-agents",
    ]);

    // No-op on self drop, unchanged neighbor slot, or unknown section IDs.
    expect(
      reorderCustomSections(base, {
        position: "before",
        sourceSectionId: "sec-life",
        targetSectionId: "sec-life",
      }),
    ).toBe(base);
    expect(
      reorderCustomSections(base, {
        position: "before",
        sourceSectionId: "sec-life",
        targetSectionId: "sec-pinned",
      }),
    ).toBe(base);
    expect(
      reorderCustomSections(base, {
        position: "before",
        sourceSectionId: "missing",
        targetSectionId: "sec-life",
      }),
    ).toBe(base);

    // shiftCustomSection navigates visible unpinned IDs, skipping pinned sec-pinned cleanly.
    const visibleUnpinned = ["sec-life", "sec-team", "sec-agents"];
    const shiftedDown = shiftCustomSection(base, {
      direction: "down",
      sectionId: "sec-life",
      visibleCustomSectionIds: visibleUnpinned,
    });
    expect(shiftedDown.customSections.map((s) => s.id)).toEqual([
      "sec-pinned",
      "sec-team",
      "sec-life",
      "sec-agents",
    ]);

    // Edge bounds are clean no-ops.
    expect(
      shiftCustomSection(base, {
        direction: "up",
        sectionId: "sec-life",
        visibleCustomSectionIds: visibleUnpinned,
      }),
    ).toBe(base);
    expect(
      shiftCustomSection(base, {
        direction: "down",
        sectionId: "sec-agents",
        visibleCustomSectionIds: visibleUnpinned,
      }),
    ).toBe(base);
  });
});
