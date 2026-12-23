import "@fontsource-variable/geist";
import "@/app/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { writeRoomComposerDraft } from "@/features/rooms/room-drafts";
import {
  muteRoomMention,
  setRoomMentionSnooze,
} from "@/features/rooms/room-mention-snooze";
import { RoomSecondaryNavigation } from "@/features/rooms/room-secondary-navigation";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

const options = new URLSearchParams(location.search);
const quiet = options.has("quiet");
const runtime = createTestTeamHubRuntime();
if (options.has("single"))
  Object.defineProperty(runtime.client.api, "POST", { value: undefined });
if (!options.has("web")) {
  document.documentElement.dataset.desktopShell = "";
  Object.defineProperty(window, "lingerDesktop", {
    value: {
      computer: {
        getStatus: async () => ({
          activeOperations: 0,
          bridge: "connected",
          computerId: "Laptop",
          runtime: "running",
        }),
        onStatus: () => () => {},
      },
    },
  });
}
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
  latest_room_seq: 4,
  read_through_room_seq: 2,
  unread_message_count: 2,
};
const project = { ...room, id: "project" };
const empty = {
  ...room,
  id: "empty",
  latest_message: undefined,
  read_through_room_seq: 4,
  unread_message_count: 0,
};
const pinned = {
  ...(quiet ? empty : room),
  id: "pinned",
  pinned_at: now.toISOString(),
  latest_message: quiet
    ? undefined
    : {
        ...room.latest_message,
        created_at: new Date(now.getTime() - 2345 * 86_400_000).toISOString(),
      },
};
if (quiet)
  setRoomMentionSnooze(
    accountId,
    empty.id,
    new Date(now.getTime() + 3_600_000),
    now,
  );
for (const roomId of quiet ? [pinned.id, "Laptop"] : [pinned.id])
  writeRoomComposerDraft(
    { accountId, roomId, tenantId: tenant.id },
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
  ...(quiet ? empty : room),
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
  .on("PUT", "/v0/rooms/{roomId}/read-state", () =>
    teamHubErrorResponse(503, "unavailable"),
  )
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
        id === "Laptop"
          ? "Laptop on the far end of the shared studio"
          : "Studio.local",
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
