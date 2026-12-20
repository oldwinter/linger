import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  ComposerTools,
  Invitation,
  ModeCommands,
  RecentChats,
} from "@/features/rooms/interface-mode/mode-controls";
import { useInterfacePreferences } from "@/features/rooms/interface-mode/use-interface-preferences";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { AgentCreateMenu } from "@/features/rooms/agent-create-menu";
import { SidebarFilterSortMenu } from "@/features/rooms/sidebar-organization/sidebar-sort-menu";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { CrewOverview } from "./crew-model";
import { CrewMyRulesSection } from "./crew-my-rules-section";
import {
  CrewOrganizerDialog,
  type CrewOrganizerIntent,
} from "./crew-organizer-dialog";
import { CrewProactiveCard } from "./crew-proactive-card";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function makeSharedOverview(
  overrides: Partial<CrewOverview> = {},
): CrewOverview {
  return {
    active_suggestion: {
      base_crew_version: 2,
      bottlenecks: [],
      created_at: "2026-12-13T08:00:00Z",
      evidence_items: [],
      expires_at: FUTURE_ISO,
      facts: [
        {
          basis: "observed_fact",
          evidence_ids: ["ev-1"],
          statement: "3 of 4 weekly issues had manual transfers.",
        },
      ],
      headline: "Let Mina wrap up the weekly newsletter.",
      id: "csug-shared-1",
      matter_key: "scenario:weekly_newsletter",
      operations: [
        {
          after_summary: "Coordinate weekly issue",
          before_summary: "Waits for forwarded notes",
          evidence_ids: ["ev-1"],
          impact_scope: "Applies only to Weekly Newsletter tasks",
          kind: "set_scenario_role",
          operation_id: "op-role-mina",
          payload: {
            handoff_mode: "ask_user_first",
            responsibility: "Coordinate weekly issue",
            role_kind: "coordinator",
            scenario_key: "weekly_newsletter",
            scenario_name: "Weekly Newsletter",
            template_kind: "expert_panel",
          },
          selectable: true,
          target_actor_id: "actor-mina",
          target_kind: "helper",
          target_label: "Mina",
          template_lens: "expert_panel",
        },
      ],
      origin: "proactive",
      out_of_scope_followups: [],
      recommended_template: "expert_panel",
      stale: false,
      status: "proposed",
      summary: "Both helpers are already active and keep their own chats.",
      template_lens: "expert_panel",
      unchanged_guarantees: [{ code: "history_preserved" }],
      verdict: "propose",
    },
    another_me_room_id: "room-am",
    availability: { status: "ready" },
    crew_state_version: 2,
    groups: [],
    helpers: [
      {
        actor_id: "actor-mina",
        description: "Writing helper",
        display_name: "Mina",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [],
    templates: [],
    ...overrides,
  };
}

function SharedEntryHarness({
  runtime,
  tenantId,
}: {
  readonly runtime: TeamHubRuntime;
  readonly tenantId: string;
}) {
  const [intent, setIntent] = useState<CrewOrganizerIntent | null>(null);
  return (
    <TeamHubRuntimeProvider runtime={runtime}>
      <div>
        <SidebarFilterSortMenu
          counts={{ mentions: 0, running: 0, unread: 2 }}
          filterMode="all"
          onChangeFilterMode={vi.fn()}
          onChangeSortMode={vi.fn()}
          sortMode="default"
        />
        <AgentCreateMenu
          onCreateAgent={vi.fn()}
          onCreateRoom={vi.fn()}
          onCreateSection={vi.fn()}
          onOrganizeCrew={() => setIntent({ entry: "manual" })}
        />
        <CrewProactiveCard
          accountId="acct-1"
          activeRoomId="room-am"
          anotherMeRoomId="room-am"
          isDirectRoom
          onOpenOrganizer={(next) => setIntent(next)}
          tenantId={tenantId}
        />
        {intent ? (
          <CrewOrganizerDialog
            accountId="acct-1"
            anotherMeActorId="actor-am"
            intent={intent}
            onClose={() => setIntent(null)}
            tenantId={tenantId}
          />
        ) : null}
      </div>
    </TeamHubRuntimeProvider>
  );
}

describe("Crew shared entry & My Rules integration", () => {
  it("opens the exact same suggestion from both SidebarSortMenu and Another Me proactive card, and updates shared cache on snooze", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let overview = makeSharedOverview();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/crew/overview", () => {
      return overview;
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/action",
      () => {
        overview = {
          ...overview,
          active_suggestion: {
            ...overview.active_suggestion!,
            status: "snoozed",
          },
          preferences: {
            ...overview.preferences,
            snoozed_until: FUTURE_ISO,
          },
        };
        return {
          preferences: overview.preferences,
          suggestion: overview.active_suggestion,
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SharedEntryHarness runtime={runtime} tenantId={tenantId} />
      </QueryClientProvider>,
    );

    // Proactive card loads shared suggestion csug-shared-1.
    const card = await screen.findByTestId("crew-proactive-card");
    expect(card).toHaveAttribute("data-crew-suggestion-id", "csug-shared-1");

    // Manual entry via sidebar + (AgentCreateMenu) coexists with #1008 filter/sort options and opens the exact same suggestion.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    expect(
      screen.getByRole("menuitemradio", { name: /Unread/i }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(await screen.findByTestId("sidebar-organize-crew-item"));
    expect(
      await screen.findByTestId("crew-organizer-dialog"),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("Assign Mina in “Weekly Newsletter”").length,
    ).toBeGreaterThanOrEqual(2);

    // Close and open via proactive card -> still the same suggestion, then snooze hides card.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByTestId("crew-proactive-open"));
    expect(
      await screen.findByTestId("crew-organizer-dialog"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));

    await waitFor(() => {
      expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    });
  });

  it("toggles proactive preference in Settings > My Rules and reports errors without faking success", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let enabled = true;
    let failNext = true;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/crew/overview", () =>
      makeSharedOverview({
        preferences: {
          declined_matter_keys: [],
          preferred_templates: [],
          proactive_enabled: enabled,
          updated_at: "2026-12-13T08:00:00Z",
        },
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/crew/preferences",
      (req) => {
        if (failNext) {
          failNext = false;
          return teamHubErrorResponse(503, "CREW_RUNTIME_UNAVAILABLE", "Busy");
        }
        const body = req.body as { proactive_enabled?: boolean };
        enabled = body.proactive_enabled ?? enabled;
        return {
          declined_matter_keys: [],
          preferred_templates: [],
          proactive_enabled: enabled,
          updated_at: "2026-12-13T08:05:00Z",
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CrewMyRulesSection accountId="acct-1" tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId("my-rules-crew-toggle");
    await waitFor(() => {
      expect(toggle).toBeEnabled();
    });
    expect(toggle).toHaveTextContent("Pause suggestions");

    // Failed PATCH shows error and does NOT fake toggled state.
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update crew suggestion preference",
    );
    expect(toggle).toHaveTextContent("Pause suggestions");

    // Retry succeeds and updates state cleanly.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toHaveTextContent("Turn on suggestions");
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Proactive crew suggestions are off.",
    );
  });

  it("coexists with My Helpers grouping, archived helpers, search, and Simple/Expert mode entries", () => {
    const onChangeHelperGrouping = vi.fn();
    const onOrganizeCrew = vi.fn();
    const onCreateHelper = vi.fn();
    const onOpenArchivedHelpers = vi.fn();
    const onSearch = vi.fn();
    const onCloseCommands = vi.fn();

    const baseRoom = {
      created_at: "2026-12-13T08:00:00Z",
      created_by: {
        display_name: "Owner",
        id: "actor-owner",
        kind: "human" as const,
        tenant_id: "tenant-1",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      tenant_id: "tenant-1",
      unread_mention_count: 0,
      unread_message_count: 0,
    };

    const sampleRooms: TeamHubRoomListItem[] = [
      {
        ...baseRoom,
        direct_peer: {
          display_name: "Mina",
          id: "actor-mina",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        id: "room-active",
        kind: "direct",
        name: "Mina",
        updated_at: "2026-12-13T09:00:00Z",
      },
      {
        ...baseRoom,
        direct_peer: {
          display_name: "Archived Helper",
          id: "actor-old",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        direct_peer_archived: true,
        id: "room-archived-peer",
        kind: "direct",
        name: "Archived Helper",
        updated_at: "2026-12-13T09:05:00Z",
      },
      {
        ...baseRoom,
        archived_at: "2026-12-13T08:30:00Z",
        id: "room-archived-group",
        kind: "room",
        name: "Archived Group",
        updated_at: "2026-12-13T09:06:00Z",
      },
    ];

    function CoexistenceHarness() {
      const preferences = useInterfacePreferences("acct-coexist");
      return (
        <MemoryRouter>
          <InterfaceContext
            value={{
              ...preferences,
              ComposerTools,
              Invitation,
              archivedHelpersCount: 2,
              busy: false,
              createHelper: onCreateHelper,
              createRoom: vi.fn(),
              direct: true,
              inChat: true,
              openActions: vi.fn(),
              openArchivedHelpers: onOpenArchivedHelpers,
              openCrewOrganizer: onOrganizeCrew,
              openSearch: onSearch,
              openSettings: vi.fn(),
              pending: 0,
              rooms: sampleRooms,
            }}
          >
            <SidebarFilterSortMenu
              counts={{ mentions: 1, running: 1, unread: 2 }}
              filterMode="all"
              helperGrouping="default"
              onChangeFilterMode={vi.fn()}
              onChangeHelperGrouping={onChangeHelperGrouping}
              onChangeSortMode={vi.fn()}
              sortMode="default"
            />
            <AgentCreateMenu
              onCreateAgent={vi.fn()}
              onCreateRoom={vi.fn()}
              onCreateSection={vi.fn()}
              onOrganizeCrew={() => onOrganizeCrew({ entry: "manual" })}
            />
            <RecentChats
              activity={
                {
                  failedRoomIds: [],
                  runningRoomIds: [],
                  runningTasksByRoom: new Map(),
                } as never
              }
              onActions={vi.fn()}
              onSearch={onSearch}
              pending={0}
              rooms={sampleRooms}
              tenantId="tenant-1"
            />
            <ModeCommands close={onCloseCommands} query="" />
          </InterfaceContext>
        </MemoryRouter>
      );
    }

    render(<CoexistenceHarness />);

    // 1. SidebarFilterSortMenu keeps #979 helper grouping alongside Crew entry.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const purposeGrouping = screen.getByRole("menuitemradio", {
      name: "By purpose",
    });
    expect(purposeGrouping).toBeInTheDocument();
    fireEvent.click(purposeGrouping);
    expect(onChangeHelperGrouping).toHaveBeenCalledWith("purpose");

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(screen.getByTestId("sidebar-organize-crew-item"));
    expect(onOrganizeCrew).toHaveBeenCalledWith({ entry: "manual" });

    // 2. Simple-mode top bar keeps New helper (+), Search, RecentChats menu with Crew + Archived helpers, and excludes archived peers/rooms.
    fireEvent.click(screen.getByRole("button", { name: "New helper" }));
    expect(onCreateHelper).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Search chats and tools" }),
    );
    expect(onSearch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Recent chats" }));
    expect(screen.getByRole("menuitem", { name: "Mina" })).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Archived Helper" }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Archived Group" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Organize my crew" }));
    expect(onOrganizeCrew).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Recent chats" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Archived helpers/i }),
    );
    expect(onOpenArchivedHelpers).toHaveBeenCalledTimes(1);

    // 3. ModeCommands keeps Simple <-> Expert toggle alongside Organize my crew.
    fireEvent.click(screen.getByRole("button", { name: "Expert mode" }));
    expect(onCloseCommands).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: "Simple mode" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Organize my crew" }));
    expect(onOrganizeCrew).toHaveBeenCalledTimes(3);
  });
});
