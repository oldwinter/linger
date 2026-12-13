import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import { OTHER_COMPUTER_GROUP_ID } from "./agent-computer-identity";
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
  options?: {
    latestAt?: string;
    pinnedAt?: string;
    unreadCount?: number;
  },
): TeamHubRoomListItem {
  const latestAt = options?.latestAt ?? "2026-12-10T02:30:00Z";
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
          created_at: latestAt,
          id: `msg-${id}`,
          raw_message: latestMessage,
          room_seq: 2,
        }
      : undefined,
    latest_room_seq: 2,
    name: displayName,
    ...(options?.pinnedAt ? { pinned_at: options.pinnedAt } : {}),
    read_through_room_seq: options?.unreadCount ? 1 : 2,
    tenant_id: TENANT.id,
    unread_mention_count: 0,
    unread_message_count: options?.unreadCount ?? 0,
    updated_at: latestAt,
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
  computerId?: string,
  runtimeType: "claude" | "codex" = "claude",
  createdBy: { id: string; display_name: string } = {
    display_name: "Jenny",
    id: "actor-jenny",
  },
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
      display_name: createdBy.display_name,
      id: createdBy.id,
      kind: "human",
      tenant_id: TENANT.id,
    },
    description: "",
    instructions: "Assist.",
    runtime: {
      model: "claude-sonnet-4-6",
      ...(computerId
        ? {
            placement: {
              computer_id: computerId,
              runtime_type: runtimeType,
              type: "local",
              workspace_grant_id: "grant-1",
            },
          }
        : {}),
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
  activeRoomId,
  agents,
  anotherMeRoomId,
  availability = [],
  computers,
  inert = false,
  rooms,
}: {
  activeRoomId?: string;
  agents: TeamHubTenantAgent[];
  anotherMeRoomId?: string;
  availability?: TeamHubTenantAgentAvailabilitySnapshot[];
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
    .on("GET", "/v0/tenants/{tenantId}/agent-availability", () => ({
      items: availability,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }));

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const selectedId = activeRoomId ?? rooms[0]?.id;

  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT.id}/rooms/${selectedId}/chat`]}
          >
            <RoomSecondaryNavigation
              activeRoomId={selectedId}
              actorId="actor-jenny"
              anotherMeRoomId={anotherMeRoomId}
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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

let testStorage: Storage;

beforeEach(() => {
  testStorage = createMemoryStorage();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: testStorage,
  });
});

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  testStorage.clear();
});

describe("RoomSecondaryNavigation multi-computer grouping (Proposal A)", () => {
  it("stays 100% flat with zero group headers, signets, or host tags when only one Computer exists", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-1", "actor-a1", "Alpha Agent", "Ready to help"),
    ];
    const { container } = renderSidebar({
      agents: [makeAgent("actor-a1", "Alpha Agent", "comp-mini")],
      computers: [makeComputer("comp-mini", "cdddeMac-Mini.local", "online")],
      rooms,
    });

    const link = await screen.findByRole("link", { name: "Alpha Agent" });
    expect(link).toBeVisible();
    expect(container.querySelector("[data-computer-group]")).toBeNull();
    expect(container.querySelector("[data-computer-group-header]")).toBeNull();
    expect(container.querySelector("[data-computer-signet]")).toBeNull();
    expect(container.querySelector("[data-agent-host-tag]")).toBeNull();
    // Direct-child avatar preserves 36x36px `.workspace-nav-row > [role="img"]` parity.
    expect(link.firstElementChild).toHaveAttribute("role", "img");
  });

  it("groups Specialist Agents by Computer Space (local -> remote online -> offline -> Other), eliminates avatar signets, and keeps avatars 36px direct children", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-am", "actor-am", "Another Me", "Standing by"),
      makeGroupRoom("room-group", "Design Sync"),
      makeDirectRoom(
        "room-remote",
        "actor-remote",
        "Remote Coder",
        "Tests green",
        { latestAt: "2026-12-10T04:00:00Z" },
      ),
      makeDirectRoom("room-local", "actor-local", "Local Helper", "Ready now", {
        latestAt: "2026-12-10T02:00:00Z",
      }),
      makeDirectRoom("room-offline", "actor-offline", "GPU Worker", "Queued", {
        latestAt: "2026-12-10T05:00:00Z",
      }),
      makeDirectRoom("room-cloud", "actor-cloud", "Cloud Analyst", "Synced", {
        latestAt: "2026-12-10T06:00:00Z",
      }),
    ];
    const { container } = renderSidebar({
      activeRoomId: "room-group",
      agents: [
        makeAgent("actor-am", "Another Me", "comp-mini", "claude"),
        makeAgent("actor-remote", "Remote Coder", "comp-pro", "claude"),
        makeAgent("actor-local", "Local Helper", "comp-mini", "codex"),
        makeAgent("actor-offline", "GPU Worker", "comp-win", "claude"),
        makeAgent("actor-cloud", "Cloud Analyst"),
      ],
      anotherMeRoomId: "room-am",
      computers: [
        makeComputer("comp-mini", "cdddeMac-Mini.local", "online"),
        makeComputer("comp-pro", "cdddeMacBook-Pro.local", "online"),
        makeComputer("comp-win", "Win-RTX4090", "offline"),
      ],
      rooms,
    });

    await waitFor(() =>
      expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(
        4,
      ),
    );

    const groupIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-computer-group]"),
    ).map((el) => el.dataset.computerGroup);
    expect(groupIds).toEqual([
      "comp-mini",
      "comp-pro",
      "comp-win",
      OTHER_COMPUTER_GROUP_ID,
    ]);

    // Zero bottom-right computer signets anywhere (including DirectRoomLink & AnotherMeCard).
    expect(container.querySelector("[data-computer-signet]")).toBeNull();

    // AnotherMeCard shows quiet host tag on the title line with shrink-0 so
    // short local labels ("This computer") are never crushed.
    const anotherMeLink = screen.getByRole("link", { name: "Another Me chat" });
    const anotherMeTag = anotherMeLink.querySelector("[data-agent-host-tag]");
    expect(anotherMeTag).toHaveAttribute("data-host-tag-variant", "quiet");
    expect(anotherMeTag).toHaveTextContent("This computer");
    expect(anotherMeTag).toHaveClass("shrink-0");
    expect(anotherMeLink.querySelector("[data-computer-signet]")).toBeNull();

    // Every DirectRoomLink keeps <ActorAvatar> as direct first child of `.workspace-nav-row`
    // so CSS `.app-secondary-navigation .workspace-nav-row > [role="img"]` renders full 36x36px.
    for (const label of [
      "Local Helper",
      "Remote Coder",
      "GPU Worker",
      "Cloud Analyst",
    ]) {
      const link = screen.getByRole("link", { name: label });
      expect(link.firstElementChild).toHaveAttribute("role", "img");
      // Inside a computer group, rows have zero redundant host tags and pure Row-2 previews.
      expect(link.querySelector("[data-agent-host-tag]")).toBeNull();
    }

    // Offline computer group header & row show quiet muted treatment.
    const offlineHeader = container.querySelector(
      '[data-computer-group-header="comp-win"]',
    );
    expect(offlineHeader).toHaveAttribute("data-computer-online", "false");
    expect(offlineHeader).toHaveTextContent("Win-RTX4090");
    expect(offlineHeader).toHaveTextContent("Offline");
    const offlineLink = screen.getByRole("link", { name: "GPU Worker" });
    expect(offlineLink).toHaveAttribute("data-computer-offline", "true");
    expect(offlineLink).toHaveClass("opacity-60");

    // Local group header displays shortLabel + "This computer" chip + count.
    const localHeader = container.querySelector(
      '[data-computer-group-header="comp-mini"]',
    );
    expect(localHeader).toHaveTextContent("Mac-Mini");
    expect(localHeader).toHaveTextContent("This computer");

    // Group Rooms stay completely untouched.
    const groupLink = screen.getByRole("link", { name: "Design Sync" });
    expect(groupLink.closest("[data-computer-group]")).toBeNull();
  });

  it("persists collapse/expand state, auto-reveals the active chat, and auto-expands during sidebar filters", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-local", "actor-local", "Local Helper", "Ready", {
        unreadCount: 0,
      }),
      makeDirectRoom("room-remote", "actor-remote", "Remote Coder", "Unread!", {
        unreadCount: 2,
      }),
    ];
    const agents = [
      makeAgent("actor-local", "Local Helper", "comp-mini"),
      makeAgent("actor-remote", "Remote Coder", "comp-pro"),
    ];
    const computers = [
      makeComputer("comp-mini", "Mac-Mini", "online"),
      makeComputer("comp-pro", "MacBook-Pro", "online"),
    ];

    const first = renderSidebar({
      activeRoomId: "room-local",
      agents,
      computers,
      rooms,
    });

    const proHeader = await waitFor(() => {
      const el = first.container.querySelector<HTMLButtonElement>(
        '[data-computer-group-header="comp-pro"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // Collapse MacBook-Pro group -> hides Remote Coder and persists to localStorage.
    expect(proHeader).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(proHeader);
    expect(proHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Remote Coder" })).toBeNull();

    // Switching sidebar filter to Unread auto-reveals matching rows inside collapsed groups.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Filter" })).getByRole(
        "menuitemradio",
        { name: /^Unread/ },
      ),
    );
    expect(screen.getByRole("link", { name: "Remote Coder" })).toBeVisible();
    // Return to All filter -> stays collapsed as persisted.
    fireEvent.click(screen.getByTestId("sidebar-active-filter-reset"));
    expect(screen.queryByRole("link", { name: "Remote Coder" })).toBeNull();

    first.unmount();

    // Remount with room-remote active -> guardrail keeps the active room's collapsed group open!
    const second = renderSidebar({
      activeRoomId: "room-remote",
      agents,
      computers,
      rooms,
    });

    await waitFor(() => {
      const remountedHeader = second.container.querySelector<HTMLButtonElement>(
        '[data-computer-group-header="comp-pro"]',
      );
      expect(remountedHeader).not.toBeNull();
      expect(remountedHeader).toHaveAttribute("aria-expanded", "true");
    });
    expect(screen.getByRole("link", { name: "Remote Coder" })).toBeVisible();
  });

  it("triggers multi-computer grouping for multiplayer teammates' computers via availability fallback", async () => {
    installDesktopComputer("comp-mini");
    const rooms = [
      makeDirectRoom("room-mine", "actor-mine", "My Helper", "Local ready"),
      makeDirectRoom(
        "room-alice",
        "actor-alice",
        "Alice Agent",
        "Teammate ready",
      ),
    ];
    const { container } = renderSidebar({
      activeRoomId: "room-mine",
      agents: [
        makeAgent("actor-mine", "My Helper", "comp-mini", "codex", {
          display_name: "Jenny",
          id: "actor-jenny",
        }),
        makeAgent("actor-alice", "Alice Agent", "comp-alice", "claude", {
          display_name: "Alice Wang",
          id: "actor-alice-human",
        }),
      ],
      availability: [
        {
          actor_id: "actor-alice",
          availability: {
            active_task_count: 0,
            label: "Online",
            status: "online",
          },
          local_runtime_status: {
            computer_id: "comp-alice",
            computer_status: "online",
            display_name: "Alice-Studio.local",
            runtime_type: "claude",
            status: "ready",
          },
        },
      ],
      computers: [makeComputer("comp-mini", "Mac-Mini.local", "online")],
      rooms,
    });

    const teammateHeader = await waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>(
        '[data-computer-group-header="comp-alice"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(teammateHeader).toHaveTextContent("Alice · Studio");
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

describe("Living UI in Room navigation", () => {
  beforeEach(() => {
    setExperimentalFeatureEnabled(undefined, "living-ui", true);
  });

  function view() {
    return renderSidebar({
      agents: [
        makeAgent("agent-a", "Nova", "local"),
        makeAgent("agent-b", "Nova", "remote"),
        makeAgent("agent-c", "Iris", "local"),
      ],
      rooms: [
        makeDirectRoom("nova-a", "agent-a", "Nova"),
        makeDirectRoom("nova-b", "agent-b", "Nova"),
        makeDirectRoom("iris", "agent-c", "Iris"),
      ],
      computers: [
        makeComputer("local", "Studio"),
        makeComputer("remote", "Laptop", "offline"),
      ],
    });
  }
  const open = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Try two layouts" }));
    return within(
      await screen.findByRole(
        "dialog",
        { name: /Agent sidebar/ },
        { timeout: 5000 },
      ),
    );
  };
  it("keeps a single Computer quiet until the user opts in and holds Alt", async () => {
    const { container } = renderSidebar({
      agents: [makeAgent("solo", "Solo", "station")],
      rooms: [makeDirectRoom("room-solo", "solo", "Solo")],
      computers: [makeComputer("station", "Studio")],
    });
    const dialog = await open();
    await waitFor(() => expect(dialog.getByText("Studio")).toBeVisible());
    fireEvent.click(
      dialog.getByRole("button", { name: "Compare same-name layouts" }),
    );
    fireEvent.click(dialog.getByRole("button", { name: /A · Label/ }));
    fireEvent.click(
      dialog.getByRole("button", { name: "Hold Option / Alt to show all" }),
    );
    fireEvent.click(
      dialog.getByRole("button", { name: "Keep on this device" }),
    );
    expect(container.querySelector("[data-agent-host-tag]")).toBeNull();
    fireEvent.keyDown(window, { key: "Alt", altKey: true });
    expect(container.querySelector("[data-agent-host-tag]")).toHaveTextContent(
      "Studio",
    );
    fireEvent.keyUp(window, { key: "Alt" });
    expect(container.querySelector("[data-agent-host-tag]")).toBeNull();
    expect(container.querySelector("[data-computer-group]")).toBeNull();
  });

  it("compares real offline duplicates, previews the remote token and applies without opening the Room", async () => {
    const { container } = view();
    await waitFor(() =>
      expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(
        2,
      ),
    );
    const dialog = await open();
    const request = dialog.getByRole("textbox");
    fireEvent.change(request, {
      target: { value: "Show computers on collisions only" },
    });
    fireEvent.keyDown(request, {
      key: "Enter",
      isComposing: true,
      keyCode: 229,
    });
    expect(dialog.queryByRole("searchbox")).toBeNull();
    fireEvent.keyDown(request, { key: "Enter" });
    const filter = dialog.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "@Nova" } });
    expect(
      dialog.getAllByRole("button", { name: "Nova · Laptop" }),
    ).toHaveLength(2);
    fireEvent.click(
      dialog.getAllByRole("button", { name: "Nova · Laptop" })[1]!,
    );
    expect(dialog.getByRole("status")).toHaveTextContent("@Nova (Laptop)");
    expect(
      dialog.getAllByRole("button", { name: "Nova · Laptop", pressed: true }),
    ).toHaveLength(2);
    fireEvent.change(filter, { target: { value: "@nothing" } });
    expect(dialog.getAllByText("No matching Agents")).toHaveLength(2);
    fireEvent.change(filter, { target: { value: "" } });
    fireEvent.click(dialog.getByRole("button", { name: /A · Label/ }));
    fireEvent.change(dialog.getByRole("textbox"), {
      target: { value: "Option for every host" },
    });
    fireEvent.keyDown(dialog.getByRole("textbox"), { key: "Enter" });
    fireEvent.click(dialog.getByRole("button", { name: "Try for 24 hours" }));
    expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-agent-host-tag]")).toHaveLength(2);
    expect(container.querySelector("a[aria-current=page]")).toHaveAttribute(
      "href",
      expect.stringContaining("nova-a"),
    );
    fireEvent.keyDown(window, { key: "Alt", altKey: true });
    expect(container.querySelectorAll("[data-agent-host-tag]")).toHaveLength(3);
    fireEvent.blur(window);
    expect(container.querySelectorAll("[data-agent-host-tag]")).toHaveLength(2);
    const original = screen.getByRole("button", { name: "Hold for original" });
    fireEvent.keyDown(original, { key: " " });
    expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(2);
    fireEvent.keyUp(original, { key: " " });
    expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Trying A" }));
    fireEvent.click(await screen.findByRole("button", { name: /B · Group/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Keep on this device" }),
    );
    expect(container.querySelectorAll("[data-computer-group]")).toHaveLength(2);
    expect(
      screen
        .getByRole("link", { name: "Iris" })
        .closest("[data-computer-group]"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Layout B" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Restore original" }),
    );
    expect(
      screen
        .getByRole("link", { name: "Iris" })
        .closest("[data-computer-group]"),
    ).not.toBeNull();
  });

  it("interprets both fields locally, rejects conflicts and undoes changes before confirmation", async () => {
    const { container } = view();
    const dialog = await open();
    function submit(value: string) {
      const input = dialog.getByRole("textbox");
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    submit("Send a message to Nova");
    expect(dialog.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
    expect(dialog.queryByRole("searchbox")).toBeNull();
    submit("Group duplicates by computer");
    const grouped = () =>
      dialog.getByRole("button", { name: /B · Group/, pressed: true });
    expect(grouped()).toBeVisible();
    submit("Do not group by host");
    expect(
      dialog.getByRole("button", { name: /A · Label/, pressed: true }),
    ).toBeVisible();
    const field = dialog.getByRole("textbox");
    fireEvent.change(field, { target: { value: "Hold Alt to reveal all" } });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(dialog.getByText("Option / Alt off")).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "Preview" }));
    expect(dialog.getByText("Option / Alt on")).toBeVisible();
    submit("Turn off Option");
    expect(dialog.getByText("Option / Alt off")).toBeVisible();
    submit("Undo that");
    expect(dialog.getByText("Option / Alt on")).toBeVisible();
    submit("A or B?");
    expect(dialog.getByText(/not sure which change/)).toBeVisible();
    expect(
      dialog.getByRole("button", { name: "Keep on this device" }),
    ).toBeDisabled();
    expect(
      dialog.getByRole("button", { name: "Suggest this layout" }),
    ).toBeDisabled();
    submit("Choose B, delete the agents");
    expect(dialog.getByText(/outside this preview/)).toBeVisible();
    expect(
      dialog.getByRole("button", { name: /A · Label/, pressed: true }),
    ).toBeVisible();
    const discard = dialog.getByRole("button", { name: "Discard request" });
    expect(discard).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(discard);
    fireEvent.click(dialog.getByRole("button", { name: "Undo" }));
    expect(dialog.getByText("Option / Alt off")).toBeVisible();
    submit("Undo");
    expect(grouped()).toBeVisible();
    expect(container.querySelector("[data-agent-layout]")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(container.querySelector("[data-agent-layout]")).toBeNull();
  });

  it("keeps samples, typed notes and suggestion drafts out of local preferences on cancel", async () => {
    view();
    const dialog = await open();
    fireEvent.change(dialog.getByRole("textbox"), {
      target: { value: "private draft" },
    });
    fireEvent.click(
      dialog.getByRole("button", { name: "Compare without text" }),
    );
    fireEvent.click(
      dialog.getByRole("button", { name: "Example · One offline" }),
    );
    expect(dialog.getAllByText("Offline").length).toBeGreaterThan(0);
    fireEvent.click(
      dialog.getByRole("button", { name: "Example · Long names" }),
    );
    fireEvent.click(dialog.getByRole("button", { name: /B · Group/ }));
    fireEvent.click(
      dialog.getByRole("button", { name: "Suggest this layout" }),
    );
    const url = new URL(
      dialog
        .getByRole("link", { name: "Open draft on GitHub" })
        .getAttribute("href")!,
    );
    expect(url.origin + url.pathname).toBe(
      "https://github.com/oldwinter/linger/issues/new",
    );
    expect(url.searchParams.get("body")).toContain("I prefer B.");
    expect(url.searchParams.get("body")).not.toMatch(
      /private draft|agent-a|Studio|Laptop|Nova/,
    );
    const exported = dialog
      .getByRole("link", { name: "Export JSON" })
      .getAttribute("href")!;
    expect(
      JSON.parse(decodeURIComponent(exported.split(",")[1]!)),
    ).toMatchObject([{ source: "ux-audit", change_kind: "feature" }]);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Try two layouts" }),
    ).toBeVisible();
  });
});
