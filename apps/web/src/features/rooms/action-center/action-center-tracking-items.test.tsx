import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomChat } from "../chat/room-chat";
import {
  message as makeMessage,
  TestRoomChrome,
} from "../chat/room-chat.fixtures";
import { ActionCenterDrawer } from "./action-center-drawer";
import { LiveCenterPanel } from "./live-center-panel";
import { resolveTrackingItemSourceLink } from "./live-center-rows";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-26T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-26T10:00:00Z",
    ...overrides,
  };
}

describe("ActionCenterDrawer due_tracking_items (#924)", () => {
  it("renders active and snoozed due_tracking_items with source links and tracking_item snooze/unsnooze actions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const snoozeCalls: Array<{ itemId: string; itemKind: string }> = [];
    const unsnoozeCalls: Array<{ itemId: string; itemKind: string }> = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 1, waiting: 0 },
        decisions: [],
        due_tracking_items: [
          {
            content: "Send signed contract to vendor",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-04T10:00:00Z",
            due_text: "Today 10:00",
            id: "ti-active-1",
            kind: "todo" as const,
            overdue: true,
            snoozed: false,
            source_ref: "teamhub://rooms/room-ops/messages/msg-contract",
            updated_at: "2026-12-04T09:00:00Z",
          },
          {
            content: "Confirm Q4 budget with finance",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-05T10:00:00Z",
            due_text: "Tomorrow 10:00",
            id: "ti-snoozed-1",
            kind: "question" as const,
            overdue: false,
            snoozed: true,
            snoozed_until: "2026-12-06T09:00:00Z",
            source_ref: "Meetings/2026/12/04/Finance",
            updated_at: "2026-12-04T09:00:00Z",
          },
        ],
        generated_at: "2026-12-04T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
        ({ body }) => {
          const input = body as {
            item_id: string;
            item_kind: string;
            snoozed_until: string;
          };
          snoozeCalls.push({
            itemId: input.item_id,
            itemKind: input.item_kind,
          });
          return {
            item_id: input.item_id,
            item_kind: input.item_kind,
            snoozed_until: input.snoozed_until,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
        ({ body }) => {
          const input = body as { item_id: string; item_kind: string };
          unsnoozeCalls.push({
            itemId: input.item_id,
            itemKind: input.item_kind,
          });
          return {
            item_id: input.item_id,
            item_kind: input.item_kind,
          };
        },
      );

    const opsRoom = makeRoom("room-ops", { name: "Release Ops" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              currentActorId={ownerActorId}
              failedRoomIds={[]}
              onClose={vi.fn()}
              rooms={[opsRoom]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const activeRow = await screen.findByTestId(
      "live-center-tracking-ti-active-1",
    );
    expect(
      within(activeRow).getByText("Send signed contract to vendor"),
    ).toBeVisible();
    expect(within(activeRow).getByText("Overdue")).toBeVisible();
    expect(within(activeRow).getByText("To-do")).toBeVisible();
    expect(
      within(activeRow).getByRole("link", {
        name: "Open source for Send signed contract to vendor",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-ops/chat?message=msg-contract`,
    );

    fireEvent.click(
      within(activeRow).getByRole("button", {
        name: "Snooze Send signed contract to vendor",
      }),
    );
    fireEvent.click(
      within(activeRow).getByRole("button", { name: "Snooze until 1 hour" }),
    );
    await waitFor(() =>
      expect(snoozeCalls).toEqual([
        { itemId: "ti-active-1", itemKind: "tracking_item" },
      ]),
    );

    const snoozedRow = await screen.findByTestId(
      "live-center-tracking-ti-snoozed-1",
    );
    expect(
      within(snoozedRow).getByText("Confirm Q4 budget with finance"),
    ).toBeVisible();
    expect(
      within(snoozedRow).getByRole("link", {
        name: "Open source for Confirm Q4 budget with finance",
      }),
    ).toHaveAttribute("href", `/t/${tenantId}/library?tab=meetings`);

    fireEvent.click(
      within(snoozedRow).getByRole("button", {
        name: "Unsnooze Confirm Q4 budget with finance",
      }),
    );
    await waitFor(() =>
      expect(unsnoozeCalls).toEqual([
        { itemId: "ti-snoozed-1", itemKind: "tracking_item" },
      ]),
    );
  });

  it("resolves room, thread, session evidence, dated pocket note, document, work item, and wiki source_refs accurately", () => {
    const tenantId = "tenant-northstar";
    const roomsById = new Map<string, TeamHubRoomListItem>([
      ["room-ops", makeRoom("room-ops", { name: "Release Ops" })],
      [
        "room-thread-1",
        makeRoom("room-thread-1", {
          kind: "thread",
          name: "Deploy thread",
          parent_room_id: "room-ops",
          root_message_id: "msg-root-1",
        }),
      ],
    ]);

    expect(
      resolveTrackingItemSourceLink(
        "teamhub://rooms/room-ops/messages/msg-42",
        tenantId,
        roomsById,
      ),
    ).toEqual({
      external: false,
      href: `/t/${tenantId}/rooms/room-ops/chat?message=msg-42`,
      label: "Release Ops",
    });

    expect(
      resolveTrackingItemSourceLink(
        "teamhub://rooms/room-thread-1/messages/msg-reply-9",
        tenantId,
        roomsById,
      ),
    ).toEqual({
      external: false,
      href: `/t/${tenantId}/rooms/room-ops/chat?thread=msg-root-1&message=msg-reply-9`,
      label: "Deploy thread",
    });

    expect(
      resolveTrackingItemSourceLink(
        "teamhub://room/room-ops/msg/msg-singular",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/rooms/room-ops/chat?message=msg-singular`);

    expect(
      resolveTrackingItemSourceLink(
        "room:room-ops/messages/msg-short",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/rooms/room-ops/chat?message=msg-short`);

    expect(
      resolveTrackingItemSourceLink(
        "room:room-ops:message:msg-colon",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/rooms/room-ops/chat?message=msg-colon`);

    expect(
      resolveTrackingItemSourceLink("room_1/msg_9", tenantId, roomsById)?.href,
    ).toBe(`/t/${tenantId}/rooms/room_1/chat?message=msg_9`);

    expect(
      resolveTrackingItemSourceLink(
        "evidence/2026-12-14/sessions/room-ops.md",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/rooms/room-ops/chat`);

    expect(
      resolveTrackingItemSourceLink(
        "evidence/2026-12-14/sessions/pocket-note.md",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-12-14`);

    expect(
      resolveTrackingItemSourceLink(
        "agent_1/evidence/2026-12-14/sessions/recordings/rec-1.md",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-12-14`);

    expect(
      resolveTrackingItemSourceLink(
        "pocket_note:2026-12-04",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-12-04`);

    expect(
      resolveTrackingItemSourceLink(
        "teamhub://pocket-notes/2026-12-04",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-12-04`);

    expect(
      resolveTrackingItemSourceLink("Daily/2026-12-04.md", tenantId, roomsById)
        ?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-12-04`);

    expect(
      resolveTrackingItemSourceLink(
        "memory:daily_report:2026-11-16",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/day?date=2026-11-16`);

    expect(
      resolveTrackingItemSourceLink(
        "memory:weekly_report:2026-11-16",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/library/week`);

    expect(
      resolveTrackingItemSourceLink(
        "teamhub://documents/doc-7/versions/ver-2",
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/documents/doc-7`);

    expect(
      resolveTrackingItemSourceLink("work_item:wi-55", tenantId, roomsById)
        ?.href,
    ).toBe(`/t/${tenantId}/work-items/wi-55`);

    expect(
      resolveTrackingItemSourceLink("meeting:meet-12", tenantId, roomsById)
        ?.href,
    ).toBe(`/t/${tenantId}/library/meetings?entry=meet-12`);

    expect(
      resolveTrackingItemSourceLink("wiki:clients", tenantId, roomsById)?.href,
    ).toBe(`/t/${tenantId}/library/wiki/clients`);

    expect(
      resolveTrackingItemSourceLink(
        `/t/${tenantId}/rooms/room-ops/chat?message=msg-internal`,
        tenantId,
        roomsById,
      )?.href,
    ).toBe(`/t/${tenantId}/rooms/room-ops/chat?message=msg-internal`);

    // Cross-tenant paths are rejected outright (consistent with Activity
    // Popover), while unknown protocol-relative paths fall back safely.
    expect(
      resolveTrackingItemSourceLink(
        "/t/other-tenant/rooms/room-ops/chat",
        tenantId,
        roomsById,
      ),
    ).toBeNull();
    expect(
      resolveTrackingItemSourceLink("//evil.example/phish", tenantId, roomsById)
        ?.href,
    ).toBe(`/t/${tenantId}/library/remembered`);
  });

  it("re-scrolls and replays focus highlight on 1st click, scroll away, 2nd click on the same card, and cross-card clicks", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const allRoom = makeRoom("room-all", { name: "All Hands" });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 2, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [
          {
            content: "Review launch checklist",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-04T10:00:00Z",
            due_text: "Yesterday 18:00",
            id: "ti-card-1",
            kind: "todo" as const,
            overdue: true,
            snoozed: false,
            source_ref: "teamhub://rooms/room-all/messages/message-2",
            updated_at: "2026-12-04T09:00:00Z",
          },
          {
            content: "Verify wiki clients refresh",
            created_at: "2026-12-04T08:30:00Z",
            due_at: "2026-12-04T11:00:00Z",
            due_text: "Today 21:00",
            id: "ti-card-2",
            kind: "todo" as const,
            overdue: true,
            snoozed: false,
            source_ref: "teamhub://rooms/room-all/messages/message-3",
            updated_at: "2026-12-04T09:30:00Z",
          },
        ],
        generated_at: "2026-12-04T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    const scrolledMessageIds: string[] = [];
    const scrollIntoViewSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.messageId) {
          scrolledMessageIds.push(this.dataset.messageId);
          const timeline = this.closest<HTMLElement>(
            '[aria-label="Room timeline"]',
          );
          if (timeline) {
            timeline.scrollTop =
              this.dataset.messageId === "message-2" ? 320 : 540;
          }
        }
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const router = createMemoryRouter(
      [
        {
          element: (
            <div style={{ display: "flex" }}>
              <LiveCenterPanel
                activeRoomId="room-all"
                currentActorId={ownerActorId}
                failedRoomIds={[]}
                mode="sidebar"
                rooms={[allRoom]}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
              <TestRoomChrome>
                <Suspense fallback={<div>Loading room…</div>}>
                  <RoomChat />
                </Suspense>
              </TestRoomChrome>
            </div>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/room-all/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText(/Reviewed the checklist/);
      const card1 = await screen.findByTestId("live-center-tracking-ti-card-1");
      const card2 = screen.getByTestId("live-center-tracking-ti-card-2");
      const openSource1 = within(card1).getByRole("link", {
        name: "Open source for Review launch checklist",
      });
      const openSource2 = within(card2).getByRole("link", {
        name: "Open source for Verify wiki clients refresh",
      });

      // 1st click on Card 1: scrolls to message-2 and highlights it.
      fireEvent.click(openSource1);
      await waitFor(() => expect(scrolledMessageIds).toEqual(["message-2"]));
      const timeline = screen.getByLabelText("Room timeline");
      expect(timeline.scrollTop).toBe(320);
      const msg2 = screen
        .getAllByRole("article")
        .find((el) => el.dataset.messageId === "message-2")!;
      expect(msg2).toHaveAttribute("data-focused-message", "true");
      expect(msg2).toHaveClass("message-row-focused");
      const firstPulse = msg2.getAttribute("data-focus-pulse");
      const firstNonce = Number(msg2.getAttribute("data-focus-nonce"));
      expect(firstNonce).toBeGreaterThan(0);

      // User scrolls away manually.
      timeline.scrollTop = 20;
      fireEvent.scroll(timeline);
      expect(timeline.scrollTop).toBe(20);

      // 2nd click on the SAME Card 1: MUST re-scroll to message-2 and flip highlight pulse!
      fireEvent.click(openSource1);
      await waitFor(() =>
        expect(scrolledMessageIds).toEqual(["message-2", "message-2"]),
      );
      expect(timeline.scrollTop).toBe(320);
      expect(msg2.getAttribute("data-focus-pulse")).not.toBe(firstPulse);
      expect(Number(msg2.getAttribute("data-focus-nonce"))).toBeGreaterThan(
        firstNonce,
      );

      // Click Card 2 -> jumps to message-3; click Card 1 -> jumps back to message-2.
      fireEvent.click(openSource2);
      await waitFor(() =>
        expect(scrolledMessageIds).toEqual([
          "message-2",
          "message-2",
          "message-3",
        ]),
      );
      expect(timeline.scrollTop).toBe(540);
      const msg3 = screen
        .getAllByRole("article")
        .find((el) => el.dataset.messageId === "message-3")!;
      expect(msg3).toHaveAttribute("data-focused-message", "true");

      fireEvent.click(openSource1);
      await waitFor(() =>
        expect(scrolledMessageIds).toEqual([
          "message-2",
          "message-2",
          "message-3",
          "message-2",
        ]),
      );
      expect(timeline.scrollTop).toBe(320);
    } finally {
      scrollIntoViewSpy.mockRestore();
      cleanup();
      queryClient.clear();
    }
  });

  it("loads an older off-page tracking source message without top-pagination yank and re-focuses it on 2nd click", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const allRoom = makeRoom("room-all", { name: "All Hands" });

    let listPageCalls = 0;
    const olderSource = makeMessage(
      "msg-older-source",
      "Ancient source message outside page 1.",
    );
    let resolveOlderSource!: (value: TeamHubMessage) => void;
    const olderSourcePromise = new Promise<TeamHubMessage>((resolve) => {
      resolveOlderSource = resolve;
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => {
        listPageCalls += 1;
        return {
          items: [
            makeMessage("msg-recent-1", "Recent message 1"),
            makeMessage("msg-recent-2", "Recent message 2"),
          ],
          page: { has_more: true, next_cursor: "cursor-page-2" },
          snapshot_room_seq: 10,
        };
      })
      .on(
        "GET",
        "/v0/rooms/{roomId}/messages/{messageId}",
        () => olderSourcePromise,
      )
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [
          {
            content: "Follow up on older contract",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-04T10:00:00Z",
            due_text: "Yesterday",
            id: "ti-old-1",
            kind: "todo" as const,
            overdue: true,
            snoozed: false,
            source_ref: "teamhub://rooms/room-all/messages/msg-older-source",
            updated_at: "2026-12-04T09:00:00Z",
          },
        ],
        generated_at: "2026-12-04T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    const scrolledIds: string[] = [];
    const scrollIntoViewSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.messageId) {
          scrolledIds.push(this.dataset.messageId);
          const timeline = this.closest<HTMLElement>(
            '[aria-label="Room timeline"]',
          );
          if (timeline) timeline.scrollTop = 0;
        }
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <div style={{ display: "flex" }}>
              <LiveCenterPanel
                activeRoomId="room-all"
                currentActorId={ownerActorId}
                failedRoomIds={[]}
                mode="sidebar"
                rooms={[allRoom]}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
              <TestRoomChrome>
                <Suspense fallback={<div>Loading room…</div>}>
                  <RoomChat />
                </Suspense>
              </TestRoomChrome>
            </div>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/room-all/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Recent message 2");
      const callsBeforeJump = listPageCalls;
      const openSource = await screen.findByRole("link", {
        name: "Open source for Follow up on older contract",
      });

      // 1st click: programmatic scrollTop = 0 while loading must not trigger older-page prepend.
      fireEvent.click(openSource);
      const timeline = screen.getByLabelText("Room timeline");
      fireEvent.scroll(timeline);
      expect(listPageCalls).toBe(callsBeforeJump);

      // Async message resolves into focused LinkedSourceMessagePanel and positions cleanly.
      await act(async () => resolveOlderSource(olderSource));
      const linkedRegion = await screen.findByRole("region", {
        name: "Linked source Message",
      });
      await waitFor(() => expect(scrolledIds).toEqual(["msg-older-source"]));
      const linkedArticle = within(linkedRegion).getByRole("article");
      expect(linkedArticle).toHaveAttribute("data-focused-message", "true");
      expect(linkedArticle).toHaveClass("message-row-focused");
      const firstNonce = Number(linkedArticle.getAttribute("data-focus-nonce"));
      expect(firstNonce).toBeGreaterThan(0);

      // User scrolls down away from LinkedSourceMessagePanel, then clicks Open source a 2nd time.
      timeline.scrollTop = 600;
      fireEvent.scroll(timeline);
      fireEvent.click(openSource);
      await waitFor(() =>
        expect(scrolledIds).toEqual(["msg-older-source", "msg-older-source"]),
      );
      expect(timeline.scrollTop).toBe(0);
      expect(
        Number(linkedArticle.getAttribute("data-focus-nonce")),
      ).toBeGreaterThan(firstNonce);
    } finally {
      resolveOlderSource(olderSource);
      scrollIntoViewSpy.mockRestore();
      cleanup();
      queryClient.clear();
    }
  });
});
