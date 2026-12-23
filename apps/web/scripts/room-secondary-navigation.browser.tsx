import "@fontsource-variable/geist";
import "@/app/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { writeRoomComposerDraft } from "@/features/rooms/room-drafts";
import { muteRoomMention } from "@/features/rooms/room-mention-snooze";
import { RoomSecondaryNavigation } from "@/features/rooms/room-secondary-navigation";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const runtime = createTestTeamHubRuntime();
const { rooms, tenant, identity } = runtime.seed;
const accountId = identity.account.id;
const now = new Date();
const room = {
  ...rooms[0]!,
  name: "Planning the autumn field trip",
  latest_message: {
    author: rooms[0]!.created_by,
    created_at: new Date(now.getTime() - 60_000).toISOString(),
    id: "latest",
    raw_message: "Meet at the trailhead.",
    room_seq: 4,
  },
  unread_message_count: 2,
};
const project = { ...room, id: "project" };
const empty = {
  ...room,
  id: "empty",
  latest_message: undefined,
  unread_message_count: 0,
};
const pinned = {
  ...room,
  id: "pinned",
  pinned_at: now.toISOString(),
  latest_message: {
    ...room.latest_message,
    created_at: new Date(now.getTime() - 2345 * 86_400_000).toISOString(),
  },
};
writeRoomComposerDraft(
  { accountId, roomId: pinned.id, tenantId: tenant.id },
  {
    body: "Unsent",
    documentContexts: [],
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  },
);
muteRoomMention(accountId, pinned.id, now);

const peers = ["Studio", "Laptop"].map((name) => ({
  ...room,
  id: name,
  kind: "direct" as const,
  pinned_at: now.toISOString(),
  direct_peer_active: true,
  direct_peer: {
    ...room.created_by,
    id: name,
    display_name: "Planner",
    kind: "agent" as const,
  },
}));
runtime.server
  .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
    items: [
      {
        id: "alternate",
        side_chat_of_room_id: project.id,
        tenant_id: tenant.id,
        title: "Alternate route",
        unread_message_count: 1,
        run_state: "running",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ],
  }))
  .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: peers.map(({ id }) => ({
      computer_id: id,
      display_name:
        id === "Laptop" ? "Laptop on the far end of the shared studio" : id,
      status: "online",
      platform: "darwin",
      runtimes: [],
      workspace_grants: [],
    })),
  }))
  .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: peers.map(({ id, direct_peer }) => ({
      actor: direct_peer,
      agent_type: "general",
      created_by: room.created_by,
      status: "active",
      runtime: {
        placement: {
          type: "local",
          computer_id: id,
          runtime_type: "codex",
          workspace_grant_id: "grant",
        },
      },
    })),
    page: { has_more: false },
  }));
document.documentElement.dataset.desktopShell = "true";
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <TeamHubRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <div style={{ display: "flex", height: "100vh" }}>
          <RoomSecondaryNavigation
            accountId={accountId}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[room, pinned, ...peers, project, empty]}
            runningTasks={[
              {
                assignee_agent_id: "Studio",
                assignee_name: "Planner",
                origin_room_id: project.id,
                started_at: now.toISOString(),
                status: "running",
                task_id: "plan",
                title: "Plan",
                work_item_id: "plan",
              },
            ]}
            runningRoomIds={[room.id]}
            tenant={tenant}
          />
        </div>
      </MemoryRouter>
    </TeamHubRuntimeProvider>
  </QueryClientProvider>,
);
