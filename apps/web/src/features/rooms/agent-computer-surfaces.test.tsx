import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { GlobalSearchDialog } from "@/features/search/global-search-dialog";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubLocalComputerPage,
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import { AgentHostTag } from "./agent-computer-badge";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { MessageComposer } from "./chat/message-composer";
import { MessageRow } from "./chat/message-row";
import { RoomCreateMembers } from "./members/room-create-members";
import { RoomMembersSection } from "./members/room-members-section";
import { roomSettingsMessages } from "./room-settings.messages";
import { RoomSurface } from "./room-surface";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const TENANT_ID = "tenant-northstar";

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

function makeIdentity(
  overrides: Partial<AgentComputerIdentity["computer"]> = {},
  runtimeType: AgentComputerIdentity["runtimeType"] = "claude",
): AgentComputerIdentity {
  return {
    computer: {
      computerId: "comp-1",
      displayName: "cdddeMac-Mini.local",
      isRemoteTeammate: false,
      isThisComputer: false,
      online: true,
      shortLabel: "Mac-Mini",
      tone: "rain",
      ...overrides,
    },
    runtimeType,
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

function configureMultiComputerRuntime(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const computers = [
    makeComputer("comp-mini", "cdddeMac-Mini.local", "online"),
    makeComputer("comp-pro", "cdddeMacBook-Pro.local", "online"),
  ];
  const currentActor = runtime.seed.actors[0]!;
  const codexAgent = runtime.seed.tenantAgents.find(
    (agent) => agent.actor.id === "actor-codex",
  )!;
  const levAgent = runtime.seed.tenantAgents.find(
    (agent) => agent.actor.id === "actor-lev8",
  )!;
  const teammateAgent: TeamHubTenantAgent = {
    ...codexAgent,
    actor: {
      ...codexAgent.actor,
      display_name: "Alice Bot",
      handle: "@alice-bot",
      id: "actor-alice-bot",
    },
    agent_management_id: "mgmt-alice-bot",
    created_by: {
      display_name: "Alice Wang",
      id: "actor-alice-human",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    runtime: {
      model: "claude-sonnet-4-6",
      placement: {
        computer_id: "comp-alice",
        runtime_type: "claude",
        type: "local",
        workspace_grant_id: "grant-alice",
      },
    },
    visibility_scope: "workspace",
  };

  const agents: TeamHubTenantAgent[] = [
    {
      ...codexAgent,
      created_by: currentActor,
      runtime: {
        ...codexAgent.runtime,
        placement: {
          computer_id: "comp-mini",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-mini",
        },
      },
    },
    {
      ...levAgent,
      created_by: currentActor,
      runtime: {
        ...levAgent.runtime,
        placement: {
          computer_id: "comp-pro",
          runtime_type: "claude",
          type: "local",
          workspace_grant_id: "grant-pro",
        },
      },
    },
    teammateAgent,
  ];

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: computers,
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: agents,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/agent-availability", () => ({
      items: [
        {
          actor_id: "actor-codex",
          availability: {
            active_task_count: 0,
            label: "Online",
            status: "online" as const,
          },
          local_runtime_status: {
            computer_id: "comp-mini",
            computer_status: "online",
            display_name: "cdddeMac-Mini.local",
            runtime_type: "codex",
            status: "ready",
          },
        },
        {
          actor_id: "actor-lev8",
          availability: {
            active_task_count: 0,
            label: "Online",
            status: "online" as const,
          },
          local_runtime_status: {
            computer_id: "comp-pro",
            computer_status: "online",
            display_name: "cdddeMacBook-Pro.local",
            runtime_type: "claude",
            status: "ready",
          },
        },
        {
          actor_id: "actor-alice-bot",
          availability: {
            active_task_count: 0,
            label: "Online",
            status: "online" as const,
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
      page: { has_more: false },
    }));

  return { agents, computers, teammateAgent };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

describe("AgentHostTag visual grammar and localization", () => {
  it("renders local online, remote online, teammate, offline dashed, and quiet variants", async () => {
    const localId = makeIdentity({
      computerId: "comp-local",
      displayName: "cdddeMac-Mini.local",
      isThisComputer: true,
      online: true,
      shortLabel: "Mac-Mini",
      tone: "local",
    });
    const remoteId = makeIdentity({
      computerId: "comp-pro",
      displayName: "cdddeMacBook-Pro.local",
      isThisComputer: false,
      online: true,
      shortLabel: "MacBook-Pro",
      tone: "rain",
    });
    const teammateId = makeIdentity({
      computerId: "comp-alice",
      displayName: "Alice-Studio.local",
      isRemoteTeammate: true,
      isThisComputer: false,
      online: true,
      ownerDisplayName: "Alice Wang",
      ownerLabel: "Alice",
      shortLabel: "Studio",
      tone: "lavender",
    });
    const offlineId = makeIdentity({
      computerId: "comp-win",
      displayName: "Win-RTX4090",
      isThisComputer: false,
      online: false,
      shortLabel: "Win-RTX4090",
      tone: "acorn",
    });

    const { container } = render(
      <div>
        <AgentHostTag identity={localId} />
        <AgentHostTag identity={localId} showLocalName />
        <AgentHostTag identity={remoteId} />
        <AgentHostTag identity={teammateId} />
        <AgentHostTag identity={offlineId} />
        <AgentHostTag identity={remoteId} onAccentSurface variant="quiet" />
      </div>,
    );

    const tags = container.querySelectorAll<HTMLElement>(
      "[data-agent-host-tag]",
    );
    expect(tags).toHaveLength(6);

    expect(tags[0]).toHaveTextContent("This computer");
    expect(tags[0]).toHaveClass("bg-transparent", "border-border");
    expect(tags[0]).toHaveAttribute(
      "title",
      "Runs on cdddeMac-Mini.local (This computer · Online · Claude Code)",
    );

    expect(tags[1]).toHaveTextContent("Mac-Mini · This computer");

    expect(tags[2]).toHaveTextContent("MacBook-Pro");
    expect(tags[2]).toHaveClass("bg-muted", "border-border");

    expect(tags[3]).toHaveTextContent("Alice · Studio");
    expect(tags[3]).toHaveAttribute("data-computer-teammate", "true");
    expect(tags[3]).toHaveAttribute(
      "title",
      "Runs on Alice-Studio.local (Alice Wang · Online · Claude Code)",
    );

    expect(tags[4]).toHaveTextContent("Win-RTX4090");
    expect(tags[4]).toHaveClass("border-dashed", "bg-transparent");
    expect(tags[4]).toHaveAttribute("data-computer-online", "false");

    expect(tags[5]).toHaveAttribute("data-host-tag-variant", "quiet");
    expect(tags[5]).toHaveClass("another-me-card-sub");
    expect(tags[5]).toHaveTextContent("·MacBook-Pro");

    await act(() => setLanguage("zh-CN"));
    expect(tags[0]).toHaveTextContent(zhCN.agentComputer.thisComputer);
    expect(tags[1]).toHaveTextContent(
      zhCN.agentComputer.hostTagLocalNamed.replace("{name}", "Mac-Mini"),
    );
  });
});

describe("Unified AgentHostTag across non-grouped surfaces", () => {
  it("renders AgentHostTag beside Agent author display name in MessageRow while keeping avatars clean", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const agentAuthor: TeamHubActorRef = {
      display_name: "Nova",
      id: "actor-nova",
      kind: "agent",
      tenant_id: TENANT_ID,
    };
    const message: TeamHubMessage = {
      attachments: [],
      author: agentAuthor,
      created_at: "2026-12-10T10:00:00Z",
      id: "msg-1",
      message_kind: "conversation",
      raw_message: "Build succeeded.",
      room_id: "room-1",
      segments: [{ content: "Build succeeded.", type: "text" }],
      tenant_id: TENANT_ID,
    };
    const identity = makeIdentity({
      computerId: "comp-alice",
      displayName: "Alice-Studio.local",
      isRemoteTeammate: true,
      ownerDisplayName: "Alice Wang",
      ownerLabel: "Alice",
      shortLabel: "Studio",
      tone: "lavender",
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MessageRow
            actorDisplayNames={{}}
            authorComputerIdentity={identity}
            currentActorId="actor-viewer"
            documentMetadata={{}}
            documentTitles={{}}
            message={message}
            onCardDecision={() => undefined}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            tenantId={TENANT_ID}
            workspaceAgentIds={new Set()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const header = container.querySelector(".room-message-header")!;
    const hostTag = header.querySelector('[data-agent-host-tag="comp-alice"]');
    expect(hostTag).not.toBeNull();
    expect(hostTag).toHaveTextContent("Alice · Studio");
    // Message avatar stays 100% clean (zero computer signet overlay).
    expect(
      container
        .querySelector(".room-message-avatar")
        ?.querySelector("[data-computer-signet], [data-agent-host-tag]"),
    ).toBeNull();
  });

  it("renders AgentHostTag beside the Direct Room header h1 while preserving AgentStatusDot on the avatar", async () => {
    installDesktopComputer("comp-mini");
    const runtime = createTestTeamHubRuntime();
    configureMultiComputerRuntime(runtime);

    const directRoom = runtime.seed.rooms.find(
      (room) =>
        room.kind === "direct" && room.direct_peer?.id === "actor-codex",
    );
    const roomId = directRoom?.id ?? "room-direct-codex";
    if (!directRoom) {
      runtime.server
        .on("GET", "/v0/rooms/{roomId}", () => ({
          ...runtime.seed.rooms[0]!,
          direct_peer: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
          direct_peer_active: true,
          id: roomId,
          kind: "direct",
          name: "Codex",
        }))
        .on("GET", "/v0/rooms/{roomId}/members", () => ({
          items: [
            {
              actor: runtime.seed.actors[0]!,
              joined_at: "2026-12-10T00:00:00Z",
              role: "owner",
            },
            {
              actor: {
                display_name: "Codex",
                id: "actor-codex",
                kind: "agent",
                tenant_id: TENANT_ID,
              },
              joined_at: "2026-12-10T00:00:00Z",
              role: "member",
            },
          ],
          page: { has_more: false },
        }))
        .on("GET", "/v0/rooms/{roomId}/messages", () => ({
          items: [],
          page: { has_more: false },
          snapshot_room_seq: 0,
        }))
        .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({ items: [] }))
        .on("GET", "/v0/rooms/{roomId}/pins", () => ({ items: [] }));
    }

    const router = createMemoryRouter(
      [
        {
          element: <RoomSurface />,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${TENANT_ID}/rooms/${roomId}/chat`] },
    );

    const { container } = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const header = await waitFor(() => {
      const el = container.querySelector("header.room-header");
      expect(el).not.toBeNull();
      return el!;
    });

    await waitFor(() => {
      const hostTag = header.querySelector('[data-agent-host-tag="comp-mini"]');
      expect(hostTag).not.toBeNull();
      expect(hostTag).toHaveTextContent("This computer");
    });

    // AgentStatusDot remains on the avatar; no computer signet ever appears on the avatar.
    expect(header.querySelector("[data-computer-signet]")).toBeNull();
    expect(header.querySelector("h1")).toHaveTextContent("Codex");
  });

  it("renders unified AgentHostTag in Room Members Drawer and Add Member Modal including teammates' computers", async () => {
    installDesktopComputer("comp-mini");
    const runtime = createTestTeamHubRuntime();
    const { teammateAgent } = configureMultiComputerRuntime(runtime);

    // Put Codex (local) and Alice Bot (teammate) in the room; leave Lev8 GTM (remote) available to add.
    const currentActor = runtime.seed.actors[0]!;
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [
        {
          actor: currentActor,
          joined_at: "2026-12-10T00:00:00Z",
          role: "owner",
          room_id: "room-all",
        },
        {
          actor: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
          joined_at: "2026-12-10T00:00:00Z",
          role: "member",
          room_id: "room-all",
        },
        {
          actor: teammateAgent.actor,
          joined_at: "2026-12-10T00:00:00Z",
          role: "member",
          room_id: "room-all",
        },
      ],
      page: { has_more: false },
    }));

    const { container } = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RoomMembersSection
              roomId="room-all"
              roomName="All Hands"
              tenantId={TENANT_ID}
            />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("region", { name: "Room members" });

    // Local agent shows "This computer" host tag; teammate agent shows "Alice · Studio".
    await waitFor(() => {
      expect(
        container.querySelector('[data-agent-host-tag="comp-mini"]'),
      ).toHaveTextContent("This computer");
      expect(
        container.querySelector('[data-agent-host-tag="comp-alice"]'),
      ).toHaveTextContent("Alice · Studio");
    });

    // Open Add Member Modal -> Lev8 GTM shows MacBook-Pro host tag beside its name.
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    await waitFor(() => {
      expect(
        dialog.querySelector('[data-agent-host-tag="comp-pro"]'),
      ).toHaveTextContent("MacBook-Pro");
    });
  });

  it("renders AgentHostTag in the @ Mention Picker with local name and teammate ownership", () => {
    const identities = new Map<string, AgentComputerIdentity>([
      [
        "agent-mini",
        makeIdentity({
          computerId: "comp-mini",
          displayName: "cdddeMac-Mini.local",
          isThisComputer: true,
          online: true,
          shortLabel: "Mac-Mini",
          tone: "local",
        }),
      ],
      [
        "agent-alice",
        makeIdentity({
          computerId: "comp-alice",
          displayName: "Alice-Studio.local",
          isRemoteTeammate: true,
          isThisComputer: false,
          online: true,
          ownerDisplayName: "Alice Wang",
          ownerLabel: "Alice",
          shortLabel: "Studio",
          tone: "lavender",
        }),
      ],
    ]);

    render(
      <MessageComposer
        mentionComputerIdentities={identities}
        mentionOptions={[
          {
            display_name: "Codex",
            id: "agent-mini",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
          {
            display_name: "Codex",
            id: "agent-alice",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
        ]}
        onSend={vi.fn()}
      />,
    );

    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, {
      target: { selectionEnd: 1, selectionStart: 1, value: "@" },
    });

    const listbox = screen.getByRole("listbox", {
      name: "Mention people or documents",
    });
    expect(
      listbox.querySelector('[data-agent-host-tag="comp-mini"]'),
    ).toHaveTextContent("Mac-Mini · This computer");
    expect(
      listbox.querySelector('[data-agent-host-tag="comp-alice"]'),
    ).toHaveTextContent("Alice · Studio");
  });

  it("renders AgentHostTag in Create Room Member Picker and selected chips", async () => {
    installDesktopComputer("comp-mini");
    const runtime = createTestTeamHubRuntime();
    configureMultiComputerRuntime(runtime);

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomCreateMembers
            disabled={false}
            onChange={() => undefined}
            selected={[
              {
                created_at: "2026-12-10T00:00:00Z",
                display_name: "Codex",
                id: "actor-codex",
                kind: "agent",
                tenant_id: TENANT_ID,
              },
            ]}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomSettingsMessages.chooseExisting),
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: translate(roomSettingsMessages.chooseMembers),
    });
    await waitFor(() => {
      expect(
        dialog.querySelector('[data-agent-host-tag="comp-mini"]'),
      ).toHaveTextContent("This computer");
      expect(
        dialog.querySelector('[data-agent-host-tag="comp-pro"]'),
      ).toHaveTextContent("MacBook-Pro");
    });
  });

  it("renders AgentHostTag beside Agent rows in Global Search when multi-computer is active", async () => {
    installDesktopComputer("comp-mini");
    const store = new Map<string, string>();
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: {
        clear: () => store.clear(),
        getItem: (key: string) => store.get(key) ?? null,
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
          return store.size;
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        setItem: (key: string, value: string) => {
          store.set(key, String(value));
        },
      },
    });
    const runtime = createTestTeamHubRuntime();
    configureMultiComputerRuntime(runtime);
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/messages/search", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/library/documents/search", () => ({
        items: [],
        page: { has_more: false },
      }));

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <GlobalSearchDialog
              initialQuery="Codex"
              onClose={() => undefined}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const listbox = await screen.findByRole("listbox");
    await waitFor(() => {
      const hostTag = listbox.querySelector(
        '[data-agent-host-tag="comp-mini"]',
      );
      expect(hostTag).not.toBeNull();
      expect(hostTag).toHaveTextContent("This computer");
    });
  });
});
