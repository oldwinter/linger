import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubMessagePinList,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { TeamHubTestServer } from "@/test/teamhub-test-server";

import { roomPinsQueryOptions } from "../../room-queries";
import { roomSurfaceMessages as roomSurface } from "../../room-surface.messages";
import { PinnedMessagesControl } from "./pinned-messages-control";

const pinsPath = "/v0/rooms/{roomId}/pins" as const;

function message(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: "2026-10-09T08:00:00.000Z",
    id: "message-1",
    message_kind: "conversation",
    raw_message: "Freeze the release",
    room_id: "room-1",
    segments: [{ type: "text", content: "Freeze the release" }],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

function pinList(items: TeamHubMessagePinList["items"]): TeamHubMessagePinList {
  return { items };
}

function setup(routes: (server: TeamHubTestServer) => void) {
  const server = new TeamHubTestServer();
  routes(server);
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return { client, queryClient, server };
}

function wrapper(queryClient: QueryClient, client: TeamHubRuntime["client"]) {
  const runtime: TeamHubRuntime = {
    client,
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  };
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

describe("PinnedMessagesControl Go null-safety (#1241)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("searches pins with null raw_message and null author without crashing HighlightedText", async () => {
    const { client, queryClient } = setup((server) =>
      server.on("GET", pinsPath, () =>
        pinList([
          {
            message: message({
              author: {
                display_name: "Alice",
                id: "human-1",
                kind: "human",
                tenant_id: "tenant-1",
              },
              id: "message-null-raw",
              raw_message: null as never,
            }),
            pinned_at: "2026-10-09T08:00:00.000Z",
            pinned_by_actor_id: "human-1",
          },
          {
            message: message({
              author: null as never,
              id: "message-null-author",
              raw_message: "Release checklist",
            }),
            pinned_at: "2026-10-09T08:05:00.000Z",
            pinned_by_actor_id: "human-1",
          },
          {
            message: null as never,
            pinned_at: "2026-10-09T08:10:00.000Z",
            pinned_by_actor_id: "human-1",
          },
        ]),
      ),
    );

    render(
      <PinnedMessagesControl
        onJump={vi.fn()}
        roomId="room-1"
        roomName="Design"
        tenantId="tenant-1"
      />,
      { wrapper: wrapper(queryClient, client) },
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(roomSurface.pinnedMessages),
      }),
    );

    const searchBox = await screen.findByRole("searchbox", {
      name: translate(roomSurface.searchPinnedMessages),
    });
    expect(
      screen.queryByRole("button", {
        name: translate(roomSurface.retryPinnedMessages),
      }),
    ).toBeNull();

    // Searching by author matches the null-raw_message pin and highlights without throwing.
    fireEvent.change(searchBox, { target: { value: "Alice" } });
    expect(screen.getByText("Alice")).toBeVisible();

    // Searching by body matches the null-author pin without throwing.
    fireEvent.change(searchBox, { target: { value: "Release" } });
    expect(screen.getByText(/checklist/)).toBeVisible();
  });

  it("renders empty state when Go returns items: null instead of failing into retry", async () => {
    const { client, queryClient } = setup((server) =>
      server.on("GET", pinsPath, () => ({ items: null })),
    );

    render(
      <PinnedMessagesControl
        onJump={vi.fn()}
        roomId="room-1"
        roomName="Design"
        tenantId="tenant-1"
      />,
      { wrapper: wrapper(queryClient, client) },
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(roomSurface.pinnedMessages),
      }),
    );

    expect(
      await screen.findByText(translate(roomSurface.noPinnedMessages)),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", {
        name: translate(roomSurface.retryPinnedMessages),
      }),
    ).toBeNull();
  });

  it("still fails closed when a pin belongs to a different tenant or room", async () => {
    const { client, queryClient } = setup((server) =>
      server.on("GET", pinsPath, () =>
        pinList([
          {
            message: message({
              author: {
                display_name: "Mallory",
                id: "human-2",
                kind: "human",
                tenant_id: "tenant-other",
              },
              id: "message-cross-tenant",
            }),
            pinned_at: "2026-10-09T08:00:00.000Z",
            pinned_by_actor_id: "human-2",
          },
        ]),
      ),
    );

    await expect(
      queryClient.fetchQuery(
        roomPinsQueryOptions(client, "tenant-1", "room-1"),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
