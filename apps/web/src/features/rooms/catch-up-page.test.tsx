import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { CatchUpPage } from "./catch-up-page";
import { beginCatchUp, readCatchUpWalk, writeCatchUpWalk } from "./catch-up";

afterEach(() => {
  window.sessionStorage.clear();
  clearToasts();
});

function room(
  id: string,
  name: string,
  unreadMessages: number,
  preview = "",
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_message: preview
      ? {
          author: {
            display_name: "Mina",
            id: "actor-mina",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-07-24T10:00:00Z",
          id: `message-${id}`,
          raw_message: preview,
          room_seq: 2,
        }
      : undefined,
    latest_room_seq: 2,
    name,
    read_through_room_seq: unreadMessages ? 1 : 2,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: unreadMessages,
    updated_at: "2026-07-24T10:00:00Z",
  };
}

function renderPage(items: TeamHubRoomListItem[]) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
    items,
    page: { has_more: false },
  }));
  const router = createMemoryRouter(
    [
      {
        element: <CatchUpPage />,
        path: "/t/:tenantId/rooms/catch-up",
      },
      {
        element: <div>Chat</div>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return router;
}

describe("Catch up", () => {
  it.each([0, 1])(
    "reconciles a stale queue at index %i before showing its first card",
    async (index) => {
      const old = room("old", "Old", 7);
      const kept = room("kept", "Kept", 2);
      writeCatchUpWalk("account-jenny", "tenant-northstar", {
        ...beginCatchUp([old, kept]),
        index,
      });
      renderPage([room("old", "Old", 0), kept, room("new", "New", 3)]);
      expect(
        await screen.findByRole("heading", { name: "Kept" }),
      ).toBeVisible();
      expect(screen.getByText("2 left")).toBeVisible();
      expect(screen.getByRole("tab", { name: /All.*2/ })).toBeVisible();
      expect(screen.getByText("1 of 2")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      expect(screen.getByRole("heading", { name: "New" })).toBeVisible();
    },
  );
  it("walks the frozen chats and still has them after their badges would clear", async () => {
    const router = renderPage([
      room("room-notes", "Notes", 2, "Ship the brief"),
      room("room-launch", "Launch", 1, "Call Mom"),
      room("room-quiet", "Quiet", 0),
    ]);

    expect(await screen.findByRole("heading", { name: "Notes" })).toBeVisible();
    const backLink = screen.getByRole("link", { name: "Back to chats" });
    expect(backLink).toHaveAttribute("href", "/t/tenant-northstar/rooms");
    expect(
      backLink.compareDocumentPosition(
        screen.getByRole("heading", { level: 1, name: "Catch up" }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("1 of 2")).toBeVisible();
    expect(screen.getByText("Ship the brief")).toBeVisible();
    expect(screen.getByText("2 new messages when you started")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-notes/chat",
    );

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Launch" })).toBeVisible();
    expect(screen.getByText("2 of 2")).toBeVisible();

    fireEvent.click(screen.getByRole("link", { name: "Open" }));
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-launch/chat",
    );
    expect(
      readCatchUpWalk("account-jenny", "tenant-northstar")?.rooms.map(
        (item) => item.name,
      ),
    ).toEqual(["Notes", "Launch"]);

    renderPage([
      room("room-notes", "Notes", 0),
      room("room-launch", "Launch", 0),
    ]);
    expect(
      await screen.findByRole("heading", { name: "Launch" }),
    ).toBeVisible();
    expect(screen.getByText("0 left")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(
      screen.getByRole("heading", { name: "You're caught up" }),
    ).toBeVisible();
    expect(screen.getByText("You walked 2 chats.")).toBeVisible();
    expect(screen.getByText("Notes")).toBeVisible();
  });

  it("keeps the finished walk on today's note", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [room("room-notes", "Notes", 1, "Ship the brief")],
      page: { has_more: false },
    }));
    let saved = "";
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [
        {
          date: "2026-07-24",
          text: "Morning",
          updated_at: "2026-07-24T08:00:00Z",
        },
      ],
      page: { has_more: false },
      today: "2026-07-24",
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      ({ body }) => {
        saved = (body as { text: string }).text;
        return {
          date: "2026-07-24",
          text: saved,
          updated_at: "2026-07-24T11:00:00Z",
        };
      },
    );
    const router = createMemoryRouter(
      [
        { element: <CatchUpPage />, path: "/t/:tenantId/rooms/catch-up" },
        {
          element: <div>Chat</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("heading", { name: "Notes" })).toBeVisible();
    expect(screen.getByText("1 left")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Keep this in today's note" }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Kept in today's note.",
    );
    await waitFor(() =>
      expect(saved).toBe("Morning\n\nCaught up\n\n- Notes: Ship the brief"),
    );
  });

  it("says there is nothing new when no chat is waiting", async () => {
    renderPage([room("room-quiet", "Quiet", 0)]);
    expect(
      await screen.findByRole("heading", { name: "You're caught up" }),
    ).toBeVisible();
    expect(screen.getByText("No chats have new messages.")).toBeVisible();
  });

  it("starts a fresh walk when a stored walk is already finished and new messages exist", async () => {
    writeCatchUpWalk("account-jenny", "tenant-northstar", {
      index: 1,
      rooms: [
        {
          id: "room-old",
          name: "Old chat",
          preview: "Yesterday",
          unreadMentions: 0,
          unreadMessages: 1,
        },
      ],
    });

    renderPage([
      room("room-fresh-a", "Design", 2, "Ready for review"),
      room("room-fresh-b", "Launch", 1, "Updated date"),
    ]);

    expect(
      await screen.findByRole("heading", { name: "Design" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Launch" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByRole("heading", { name: "Design" })).toBeVisible();
  });

  it("marks a room read via TeamHub read-state API and advances to the next card", async () => {
    const runtime = createTestTeamHubRuntime();
    const readCalls: Array<{ roomId: string; throughRoomSeq: number }> = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        room("room-notes", "Notes", 2, "Ship the brief"),
        room("room-launch", "Launch", 1, "Call Mom"),
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/read-state",
      ({ body, params }) => {
        const throughRoomSeq = (body as { through_room_seq: number })
          .through_room_seq;
        readCalls.push({
          roomId: params.roomId ?? "",
          throughRoomSeq,
        });
        return {
          read_through_room_seq: throughRoomSeq,
          room_id: params.roomId,
        };
      },
    );
    const router = createMemoryRouter(
      [
        { element: <CatchUpPage />, path: "/t/:tenantId/rooms/catch-up" },
        {
          element: <div>Chat</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Notes" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Mark read & next" }));
    await waitFor(() =>
      expect(readCalls).toEqual([{ roomId: "room-notes", throughRoomSeq: 2 }]),
    );
    expect(screen.getByRole("heading", { name: "Launch" })).toBeVisible();

    // Switch style to Orbital Dial and verify gauge mounts.
    fireEvent.click(screen.getByRole("radio", { name: "Orbital Dial" }));
    expect(
      document.querySelector('[data-deck-visual="orbital-dial"]'),
    ).not.toBeNull();
  });

  it("survives Go JSON null latest_message.author and raw_message without crashing (#999)", async () => {
    const nullAuthorRoom: TeamHubRoomListItem = {
      ...room("room-null-author", "Null Author Room", 2, "Still visible"),
      latest_message: {
        author: null as unknown as NonNullable<
          TeamHubRoomListItem["latest_message"]
        >["author"],
        created_at: "2026-07-24T10:00:00Z",
        id: "msg-null-author",
        raw_message: "Still visible",
        room_seq: 2,
      },
    };
    const nullRawRoom: TeamHubRoomListItem = {
      ...room("room-null-raw", "Null Raw Room", 1),
      latest_message: {
        author: {
          display_name: "Mina",
          id: "actor-mina",
          kind: "human",
          tenant_id: "tenant-northstar",
        },
        created_at: "2026-07-24T09:30:00Z",
        id: "msg-null-raw",
        raw_message: null as unknown as string,
        room_seq: 2,
      },
    };

    renderPage([nullAuthorRoom, nullRawRoom]);

    expect(
      await screen.findByRole("heading", { name: "Null Author Room" }),
    ).toBeVisible();
    expect(screen.getByText("Unknown member")).toBeVisible();
    expect(screen.getByText("Still visible")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(
      screen.getByRole("heading", { name: "Null Raw Room" }),
    ).toBeVisible();
  });

  it("surfaces HTTP 500 failure on Mark all read, preserves unread queue, and allows retry (#999)", async () => {
    const runtime = createTestTeamHubRuntime();
    let failAll = true;
    const calledRooms: string[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        room("room-a", "Alpha", 2, "First update"),
        room("room-b", "Beta", 1, "Second update"),
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/read-state",
      ({ body, params }) => {
        calledRooms.push(params.roomId ?? "");
        if (failAll) {
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "Database down");
        }
        const throughRoomSeq = (body as { through_room_seq: number })
          .through_room_seq;
        return {
          read_through_room_seq: throughRoomSeq,
          room_id: params.roomId,
        };
      },
    );

    const router = createMemoryRouter(
      [{ element: <CatchUpPage />, path: "/t/:tenantId/rooms/catch-up" }],
      { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    const confirmButtons = await screen.findAllByRole("button", {
      name: "Mark all read",
    });
    fireEvent.click(confirmButtons.at(-1)!);

    // Must show error banner + danger toast, NOT celebrate Inbox Zero!
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not mark 2 Rooms as read. Try again.",
    );
    expect(screen.queryByTestId("catch-up-inbox-zero")).toBeNull();
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeVisible();
    expect(getToastsSnapshot().at(-1)?.tone).toBe("danger");
    expect(calledRooms).toHaveLength(2);

    // Retry after backend recovers -> now succeeds and enters Inbox Zero.
    failAll = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("catch-up-inbox-zero")).toBeVisible();
    expect(getToastsSnapshot().at(-1)?.tone).toBe("success");
    expect(calledRooms).toHaveLength(4);
  });

  it("handles partial Mark all read failure honestly by keeping only failed Rooms pending (#999)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        room("room-ok", "Alpha", 2, "First update"),
        room("room-fail", "Beta", 1, "Second update"),
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/read-state",
      ({ body, params }) => {
        if (params.roomId === "room-fail") {
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "Fail Beta");
        }
        const throughRoomSeq = (body as { through_room_seq: number })
          .through_room_seq;
        return {
          read_through_room_seq: throughRoomSeq,
          room_id: params.roomId,
        };
      },
    );

    const router = createMemoryRouter(
      [{ element: <CatchUpPage />, path: "/t/:tenantId/rooms/catch-up" }],
      { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    const confirmButtons = await screen.findAllByRole("button", {
      name: "Mark all read",
    });
    fireEvent.click(confirmButtons.at(-1)!);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "1 marked read, 1 failed. Failed Rooms stay in your queue.",
    );
    expect(screen.queryByTestId("catch-up-inbox-zero")).toBeNull();
    // Advances to the remaining failed room ("Beta").
    expect(screen.getByRole("heading", { name: "Beta" })).toBeVisible();
  });

  it("guards E shortcut against concurrent double-fire and closes Quick Peek on first Escape (#1000)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirst!: () => void;
    let requestCount = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        room("room-notes", "Notes", 2, "Ship the brief"),
        room("room-launch", "Launch", 1, "Call Mom"),
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/read-state",
      ({ body, params }) => {
        requestCount += 1;
        const throughRoomSeq = (body as { through_room_seq: number })
          .through_room_seq;
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              read_through_room_seq: throughRoomSeq,
              room_id: params.roomId,
            });
        });
      },
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
      page: { has_more: false },
    }));

    const router = createMemoryRouter(
      [
        { element: <CatchUpPage />, path: "/t/:tenantId/rooms/catch-up" },
        { element: <div>Rooms Index</div>, path: "/t/:tenantId/rooms" },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/catch-up"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Notes" })).toBeVisible();

    // Open Quick Peek, press Escape once -> closes Quick Peek without leaving page.
    fireEvent.click(screen.getByTestId("room-quick-peek-toggle"));
    expect(await screen.findByTestId("room-quick-peek")).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("room-quick-peek")).toBeNull();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/catch-up",
    );

    // Press E twice rapidly while the first request is still pending -> only 1 request fires.
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(requestCount).toBe(1));
    expect(requestCount).toBe(1);

    resolveFirst();

    // Second Escape with Quick Peek closed navigates back to /rooms.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/t/tenant-northstar/rooms"),
    );
  });
});
