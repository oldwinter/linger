import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  LIVE_CENTER_DESKTOP_HEADER_CLASS,
  LiveCenterErrorBoundary,
} from "./live-center-boundary";
import { LiveCenterPanel } from "./live-center-panel";

function LocationEcho() {
  const location = useLocation();
  return (
    <div data-testid="current-location">
      {location.pathname}
      {location.search}
    </div>
  );
}

describe("LiveCenterPanel", () => {
  it("renders cross-agent Orca status groups, expands inline detail without interrupting chat, and supports explicit Open chat jump", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const atlasActor = {
      display_name: "Atlas",
      id: "actor-atlas",
      kind: "agent" as const,
      tenant_id: tenantId,
    };

    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: codexActor,
        id: "room-codex",
        kind: "direct",
        latest_room_seq: 5,
        name: "Codex",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: atlasActor,
        id: "room-atlas",
        kind: "direct",
        latest_room_seq: 5,
        name: "Atlas",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    const workItems: TeamHubWorkItem[] = [
      {
        assignees: [
          {
            actor: codexActor,
            assigned_at: "2026-12-12T09:00:00Z",
            assigned_by: ownerActor,
          },
        ],
        created_at: "2026-12-12T09:00:00Z",
        created_by: ownerActor,
        description: "Verify migration script before staging deploy.",
        explicit_access_grants: [],
        external_links: [],
        id: "wi-live-1",
        kind: "task",
        number: 41,
        origin_room_id: "room-codex",
        origin_room_name: "Codex",
        priority: "high",
        referenced_actors: [],
        state: "in_progress",
        tenant_id: tenantId,
        title: "Verify staging migration",
        updated_at: "2026-12-12T11:30:00Z",
        updated_by: codexActor,
        version: 1,
      },
      {
        assignees: [
          {
            actor: atlasActor,
            assigned_at: "2026-12-12T09:00:00Z",
            assigned_by: ownerActor,
          },
        ],
        created_at: "2026-12-12T09:00:00Z",
        created_by: ownerActor,
        description: "Wait for partner webhook.",
        explicit_access_grants: [],
        external_links: [],
        id: "wi-wait-2",
        kind: "task",
        number: 42,
        origin_room_id: "room-atlas",
        origin_room_name: "Atlas",
        priority: "medium",
        referenced_actors: [],
        state: "waiting",
        tenant_id: tenantId,
        title: "Await webhook callback",
        updated_at: "2026-12-12T11:00:00Z",
        updated_by: atlasActor,
        version: 1,
        wait_reason: "Waiting for partner callback",
      },
      {
        assignees: [
          {
            actor: codexActor,
            assigned_at: "2026-12-12T09:00:00Z",
            assigned_by: ownerActor,
          },
        ],
        created_at: "2026-12-12T08:00:00Z",
        created_by: ownerActor,
        description: "Completed earlier today.",
        explicit_access_grants: [],
        external_links: [],
        id: "wi-closed-3",
        kind: "task",
        number: 40,
        origin_room_id: "room-codex",
        origin_room_name: "Codex",
        priority: "medium",
        referenced_actors: [],
        resolution: "completed",
        state: "resolved",
        tenant_id: tenantId,
        title: "Shipped release notes",
        updated_at: "2026-12-12T08:30:00Z",
        updated_by: codexActor,
        version: 2,
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: workItems,
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}", ({ params }) => {
        return workItems.find((item) => item.id === params.workItemId)!;
      })
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor }, { actor: atlasActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const onNavigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/room-active/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <LiveCenterPanel
                      activeRoomId="room-active"
                      currentActorId={ownerActor.id}
                      failedRoomIds={[]}
                      mode="sidebar"
                      onNavigate={onNavigate}
                      rooms={rooms}
                      runningRoomIds={[]}
                      tenantId={tenantId}
                    />
                    <LocationEcho />
                  </>
                }
                path="*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Cross-agent work items render under their status groups; Closed starts collapsed.
    expect(await screen.findByText("Verify staging migration")).toBeVisible();
    expect(screen.getByText("Await webhook callback")).toBeVisible();
    expect(screen.queryByText("Shipped release notes")).toBeNull();

    // Handoff briefs are on-demand and stay local to the Activity Center.
    fireEvent.click(screen.getByTestId("live-center-handoff-button"));
    expect(await screen.findByTestId("handoff-brief-panel")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Choose a start time"), {
      target: { value: "2026-12-12T00:00" },
    });
    fireEvent.click(screen.getByTestId("handoff-brief-generate"));
    const handoffGoals = await screen.findByTestId("handoff-brief-goals");
    expect(handoffGoals).toBeVisible();
    const handoffAttempt = screen.getByTestId(
      "handoff-attempt-work-item:wi-live-1",
    );
    expect(handoffAttempt).toBeVisible();
    fireEvent.click(
      within(handoffAttempt).getByRole("button", { name: /^Mark seen:/ }),
    );
    expect(within(handoffAttempt).getByText("Seen")).toBeVisible();
    fireEvent.click(
      within(handoffAttempt).getByRole("button", { name: /Snooze/ }),
    );
    expect(screen.getByText("Snoozed 1")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Close handoff brief" }),
    );

    // Expand Closed group reveals historical item.
    const closedSection = screen.getByTestId("live-center-group-closed");
    fireEvent.click(
      within(closedSection).getByRole("button", { name: /Closed/ }),
    );
    expect(screen.getByText("Shipped release notes")).toBeVisible();

    // Filter popover filters by Agent ("Atlas") and restores on Clear.
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const filterPopover = screen.getByTestId("live-center-filter-popover");
    fireEvent.click(
      within(filterPopover).getByRole("button", { name: /Atlas/ }),
    );
    expect(screen.getByText("Await webhook callback")).toBeVisible();
    expect(screen.queryByText("Verify staging migration")).toBeNull();
    fireEvent.click(
      within(filterPopover).getByRole("button", { name: "Clear filters" }),
    );
    expect(screen.getByText("Verify staging migration")).toBeVisible();

    // Clicking a Work Item row opens the floating interactive popover WITHOUT navigating away from the active chat,
    // while keeping the left Live Center feed visible for seamless switching!
    fireEvent.click(screen.getByText("Verify staging migration"));
    const popoverPanel = await screen.findByTestId("activity-popover-panel");
    expect(popoverPanel).toBeVisible();
    expect(screen.getByTestId("live-center-feed")).toBeVisible();
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${tenantId}/rooms/room-active/chat`,
    );
    expect(onNavigate).not.toHaveBeenCalled();

    // Closing the popover keeps current chat unchanged.
    fireEvent.click(within(popoverPanel).getByTestId("activity-popover-close"));
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${tenantId}/rooms/room-active/chat`,
    );

    // Explicitly clicking Open in chat inside the popover jumps to that item's room.
    fireEvent.click(screen.getByText("Verify staging migration"));
    const reopenedPopover = await screen.findByTestId("activity-popover-panel");
    fireEvent.click(
      within(reopenedPopover).getByTestId("activity-popover-open-chat"),
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${tenantId}/rooms/room-codex/chat`,
    );
  });

  it("renders cross-agent Automations & Up Next in Schedule view and supports Start, Dismiss, and zh-CN localization", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: codexActor,
        id: "room-codex",
        kind: "direct",
        latest_room_seq: 5,
        name: "Codex",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    const dismissed: string[] = [];
    const promoted: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor, created_by: ownerActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [
          {
            cadence: { kind: "daily", time_of_day: "09:00" },
            created_at: "2026-12-01T00:00:00Z",
            created_by_actor_id: ownerActor.id,
            enabled: true,
            id: "rt-1",
            instruction: "Summarize PR status",
            name: "Morning PR digest",
            next_run_at: "2026-12-13T09:00:00Z",
            revision: 1,
            room_id: "room-codex",
            tenant_id: tenantId,
            timezone: "UTC",
            updated_at: "2026-12-12T00:00:00Z",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_minutes: 60,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [
            {
              created_at: "2026-12-12T10:00:00Z",
              id: "sug-1",
              status: "open",
              summary: "Two failing checks on PR #891 need triage.",
              title: "Triage flaky E2E test",
            },
            {
              created_at: "2026-12-12T10:05:00Z",
              id: "sug-2",
              status: "open",
              summary: "Unused dependency warning.",
              title: "Prune unused package",
            },
          ],
          page: { has_more: false },
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
        ({ params }) => {
          dismissed.push(params.suggestionId!);
          return { status: "dismissed" };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        ({ params }) => {
          promoted.push(params.suggestionId!);
          return { work_item_id: "wi-promoted-1" };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(screen.getByTestId("live-center-filter-view-schedule"));

    expect(await screen.findByText("Morning PR digest")).toBeVisible();
    expect(await screen.findByText("Triage flaky E2E test")).toBeVisible();

    const suggestionCard = screen.getByTestId("live-center-suggestion-sug-2");
    fireEvent.click(
      within(suggestionCard).getByRole("button", { name: /Dismiss/ }),
    );
    await waitFor(() => expect(dismissed).toEqual(["sug-2"]));

    const promoteCard = screen.getByTestId("live-center-suggestion-sug-1");
    fireEvent.click(within(promoteCard).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(promoted).toEqual(["sug-1"]));

    try {
      await setLanguage("zh-CN");
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <LiveCenterPanel
                currentActorId={ownerActor.id}
                failedRoomIds={[]}
                mode="sidebar"
                rooms={rooms}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(screen.getByText(zhCN.actionCenter.title)).toBeVisible();
      expect(screen.getByText(zhCN.actionCenter.viewSchedule)).toBeVisible();
      expect(
        screen.getByText(zhCN.actionCenter.automationsSectionTitle),
      ).toBeVisible();
    } finally {
      await setLanguage("en");
    }
  });

  it("clears the search query on Escape and survives Go null routine cadences without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-12T08:00:00Z",
        created_by: ownerActor,
        description: "",
        direct_peer: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent",
          tenant_id: tenantId,
        },
        direct_peer_active: true,
        id: "room-codex",
        kind: "direct",
        latest_room_seq: 1,
        name: "Codex",
        read_through_room_seq: 1,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [
          {
            cadence: null,
            created_at: "2026-12-12T08:00:00Z",
            created_by_actor_id: ownerActor.id,
            enabled: true,
            id: "routine-null-cadence",
            instruction: "Watch Gmail inbox",
            listener: { app: "gmail" },
            name: "Gmail listener",
            revision: 1,
            room_id: "room-codex",
            updated_at: "2026-12-12T08:00:00Z",
          },
          {
            cadence: { kind: "" },
            created_at: "2026-12-12T08:00:00Z",
            created_by_actor_id: ownerActor.id,
            enabled: false,
            id: "routine-empty-cadence",
            instruction: "Empty cadence kind",
            name: "Empty cadence",
            revision: 1,
            room_id: "room-codex",
            updated_at: "2026-12-12T08:00:00Z",
          },
        ],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const searchInput =
      screen.getByTestId<HTMLInputElement>("live-center-search");
    fireEvent.change(searchInput, { target: { value: "staging" } });
    expect(searchInput.value).toBe("staging");
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(screen.getByTestId("live-center-filter-view-schedule"));
    expect(
      await screen.findByTestId("live-center-automations-section"),
    ).toBeVisible();
  });

  it("renders a local recovery fallback inside the 2nd sidebar when a child throws", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    function Boom(): never {
      throw new Error("boom");
    }
    try {
      render(
        <LiveCenterErrorBoundary desktopHeader resetKey="tenant-1:1">
          <Boom />
        </LiveCenterErrorBoundary>,
      );
      expect(screen.getByTestId("live-center-error-fallback")).toBeVisible();
      expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("gates Look Around write actions in Up Next to Agents owned by the signed-in user so colleague Agents never trigger 403", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const colleagueActor = {
      display_name: "Bob",
      id: "actor-colleague-bob",
      kind: "human" as const,
      tenant_id: tenantId,
    };
    const ownAgent = {
      display_name: "My Codex",
      id: "actor-agent-mine",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const colleagueAgent = {
      display_name: "Bob Ops Bot",
      id: "actor-agent-bob",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: ownAgent,
        id: "room-mine",
        kind: "direct",
        latest_room_seq: 1,
        name: "My Codex",
        read_through_room_seq: 1,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: colleagueActor,
        direct_peer: colleagueAgent,
        id: "room-bob",
        kind: "direct",
        latest_room_seq: 1,
        name: "Bob Ops Bot",
        read_through_room_seq: 1,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    const runTargets: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          { actor: ownAgent, created_by: ownerActor },
          { actor: colleagueAgent, created_by: colleagueActor },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_hours: 4,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ params }) => ({
          items:
            params.agentId === ownAgent.id
              ? [
                  {
                    created_at: "2026-12-12T10:00:00Z",
                    id: "sug-mine",
                    status: "open",
                    summary: "Owned suggestion",
                    title: "Owner actionable item",
                  },
                ]
              : [
                  {
                    created_at: "2026-12-12T10:05:00Z",
                    id: "sug-colleague",
                    status: "open",
                    summary: "Colleague workspace suggestion",
                    title: "Colleague read-only item",
                  },
                ],
          page: { has_more: false },
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
        ({ params }) => {
          runTargets.push(params.agentId!);
          if (params.agentId === colleagueAgent.id) {
            return new Response(null, { status: 403 });
          }
          return { status: "queued" };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(screen.getByTestId("live-center-filter-view-schedule"));

    const ownCard = await screen.findByTestId(
      "live-center-suggestion-sug-mine",
    );
    const colleagueCard = await screen.findByTestId(
      "live-center-suggestion-sug-colleague",
    );

    // Own Agent suggestion exposes Start & Dismiss; colleague Agent suggestion is strictly read-only.
    expect(
      within(ownCard).getByRole("button", { name: "Start" }),
    ).toBeVisible();
    expect(
      within(ownCard).getByRole("button", { name: /Dismiss/ }),
    ).toBeVisible();
    expect(
      within(colleagueCard).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
    expect(
      within(colleagueCard).queryByRole("button", { name: /Dismiss/ }),
    ).not.toBeInTheDocument();

    // Clicking Look now triggers a sweep ONLY for the owned Agent, never the colleague's Agent.
    fireEvent.click(await screen.findByRole("button", { name: "Look now" }));
    await waitFor(() => expect(runTargets).toEqual([ownAgent.id]));

    // Filtering specifically to the colleague-owned Agent hides Look now completely.
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const popover = screen.getByTestId("live-center-filter-popover");
    fireEvent.click(
      within(popover).getByRole("button", { name: /Bob Ops Bot/ }),
    );
    expect(
      screen.queryByRole("button", { name: "Look now" }),
    ).not.toBeInTheDocument();
    expect(
      within(
        screen.getByTestId("live-center-suggestion-sug-colleague"),
      ).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
  });

  it("preserves decision message_id and rewrites thread rooms when jumping from standalone decision detail", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        id: "room-parent",
        kind: "room",
        latest_room_seq: 5,
        name: "Release Ops",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        id: "room-thread-deploy",
        kind: "thread",
        latest_room_seq: 3,
        name: "Deploy thread",
        parent_room_id: "room-parent",
        read_through_room_seq: 3,
        root_message_id: "msg-root-deploy",
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor, created_by: ownerActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              actions: [{ id: "approve", label: "Approve", style: "primary" }],
              decision_id: "dec-thread-1",
              decision_owner: ownerActor,
              kind: "decision_requested",
              requester: codexActor,
              status: "pending",
              summary: "Proceed with staging rollout?",
              title: "Approve staging rollout",
            },
            created_at: "2026-12-12T11:00:00Z",
            decision_id: "dec-thread-1",
            message_id: "msg-dec-9",
            room_id: "room-thread-deploy",
            room_kind: "thread",
            room_name: "Deploy thread",
            snoozed: false,
          },
        ],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/room-parent/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <LiveCenterPanel
                      activeRoomId="room-parent"
                      currentActorId={ownerActor.id}
                      failedRoomIds={[]}
                      mode="sidebar"
                      rooms={rooms}
                      runningRoomIds={[]}
                      tenantId={tenantId}
                    />
                    <LocationEcho />
                  </>
                }
                path="*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const decisionCard = await screen.findByTestId(
      "live-center-decision-dec-thread-1",
    );
    // Open standalone decision popover, then explicitly jump to room.
    fireEvent.click(within(decisionCard).getByText("Deploy thread"));
    const decisionPopover = await screen.findByTestId("activity-popover-panel");
    fireEvent.click(
      within(decisionPopover).getByTestId("activity-popover-open-chat"),
    );
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${tenantId}/rooms/room-parent/chat?thread=msg-root-deploy&message=msg-dec-9`,
    );
  });

  it("renders the unified filtered empty state with Clear filters on Schedule view when search or agent filter has zero matches (#1654)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const atlasActor = {
      display_name: "Atlas",
      id: "actor-atlas",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: codexActor,
        id: "room-codex",
        kind: "direct",
        latest_room_seq: 5,
        name: "Codex",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: atlasActor,
        id: "room-atlas",
        kind: "direct",
        latest_room_seq: 5,
        name: "Atlas",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          { actor: codexActor, created_by: ownerActor },
          { actor: atlasActor, created_by: ownerActor },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [
          {
            cadence: { kind: "daily", time_of_day: "09:00" },
            created_at: "2026-12-01T00:00:00Z",
            created_by_actor_id: ownerActor.id,
            enabled: true,
            id: "rt-digest",
            instruction: "Summarize daily PR status",
            name: "Morning PR digest",
            next_run_at: "2026-12-13T09:00:00Z",
            revision: 1,
            room_id: "room-codex",
            tenant_id: tenantId,
            timezone: "UTC",
            updated_at: "2026-12-12T00:00:00Z",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        interval_minutes: 60,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        ({ params }) => ({
          items:
            params.agentId === codexActor.id
              ? [
                  {
                    created_at: "2026-12-12T10:00:00Z",
                    id: "sug-ci",
                    status: "open",
                    summary: "Check flaky CI lane",
                    title: "Triage flaky CI",
                  },
                ]
              : [],
          page: { has_more: false },
        }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(screen.getByTestId("live-center-filter-view-schedule"));
    expect(await screen.findByText("Morning PR digest")).toBeVisible();
    expect(await screen.findByText("Triage flaky CI")).toBeVisible();

    // Non-matching search shows the unified filtered empty state instead of zero-data copy.
    const searchInput =
      screen.getByTestId<HTMLInputElement>("live-center-search");
    fireEvent.change(searchInput, { target: { value: "zzz-no-match" } });

    expect(await screen.findByText("No matching activity")).toBeVisible();
    expect(
      screen.getByText("Try clearing a filter or searching with another term."),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "Scheduled Automations and active waits across your Agents will appear here.",
      ),
    ).toBeNull();
    expect(
      screen.queryByText("No proactive suggestions right now."),
    ).toBeNull();

    // Clicking Clear filters restores both sections.
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(searchInput.value).toBe("");
    expect(await screen.findByText("Morning PR digest")).toBeVisible();
    expect(await screen.findByText("Triage flaky CI")).toBeVisible();

    // Matching only an automation hides the empty Up Next zero-data copy.
    fireEvent.change(searchInput, { target: { value: "Morning PR" } });
    expect(screen.getByText("Morning PR digest")).toBeVisible();
    expect(
      screen.queryByText("No proactive suggestions right now."),
    ).toBeNull();
    expect(screen.queryByText("No matching activity")).toBeNull();

    // Filtering by an agent with zero schedules/suggestions shows the same empty state.
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(
      within(screen.getByTestId("live-center-filter-popover")).getByRole(
        "button",
        { name: /Atlas/ },
      ),
    );
    expect(await screen.findByText("No matching activity")).toBeVisible();
    expect(
      within(screen.getByTestId("live-center-feed")).getByRole("button", {
        name: "Clear filters",
      }),
    ).toBeVisible();
  });

  it("omits contradictory Action Home calm banners above failed runs and avoids stacked empty states (#1716)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const rooms: TeamHubRoomListItem[] = [
      {
        created_at: "2026-12-01T00:00:00Z",
        created_by: ownerActor,
        direct_peer: codexActor,
        id: "room-codex",
        kind: "direct",
        latest_room_seq: 5,
        name: "Codex",
        read_through_room_seq: 5,
        tenant_id: tenantId,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor, created_by: ownerActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const failedRoomsByRoomId = new Map([
      [
        "room-codex",
        {
          agent_actor_id: codexActor.id,
          agent_display_name: "Codex",
          attempt_count: 1,
          error_message: "Runner exited unexpectedly",
          event_ordinal: 1,
          failed_at: "2026-12-12T11:55:00Z",
          room_id: "room-codex",
          run_id: "run-failed-1",
        },
      ],
    ]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={["room-codex"]}
              failedRoomsByRoomId={failedRoomsByRoomId}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. With active failed runs and 0 Action Home items, never render a calm banner
    //    above Needs you in either All or Needs you tabs.
    expect(
      await screen.findByTestId("live-center-group-needs-you"),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        document.querySelector('[data-action-home-state="calm"]'),
      ).toBeNull(),
    );
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();

    fireEvent.click(screen.getByTestId("live-center-tab-needs-you"));
    expect(screen.getByTestId("live-center-group-needs-you")).toBeVisible();
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();

    // 2. When both Action Home and Live Center are empty, show only one coherent
    //    empty state instead of stacking a calm banner above LiveCenterEmptyState.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={rooms}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findAllByTestId("live-center-empty-state"),
    ).toHaveLength(1);
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    expect(screen.queryByTestId("action-home-calm-empty")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();

    fireEvent.click(screen.getByTestId("live-center-tab-all"));
    expect(screen.getAllByTestId("live-center-empty-state")).toHaveLength(1);
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();
  });

  it("keeps 3 clean underline tabs in both modes and exposes Unreads and Schedule inside the Filter popover in Engineering Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <InterfaceContext
              value={
                { simple: true } as Parameters<
                  typeof InterfaceContext.Provider
                >[0]["value"]
              }
            >
              <LiveCenterPanel
                currentActorId={ownerActor.id}
                failedRoomIds={[]}
                mode="sidebar"
                rooms={[]}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const everydayTabs = await screen.findAllByRole("tab");
    expect(everydayTabs).toHaveLength(3);
    expect(screen.getByTestId("live-center-tab-needs-you")).toBeVisible();
    expect(screen.getByTestId("live-center-tab-live")).toBeVisible();
    expect(screen.getByTestId("live-center-tab-all")).toBeVisible();
    expect(screen.queryByTestId("live-center-tab-unreads")).toBeNull();
    expect(screen.queryByTestId("live-center-tab-schedule")).toBeNull();
    expect(screen.queryByTestId("live-center-live-panels-dock")).toBeNull();

    // Calm Inbox Zero empty state renders solar greeting + 24px avatar with zero clutter buttons.
    const emptyState = await screen.findByTestId("live-center-empty-state");
    expect(emptyState).toHaveAttribute("data-inbox-zero", "quiet");
    expect(within(emptyState).queryAllByRole("button")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    expect(screen.queryByTestId("live-center-filter-view-unreads")).toBeNull();
    expect(screen.queryByTestId("live-center-filter-view-schedule")).toBeNull();
    fireEvent.click(screen.getByTestId("live-center-filter-button"));

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <InterfaceContext
              value={
                { simple: false } as Parameters<
                  typeof InterfaceContext.Provider
                >[0]["value"]
              }
            >
              <LiveCenterPanel
                currentActorId={ownerActor.id}
                failedRoomIds={[]}
                mode="sidebar"
                rooms={[]}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findAllByRole("tab")).toHaveLength(3);
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    expect(screen.getByTestId("live-center-filter-view-unreads")).toBeVisible();
    expect(
      screen.getByTestId("live-center-filter-view-schedule"),
    ).toBeVisible();
    // LivePanelsDock remains hidden unless tear-off-pinned-cards experimental flag is enabled.
    expect(screen.queryByTestId("live-center-live-panels-dock")).toBeNull();
  });

  it("preserves the desktop sidebar header safe-area slot when Handoff Brief is open and keeps overlay mode compact (#2437)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-26T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              onCollapse={vi.fn()}
              rooms={[]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const panel = await screen.findByTestId("live-center-panel");
    const headerBefore = panel.querySelector(
      ".room-secondary-navigation-header",
    );
    expect(headerBefore).not.toBeNull();
    expect(headerBefore?.className).toBe(LIVE_CENTER_DESKTOP_HEADER_CLASS);
    expect(
      headerBefore?.querySelector("[data-chat-list-toggle-slot]"),
    ).toHaveAttribute("data-desktop-no-drag");

    // Open Handoff Brief in desktop sidebar mode: the desktop safe-area header
    // and its toggle slot MUST stay mounted directly before HandoffBriefPanel.
    fireEvent.click(screen.getByTestId("live-center-handoff-button"));
    const handoffPanel = await screen.findByTestId("handoff-brief-panel");
    expect(handoffPanel).toBeVisible();

    const headerDuringHandoff = panel.querySelector(
      ".room-secondary-navigation-header",
    );
    expect(headerDuringHandoff).not.toBeNull();
    expect(headerDuringHandoff?.className).toBe(
      LIVE_CENTER_DESKTOP_HEADER_CLASS,
    );
    expect(
      headerDuringHandoff?.querySelector("[data-chat-list-toggle-slot]"),
    ).toHaveAttribute("data-desktop-no-drag");
    expect(
      headerDuringHandoff!.compareDocumentPosition(handoffPanel) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByTestId("live-center-filter-button")).toBeNull();

    // Closing Handoff Brief restores the Live Center toolbar in the header.
    fireEvent.click(
      screen.getByRole("button", { name: "Close handoff brief" }),
    );
    expect(
      await screen.findByTestId("live-center-filter-button"),
    ).toBeVisible();

    // Overlay mode (mobile / narrow sheet) stays compact without a desktop safe-area bar.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="overlay"
              onClose={vi.fn()}
              onCollapse={vi.fn()}
              rooms={[]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-center-handoff-button"));
    expect(await screen.findByTestId("handoff-brief-panel")).toBeVisible();
    const overlayPanel = screen.getByTestId("live-center-panel");
    expect(
      overlayPanel.querySelector(".room-secondary-navigation-header"),
    ).toBeNull();
    expect(
      overlayPanel.querySelector("[data-chat-list-toggle-slot]"),
    ).toBeNull();
  });

  it("omits the quiet Inbox Zero greeting on Live view while Needs you still has pending items", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;
    const room: TeamHubRoomListItem = {
      created_at: "2026-12-01T00:00:00Z",
      created_by: ownerActor,
      id: "room-needs-you",
      kind: "room",
      latest_room_seq: 2,
      name: "Release Ops",
      read_through_room_seq: 2,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T10:00:00Z",
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              actions: [{ id: "approve", label: "Approve", style: "primary" }],
              decision_id: "dec-pending-live",
              decision_owner: ownerActor,
              kind: "decision_requested",
              requester: {
                display_name: "Codex",
                id: "actor-codex",
                kind: "agent" as const,
                tenant_id: tenantId,
              },
              status: "pending",
              summary: "Approve staging deploy?",
              title: "Approve staging deploy",
            },
            created_at: "2026-12-12T11:00:00Z",
            decision_id: "dec-pending-live",
            message_id: "msg-dec-live",
            room_id: room.id,
            room_kind: "room",
            room_name: room.name,
            snoozed: false,
          },
        ],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("live-center-decision-dec-pending-live"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("live-center-tab-live"));
    const emptyState = await screen.findByTestId("live-center-empty-state");
    expect(emptyState).not.toHaveAttribute("data-inbox-zero", "quiet");
    expect(within(emptyState).getByText("No active runs")).toBeVisible();
    expect(
      within(emptyState).getByText(
        "Live Agent runs across your Rooms will appear here while they work.",
      ),
    ).toBeVisible();
    expect(
      within(emptyState).queryByText(/Nothing waiting on you/i),
    ).toBeNull();
  });

  it("keeps the tablist keyboard-reachable via roving tabIndex=0 when Unreads or Schedule view is active", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActor = runtime.seed.identity.actors[0]!;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("live-center-tab-all");

    for (const viewId of ["unreads", "schedule"] as const) {
      fireEvent.click(screen.getByTestId("live-center-filter-button"));
      fireEvent.click(screen.getByTestId(`live-center-filter-view-${viewId}`));

      const tabs = within(
        screen.getByRole("tablist", { name: "Inbox sections" }),
      ).getAllByRole("tab");
      expect(tabs).toHaveLength(3);
      for (const tab of tabs) {
        expect(tab).toHaveAttribute("aria-selected", "false");
      }
      expect(tabs[0]).toHaveAttribute("tabindex", "0");
      expect(tabs[1]).toHaveAttribute("tabindex", "-1");
      expect(tabs[2]).toHaveAttribute("tabindex", "-1");

      tabs[0]!.focus();
      fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
      expect(tabs[1]).toHaveFocus();
      expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    }
  });
});
