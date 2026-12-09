import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomSecondaryNavigation } from "./room-secondary-navigation";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const TENANT = {
  created_at: "2026-12-10T00:00:00Z",
  id: "tenant-northstar",
  name: "Northstar",
};

function makeComputer(
  id: string,
  displayName: string,
  status: "online" | "offline" = "online",
): LocalComputer {
  return {
    active_operations: 0,
    computer_id: id,
    display_name: displayName,
    last_seen_at: "2026-12-10T02:00:00Z",
    platform: "darwin",
    runtimes: [],
    status,
    upgrade_required: false,
    workspace_grants: [],
  };
}

function makeDirectRoom(
  id: string,
  actorId: string,
  displayName: string,
  latestMessage?: string,
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-10T01:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: TENANT.id,
    },
    description: "",
    direct_peer: {
      display_name: displayName,
      id: actorId,
      kind: "agent",
      tenant_id: TENANT.id,
    },
    direct_peer_active: true,
    id,
    kind: "direct",
    latest_message: latestMessage
      ? {
          author: {
            display_name: displayName,
            id: actorId,
            kind: "agent",
            tenant_id: TENANT.id,
          },
          created_at: "2026-12-10T02:30:00Z",
          id: `msg-${id}`,
          raw_message: latestMessage,
          room_seq: 2,
        }
      : undefined,
    latest_room_seq: 2,
    name: displayName,
    read_through_room_seq: 2,
    tenant_id: TENANT.id,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-10T02:30:00Z",
  };
}

function makeGroupRoom(id: string, name: string): TeamHubRoomListItem {
  return {
    created_at: "2026-12-10T01:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: TENANT.id,
    },
    description: "",
    id,
    kind: "room",
    latest_room_seq: 1,
    name,
    read_through_room_seq: 1,
    tenant_id: TENANT.id,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-10T02:00:00Z",
  };
}

function makeAgent(
  actorId: string,
  displayName: string,
  computerId: string,
  runtimeType: "claude" | "codex" = "claude",
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-10T00:00:00Z",
      display_name: displayName,
      handle: `@${actorId}`,
      id: actorId,
      kind: "agent",
      tenant_id: TENANT.id,
    },
    agent_management_id: `mgmt-${actorId}`,
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-10T00:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: TENANT.id,
    },
    description: "",
    instructions: "Assist.",
    runtime: {
      model: "claude-sonnet-4-6",
      placement: {
        computer_id: computerId,
        runtime_type: runtimeType,
        type: "local",
        workspace_grant_id: "grant-1",
      },
    },
    skill_bindings: [],
    updated_at: "2026-12-10T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

function installDesktopComputer(computerId: string) {
  (window as { lingerDesktop?: unknown }).lingerDesktop = {
    computer: {
      enroll: async () => ({ computerId }),
      getStatus: async () => ({
        activeOperations: 0,
        bridge: "connected",
        computerId,
        runtime: "running",
      }),
      onStatus: () => () => undefined,
    },
  };
}

function renderSidebar({
  agents,
  computers,
  inert = false,
  rooms,
}: {
  agents: TeamHubTenantAgent[];
  computers: LocalComputer[];
  inert?: boolean;
  rooms: TeamHubRoomListItem[];
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: computers,
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: agents,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }));

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT.id}/rooms/${rooms[0]?.id}/chat`]}
          >
            <RoomSecondaryNavigation
              activeRoomId={rooms[0]?.id}
              inert={inert}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={rooms}
              tenant={TENANT}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
    runtime,
  };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("RoomSecondaryNavigation multi-computer identification", () => {
  it("hides all computer signets, tags, and the lens when only one Computer is registered", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-1", "actor-a1", "Alpha Agent", "Ready to help"),
    ];
    const { container } = renderSidebar({
      agents: [makeAgent("actor-a1", "Alpha Agent", "comp-mini")],
      computers: [makeComputer("comp-mini", "cdddeMac-Mini.local", "online")],
      rooms,
    });

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Alpha Agent" })).toBeVisible(),
    );
    expect(screen.queryByTestId("sidebar-computer-lens")).toBeNull();
    expect(container.querySelector("[data-computer-signet]")).toBeNull();
    expect(container.querySelector("[data-computer-tag]")).toBeNull();
  });

  it("uses local-first asymmetry on Desktop, supports hover spotlight and click filter, and leaves Group Rooms untouched", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeGroupRoom("room-group", "Design Sync"),
      makeDirectRoom(
        "room-remote",
        "actor-remote",
        "New Agent",
        "@New Agent ok",
      ),
      makeDirectRoom("room-local", "actor-local", "Local Helper", "Tests pass"),
      makeDirectRoom(
        "room-local-empty",
        "actor-local-empty",
        "Brand New Local",
      ),
      makeDirectRoom("room-offline", "actor-offline", "GPU Worker", "Queued"),
    ];
    const { container } = renderSidebar({
      agents: [
        makeAgent("actor-remote", "New Agent", "comp-pro", "claude"),
        makeAgent("actor-local", "Local Helper", "comp-mini", "codex"),
        makeAgent("actor-local-empty", "Brand New Local", "comp-mini", "codex"),
        makeAgent("actor-offline", "GPU Worker", "comp-win", "claude"),
      ],
      computers: [
        makeComputer("comp-mini", "cdddeMac-Mini.local", "online"),
        makeComputer("comp-pro", "cdddeMacBook-Pro.local", "online"),
        makeComputer("comp-win", "Win-RTX4090", "offline"),
      ],
      rooms,
    });

    // Wait for lens pills to appear once computers + agents resolve.
    const lens = await screen.findByTestId("sidebar-computer-lens");
    const miniPill = within(lens).getByRole("button", {
      name: /cdddeMac-Mini\.local/,
    });
    const proPill = within(lens).getByRole("button", {
      name: /cdddeMacBook-Pro\.local/,
    });
    const winPill = within(lens).getByRole("button", {
      name: /Win-RTX4090/,
    });

    expect(miniPill).toHaveTextContent("Mac-Mini");
    expect(proPill).toHaveTextContent("MacBook-Pro");
    expect(winPill).toHaveTextContent("Win-RTX4090");

    // Remote online Agent: signet + Row 2 inline tag.
    const remoteLink = screen.getByRole("link", { name: "New Agent" });
    expect(
      remoteLink.querySelector('[data-computer-signet="comp-pro"]'),
    ).toHaveTextContent("P");
    expect(
      remoteLink.querySelector('[data-computer-tag="comp-pro"]'),
    ).toHaveTextContent("MacBook-Pro");

    // Local online Agent with preview: quiet signet only, no Row 2 tag clutter.
    const localLink = screen.getByRole("link", { name: "Local Helper" });
    expect(
      localLink.querySelector('[data-computer-signet="comp-mini"]'),
    ).toHaveTextContent("M");
    expect(
      localLink.querySelector('[data-computer-tag="comp-mini"]'),
    ).toBeNull();

    // Local online Agent without preview: shows quiet Row 2 tag so line 2 isn't empty.
    const localEmptyLink = screen.getByRole("link", {
      name: "Brand New Local",
    });
    expect(
      localEmptyLink.querySelector('[data-computer-tag="comp-mini"]'),
    ).toHaveTextContent("Mac-Mini");

    // Offline Computer Agent: offline signet + offline Row 2 tag.
    const offlineLink = screen.getByRole("link", { name: "GPU Worker" });
    const offlineTag = offlineLink.querySelector(
      '[data-computer-tag="comp-win"]',
    );
    expect(offlineTag).toHaveAttribute("data-computer-online", "false");
    expect(offlineTag).toHaveTextContent("Win-RTX4090 · Offline");

    // Group Room has no computer signet or tag.
    const groupLink = screen.getByRole("link", { name: "Design Sync" });
    expect(groupLink.querySelector("[data-computer-signet]")).toBeNull();
    expect(groupLink.querySelector("[data-computer-tag]")).toBeNull();

    // Hover Spotlight: focusing/hovering Pro dims Mini rows and keeps Pro undimmed.
    fireEvent.focus(proPill);
    expect(
      container.querySelector('[data-room-row="room-local"]'),
    ).toHaveAttribute("data-computer-dimmed", "true");
    expect(
      container.querySelector('[data-room-row="room-remote"]'),
    ).not.toHaveAttribute("data-computer-dimmed");

    fireEvent.blur(proPill);
    expect(
      container.querySelector('[data-room-row="room-local"]'),
    ).not.toHaveAttribute("data-computer-dimmed");

    // Click filter: show only MacBook-Pro Specialist Agents, then toggle off.
    fireEvent.click(proPill);
    expect(proPill).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("link", { name: "New Agent" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Local Helper" })).toBeNull();

    fireEvent.click(proPill);
    expect(proPill).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("link", { name: "Local Helper" })).toBeVisible();
  });

  it("shows compact Row 2 tags for every Computer in Web mode when no local Desktop Computer is known", async () => {
    const rooms = [
      makeDirectRoom("room-1", "actor-1", "Mini Agent", "Hi"),
      makeDirectRoom("room-2", "actor-2", "Pro Agent", "Hello"),
    ];
    renderSidebar({
      agents: [
        makeAgent("actor-1", "Mini Agent", "comp-mini"),
        makeAgent("actor-2", "Pro Agent", "comp-pro"),
      ],
      computers: [
        makeComputer("comp-mini", "Mac-Mini", "online"),
        makeComputer("comp-pro", "MacBook-Pro", "online"),
      ],
      rooms,
    });

    await screen.findByTestId("sidebar-computer-lens");
    expect(
      screen
        .getByRole("link", { name: "Mini Agent" })
        .querySelector('[data-computer-tag="comp-mini"]'),
    ).toHaveTextContent("Mac-Mini");
    expect(
      screen
        .getByRole("link", { name: "Pro Agent" })
        .querySelector('[data-computer-tag="comp-pro"]'),
    ).toHaveTextContent("MacBook-Pro");
  });

  it("keeps the lens visible with an inline reset when filtering to a Computer with no Specialist Agents", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-local", "actor-local", "Local Helper", "Ready"),
    ];
    renderSidebar({
      agents: [makeAgent("actor-local", "Local Helper", "comp-mini")],
      computers: [
        makeComputer("comp-mini", "Mac-Mini", "online"),
        makeComputer("comp-empty", "Linux-Box", "online"),
      ],
      rooms,
    });

    const lens = await screen.findByTestId("sidebar-computer-lens");
    const emptyPill = within(lens).getByRole("button", { name: /Linux-Box/ });
    fireEvent.click(emptyPill);

    const emptyNotice = screen.getByTestId("computer-lens-empty");
    expect(emptyNotice).toHaveTextContent("No Specialist Agents on Linux-Box");

    fireEvent.click(
      within(emptyNotice).getByRole("button", { name: "Show all computers" }),
    );
    expect(screen.getByRole("link", { name: "Local Helper" })).toBeVisible();
  });

  it("defers computer inventory queries while inert under a blocking gate or when no Agent rooms exist", async () => {
    const rooms = [
      makeDirectRoom("room-local", "actor-local", "Local Helper", "Ready"),
    ];
    const inertView = renderSidebar({
      agents: [makeAgent("actor-local", "Local Helper", "comp-mini")],
      computers: [
        makeComputer("comp-mini", "Mac-Mini", "online"),
        makeComputer("comp-pro", "MacBook-Pro", "online"),
      ],
      inert: true,
      rooms,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Local Helper" }),
      ).toBeInTheDocument(),
    );
    expect(
      inertView.runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
      ),
    ).toHaveLength(0);
    inertView.unmount();

    const groupOnlyView = renderSidebar({
      agents: [],
      computers: [
        makeComputer("comp-mini", "Mac-Mini", "online"),
        makeComputer("comp-pro", "MacBook-Pro", "online"),
      ],
      rooms: [makeGroupRoom("room-group", "Design Sync")],
    });
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Design Sync" }),
      ).toBeInTheDocument(),
    );
    expect(
      groupOnlyView.runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
      ),
    ).toHaveLength(0);
  });
});
