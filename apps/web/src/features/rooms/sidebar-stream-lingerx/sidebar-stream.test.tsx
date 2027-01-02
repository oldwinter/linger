// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { setRoomSnooze } from "../room-snooze";
import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import {
  clearRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "../sidebar-organization/sidebar-organization-storage";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { clearSidebarStreamPreferences } from "./sidebar-stream-storage";

function makeOfflineRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  };
}

function Providers({
  children,
  runtime,
}: {
  children: ReactNode;
  runtime?: TeamHubRuntime;
}) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );
  const [effectiveRuntime] = useState(() => runtime ?? makeOfflineRuntime());
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={effectiveRuntime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

function makeRoom(
  id: string,
  name: string,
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
    name,
    read_through_room_seq: 4,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return makeRoom(id, name, {
    direct_peer: {
      display_name: name,
      id: `actor-${id}`,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    kind: "direct",
    ...overrides,
  });
}

describe("F6 Sidebar Status-Grouped Stream, Custom Visibility & Collapsed Single-Signal", () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    clearSidebarStreamPreferences();
    clearRoomSidebarOrganization();
    await act(() => setLanguage("en"));
  });

  afterEach(async () => {
    await act(() => setLanguage("en"));
  });

  it("switches between Default sections and Group by status with 3 disjoint buckets and lossless custom section restoration", () => {
    const roomPinned = makeRoom("room-pinned-top", "Pinned Launch", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const roomApproval = makeRoom("room-approval", "Release Signoff");
    const roomRunning = makeAgent("agent-build", "Build Helper");
    const roomIdle = makeRoom("room-retro", "Sprint Retro");

    writeRoomSidebarOrganization("acct-1", {
      collapsedSections: {},
      customSections: [
        { id: "sec_team", name: "Core Team", roomIds: [roomIdle.id] },
      ],
      manualOrder: [roomRunning.id],
      pinnedOrder: [roomPinned.id],
      sortMode: "manual",
    });

    const waitingTask: TenantRunningTask = {
      assignee_agent_id: "actor-release",
      assignee_name: "Release Helper",
      origin_room_id: roomApproval.id,
      started_at: "2026-12-20T10:00:00Z",
      status: "waiting_for_approval",
      task_id: "task-approve",
      title: "Approve rollout",
      work_item_id: "wi-approve",
    };

    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-1"
            activeRoomId={roomIdle.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[roomPinned, roomApproval, roomRunning, roomIdle]}
            runningRoomIds={[roomApproval.id, roomRunning.id]}
            runningTasks={[waitingTask]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    // Default sections mode renders custom section "Core Team" and Pinned.
    expect(screen.getByText("Core Team")).toBeVisible();
    expect(
      screen.queryByTestId("sidebar-status-grouped-stream"),
    ).not.toBeInTheDocument();

    // Switch to Group by status via SidebarFilterSortMenu.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-view-mode-status"));

    const pinnedTop = screen.getByTestId("sidebar-global-pinned-section");
    expect(within(pinnedTop).getByText("Pinned Launch")).toBeVisible();
    expect(screen.getAllByRole("link", { name: "Pinned Launch" })).toHaveLength(
      1,
    );

    const stream = screen.getByTestId("sidebar-status-grouped-stream");
    expect(stream).toBeVisible();
    expect(screen.getByTestId("sidebar-status-view-chip")).toBeVisible();
    expect(within(stream).queryByText("Pinned Launch")).not.toBeInTheDocument();

    const needsAttention = within(stream).getByTestId(
      "status-bucket-needs-attention",
    );
    const inProgress = within(stream).getByTestId("status-bucket-in-progress");
    const done = within(stream).getByTestId("status-bucket-done");

    // roomApproval is BOTH running AND waiting approval -> lands ONLY in Needs attention.
    expect(within(needsAttention).getByText("Release Signoff")).toBeVisible();
    expect(
      within(inProgress).queryByText("Release Signoff"),
    ).not.toBeInTheDocument();
    expect(within(inProgress).getByText("Build Helper")).toBeVisible();
    expect(within(done).getByText("Sprint Retro")).toBeVisible();
    expect(
      screen.getAllByRole("link", { name: "Release Signoff" }),
    ).toHaveLength(1);

    // Switch back to Default sections via the chip reset button -> 100% lossless restoration.
    fireEvent.click(screen.getByTestId("sidebar-status-view-chip-reset"));
    expect(
      screen.queryByTestId("sidebar-status-grouped-stream"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Core Team")).toBeVisible();
    expect(screen.getByRole("link", { name: "Sprint Retro" })).toBeVisible();
  });

  it("opens lazy Customize sidebar sections popover, keeps active room visible when its section is hidden, resets defaults, and restores focus on Escape", async () => {
    const pinnedActive = makeRoom("room-pinned-active", "Active Launch", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const pinnedOther = makeRoom("room-pinned-other", "Other Pinned", {
      pinned_at: "2026-12-20T08:00:00Z",
    });
    const helperRoom = makeAgent("agent-helper", "Design Helper");

    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-vis"
            activeRoomId={pinnedActive.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[pinnedActive, pinnedOther, helperRoom]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    const trigger = screen.getByTestId("sidebar-filter-sort-trigger");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("sidebar-customize-sections-trigger"));

    const popover = await screen.findByTestId(
      "customize-sidebar-sections-popover",
    );
    expect(popover).toBeVisible();

    // Hide Pinned section (which contains the active open room).
    const pinnedSwitch = within(popover).getByTestId(
      "customize-section-toggle-pinned",
    );
    expect(pinnedSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(pinnedSwitch);
    expect(pinnedSwitch).toHaveAttribute("aria-checked", "false");

    // Non-active pinned room is hidden, but the active open room MUST stay visible!
    expect(
      screen.queryByRole("link", { name: "Other Pinned" }),
    ).not.toBeInTheDocument();
    const echo = screen.getByTestId("sidebar-active-room-echo");
    expect(
      within(echo).getByRole("link", { name: "Active Launch" }),
    ).toBeVisible();

    // Restore defaults brings back all hidden sections.
    fireEvent.click(within(popover).getByTestId("customize-sections-reset"));
    expect(screen.getByRole("link", { name: "Other Pinned" })).toBeVisible();
    expect(
      screen.queryByTestId("sidebar-active-room-echo"),
    ).not.toBeInTheDocument();

    // Escape closes the popover and restores focus to the filter/sort trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("customize-sidebar-sections-popover"),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("closes Customize popover and isolates preferences when switching tenants", async () => {
    const roomA = makeRoom("room-a", "Alpha Room", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const roomB = makeRoom("room-b", "Beta Room", {
      pinned_at: "2026-12-20T09:00:00Z",
    });

    const { rerender } = render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-tenant"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[roomA]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Tenant A",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-customize-sections-trigger"));
    const popover = await screen.findByTestId(
      "customize-sidebar-sections-popover",
    );
    fireEvent.click(
      within(popover).getByTestId("customize-section-toggle-pinned"),
    );
    expect(screen.queryByRole("link", { name: "Alpha Room" })).toBeNull();

    // Switching to Tenant B closes the popover and shows Tenant B's Pinned section unhidden.
    rerender(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-tenant"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[roomB]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-b",
              name: "Tenant B",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    expect(
      screen.queryByTestId("customize-sidebar-sections-popover"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Beta Room" })).toBeVisible();
  });

  it("renders a single calm CalmStatusDot signal on collapsed Agent rows and AnotherMeCard with zero animate-pulse or double badges", async () => {
    const runtime = createTestTeamHubRuntime();
    const anotherMe = makeAgent("room-another-me", "Another Me", {
      unread_message_count: 2,
    });
    const helperAgent = makeAgent("room-ops", "Ops Helper", {
      unread_message_count: 4,
    });
    const sideChats: TeamHubSideChatSummary[] = [
      {
        created_at: "2026-12-20T09:00:00Z",
        id: "sc-another-me-1",
        run_state: "running",
        side_chat_of_room_id: anotherMe.id,
        tenant_id: runtime.seed.tenant.id,
        title: "Daily briefing",
        unread_message_count: 3,
        updated_at: "2026-12-20T10:00:00Z",
      },
      {
        created_at: "2026-12-20T09:00:00Z",
        id: "sc-ops-1",
        run_state: "running",
        side_chat_of_room_id: helperAgent.id,
        tenant_id: runtime.seed.tenant.id,
        title: "Deploy check",
        unread_message_count: 1,
        updated_at: "2026-12-20T10:00:00Z",
      },
    ];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
      items: sideChats,
    }));

    const opsTask: TenantRunningTask = {
      assignee_agent_id: "actor-room-ops",
      assignee_name: "Ops Helper",
      origin_room_id: helperAgent.id,
      started_at: "2026-12-20T10:00:00Z",
      status: "running",
      task_id: "task-ops-1",
      title: "Run smoke checks",
      work_item_id: "wi-ops-1",
    };
    const anotherMeFailedRun: TenantFailedRoomRun = {
      agent_actor_id: "actor-room-another-me",
      agent_display_name: "Another Me",
      attempt_count: 1,
      event_ordinal: 1,
      failed_at: "2026-12-20T10:01:00Z",
      failure: {
        code: "rate_limited",
        detail: "Quota reached",
        runtime_type: "codex",
      },
      room_id: anotherMe.id,
      run_id: "run-fail-am",
    };

    const { container } = render(
      <Providers runtime={runtime}>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-calm"
            anotherMeRoomId={anotherMe.id}
            failedRoomIds={[anotherMe.id]}
            failedRoomsByRoomId={new Map([[anotherMe.id, anotherMeFailedRun]])}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[anotherMe, helperAgent]}
            runningRoomIds={[helperAgent.id]}
            runningTasks={[opsTask]}
            tenant={runtime.seed.tenant}
          />
        </MemoryRouter>
      </Providers>,
    );

    const opsToggle = await screen.findByTestId(
      `agent-side-chats-toggle-${helperAgent.id}`,
    );
    const amToggle = await screen.findByTestId("another-me-subitems-toggle");

    // Collapse both rows.
    fireEvent.click(opsToggle);
    fireEvent.click(amToggle);

    // Ops row has unread (4 + 1 = 5) AND running task -> single attention signal with count 5, zero duplicate badges!
    const opsSignal = screen.getByTestId(
      `side-chat-collapsed-signal-${helperAgent.id}`,
    );
    expect(opsSignal).toHaveAttribute("data-signal-tone", "attention");
    expect(opsSignal).toHaveTextContent("5");
    expect(opsToggle.getAttribute("aria-label")).toContain("5 unread messages");
    expect(opsToggle.getAttribute("aria-label")).toContain("Agent working");
    expect(opsToggle.getAttribute("title")).toContain("5 unread messages");
    const opsRow = container.querySelector(
      `[data-room-row="${helperAgent.id}"]`,
    )!;
    expect(
      within(opsRow as HTMLElement).queryByTestId("room-running-tasks-badge"),
    ).not.toBeInTheDocument();

    // AnotherMeCard has failedRun + unread (2 parent + 3 child = 5) + running child -> single error signal wins!
    const amSignal = screen.getByTestId("another-me-collapsed-signal");
    expect(amSignal).toHaveAttribute("data-signal-tone", "error");
    expect(amToggle.getAttribute("aria-label")).toContain("5 unread");
    expect(amToggle.getAttribute("aria-label")).toContain("1 needs attention");
    expect(amToggle.getAttribute("title")).toContain("5 unread");
    expect(screen.queryByTestId("room-failure-badge")).not.toBeInTheDocument();

    // Zero animate-pulse or animate-ping anywhere in the collapsed toggles.
    expect(opsToggle.innerHTML).not.toContain("animate-pulse");
    expect(opsToggle.innerHTML).not.toContain("animate-ping");
    expect(amToggle.innerHTML).not.toContain("animate-pulse");
    expect(amToggle.innerHTML).not.toContain("animate-ping");
  });

  it("shows Snoozed and Archived sections in status view mode even when hidden in Default sections mode", async () => {
    const activeRoom = makeRoom("room-active-1", "Active Room");
    const snoozedRoom = makeRoom("room-snoozed-1", "Quiet Snoozed");
    const archivedRoom = makeRoom("room-archived-1", "Old Archive", {
      archived_at: "2026-12-18T10:00:00Z",
    });

    const now = new Date();
    setRoomSnooze(
      "acct-snooze-status",
      snoozedRoom.id,
      new Date(now.getTime() + 3_600_000),
      now,
    );

    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-snooze-status"
            activeRoomId={activeRoom.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[activeRoom, snoozedRoom, archivedRoom]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    // Initially visible in Default sections mode.
    expect(screen.getByText(/1 snoozed/i)).toBeVisible();
    expect(screen.getByTestId("sidebar-archived-section")).toBeVisible();

    // Hide both Snoozed and Archived in Customize popover.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-customize-sections-trigger"));
    const popover = await screen.findByTestId(
      "customize-sidebar-sections-popover",
    );
    fireEvent.click(
      within(popover).getByTestId("customize-section-toggle-snoozed"),
    );
    fireEvent.click(
      within(popover).getByTestId("customize-section-toggle-archived"),
    );
    fireEvent.keyDown(window, { key: "Escape" });

    // Both hidden in Default sections mode.
    expect(screen.queryByText(/1 snoozed/i)).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("sidebar-archived-section"),
    ).not.toBeInTheDocument();

    // Switching to Group by status unblocks both Snoozed and full Archived sections.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-view-mode-status"));
    expect(screen.getByTestId("sidebar-status-grouped-stream")).toBeVisible();
    expect(screen.getByText(/1 snoozed/i)).toBeVisible();
    expect(screen.getByTestId("sidebar-archived-section")).toBeVisible();
  });

  it("ignores prototype-pollution keys in persisted storage without falsely enabling Restore defaults", async () => {
    localStorage.setItem(
      "lingerx:sidebar-stream:v1:acct-proto:tenant-a",
      '{"viewMode":"default","hiddenSectionIds":["__proto__","constructor","prototype"]}',
    );
    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-proto"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[makeRoom("room-clean", "Clean Room")]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-customize-sections-trigger"));
    const popover = await screen.findByTestId(
      "customize-sidebar-sections-popover",
    );
    expect(
      within(popover).getByTestId("customize-sections-reset"),
    ).toBeDisabled();
  });

  it("renders Chinese copy cleanly in zh-CN locale", async () => {
    await act(() => setLanguage("zh-CN"));
    const roomUnread = makeRoom("room-zh-1", "Ops", {
      unread_message_count: 2,
    });
    const roomIdle = makeRoom("room-zh-2", "Notes");

    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-zh"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[roomUnread, roomIdle]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-zh",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    expect(screen.getByTestId("sidebar-view-mode-default")).toHaveTextContent(
      "\u9ed8\u8ba4\u5206\u533a",
    );
    expect(screen.getByTestId("sidebar-view-mode-status")).toHaveTextContent(
      "\u6309\u72b6\u6001\u5206\u7ec4",
    );

    fireEvent.click(screen.getByTestId("sidebar-view-mode-status"));
    expect(
      screen.getByTestId("status-bucket-toggle-needs-attention"),
    ).toHaveTextContent("\u5f85\u6211\u5904\u7406");
    expect(screen.getByTestId("status-bucket-toggle-done")).toHaveTextContent(
      "\u5df2\u5b8c\u6210",
    );
  });
});
