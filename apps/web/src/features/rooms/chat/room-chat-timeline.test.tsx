import { defineGlobalProperty } from "@/test/global-properties";
import { type TestRouteHandler } from "@/test/teamhub-test-server";
import { type InfiniteData } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
} from "@/features/teamhub/teamhub-types";

import { writeRoomComposerDraft } from "../room-drafts";
import { roomMessagesQueryKey } from "../room-queries";

import { browserRoomMessageOutbox } from "./room-message-outbox";
import {
  renderRoomChat,
  repliedRunScenario,
  restoreProperty,
  createTestStorage,
  withoutRealtime,
  appendCommittedMessage,
  message,
  testQueryClient,
  createTestTeamHubRuntime,
  listRoomMessages,
  openPanelTab,
} from "./room-chat.fixtures";

beforeEach(() => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

describe("Room Chat", () => {
  beforeEach(async () => {
    openPanelTab.mockReset();
    await browserRoomMessageOutbox.clearAccount("account-jenny");
  });

  it("loads a linked source Message even when it is outside recent history", async () => {
    const runtime = createTestTeamHubRuntime();

    const sourceMessage = message(
      "message-source",
      "This exact Message published the selected File.",
    );
    const getMessage = vi.fn<TestRouteHandler>(() => sourceMessage);
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}",
      getMessage,
    );

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-all/chat?message=message-source",
    );

    await screen.findByRole("region", {
      name: "Linked source Message",
    });
    await screen.findByText("This exact Message published the selected File.");
    const linkedSource = screen.getByRole("region", {
      name: "Linked source Message",
    });
    await waitFor(() =>
      expect(
        within(linkedSource).getByText(
          "This exact Message published the selected File.",
        ),
      ).toBeVisible(),
    );
    expect(
      within(linkedSource).getByRole("button", { name: "Copy message" }),
    ).toBeVisible();
    fireEvent.click(
      within(linkedSource).getByRole("button", {
        name: "Reply to message",
      }),
    );
    const selectedContext = await screen.findByLabelText(
      "Selected reply context",
    );
    expect(selectedContext).toHaveTextContent(
      "This exact Message published the selected File.",
    );

    fireEvent.click(
      within(linkedSource).getByRole("button", { name: "Reply to message" }),
    );
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Message Room").value,
    ).toContain("@Codex");
    fireEvent.click(
      within(selectedContext).getByRole("button", {
        name: "Remove Codex from reply context",
      }),
    );
    expect(getMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { messageId: "message-source", roomId: "room-all" },
      }),
    );
    cleanup();
  });

  it("positions an independently loaded linked source without changing recent history", async () => {
    const runtime = createTestTeamHubRuntime();

    const queryClient = testQueryClient();
    const source = message("message-source", "Independently loaded source.");
    let resolveSource!: (value: TeamHubMessage) => void;
    const sourceRequest = new Promise<TeamHubMessage>((resolve) => {
      resolveSource = resolve;
    });
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}",
      () => sourceRequest,
    );
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const positioned: string[] = [];
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.messageId === source.id) {
          positioned.push(source.id);
          const timeline = this.closest<HTMLElement>(
            '[aria-label="Room timeline"]',
          );
          timeline!.scrollTop = 400;
        }
      });
    try {
      await renderRoomChat(
        runtime,
        queryClient,
        "/t/tenant-northstar/rooms/room-all/chat?message=message-source",
      );
      await screen.findByText(/Reviewed the checklist/);
      const key = roomMessagesQueryKey("tenant-northstar", "room-all");
      const recentHistory =
        queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(key);
      expect(recentHistory).toBeDefined();
      expect(positioned).toEqual([]);
      await act(async () => resolveSource(source));
      await screen.findByText(source.raw_message);
      await waitFor(() => expect(positioned).toEqual([source.id]));
      expect(queryClient.getQueryData(key)).toBe(recentHistory);

      const timeline = screen.getByLabelText("Room timeline");
      timeline.scrollTop = 150;
      fireEvent.scroll(timeline);
      appendCommittedMessage(
        queryClient,
        message("message-after-link", "A later message."),
      );
      await screen.findByText("A later message.");
      expect(positioned).toEqual([source.id]);
      expect(timeline.scrollTop).toBe(150);
    } finally {
      resolveSource(source);
      scrollIntoView.mockRestore();
      vi.restoreAllMocks();
      cleanup();
      queryClient.clear();
    }
  });

  it("scrolls to a linked Message in the timeline instead of pinning a source card", async () => {
    const runtime = createTestTeamHubRuntime();

    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    try {
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-all/chat?message=message-2",
      );

      await screen.findByText(/Reviewed the checklist/);
      const target = screen
        .getAllByRole("article")
        .find((article) =>
          article.textContent?.includes("Reviewed the checklist"),
        );
      expect(target).toBeDefined();
      expect(
        screen.queryByRole("region", { name: "Linked source Message" }),
      ).not.toBeInTheDocument();
      expect(target).toHaveAttribute("data-message-id", "message-2");
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    } finally {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: originalScrollIntoView,
      });
    }
  });

  it("keeps a linked source Message visible above a long timeline", async () => {
    const runtime = createTestTeamHubRuntime();

    runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () =>
      message("message-source", "This source Message must remain visible."),
    );
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLDivElement.prototype,
      "clientHeight",
    );
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLDivElement.prototype,
      "scrollHeight",
    );
    Object.defineProperty(HTMLDivElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 200,
    });
    Object.defineProperty(HTMLDivElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => 1_000,
    });

    try {
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-all/chat?message=message-source",
      );

      await screen.findByText("This source Message must remain visible.");
      expect(screen.getByLabelText("Room timeline").scrollTop).toBe(0);
    } finally {
      restoreProperty(
        HTMLDivElement.prototype,
        "clientHeight",
        originalClientHeight,
      );
      restoreProperty(
        HTMLDivElement.prototype,
        "scrollHeight",
        originalScrollHeight,
      );
    }
  });

  it("offers Copy and the same Thread action on every committed Message", async () => {
    const runtime = createTestTeamHubRuntime();

    const router = await renderRoomChat(runtime, testQueryClient());

    await screen.findByText(/Reviewed the checklist/);
    const activeRunMessage = screen
      .getAllByRole("article")
      .find((article) =>
        article.textContent?.includes("Reviewed the checklist"),
      );
    expect(activeRunMessage).toBeDefined();
    const copyButtons = screen.getAllByRole("button", {
      name: "Copy message",
    });
    const threadButtons = screen.getAllByRole("button", {
      name: "More message actions",
    });
    expect(
      screen.queryByRole("button", { name: "Reply to thread" }),
    ).toBeNull();
    expect(copyButtons.length).toBeGreaterThanOrEqual(4);
    expect(threadButtons.length).toBeGreaterThanOrEqual(4);

    fireEvent.click(
      within(activeRunMessage!).getByRole("button", {
        name: "More message actions",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    await waitFor(() =>
      expect(
        runtime.server
          .requestsTo("POST", "/v0/rooms/{roomId}/messages/{messageId}/thread")
          .map((request) => new URL(request.url).pathname),
      ).toContain("/v0/rooms/room-all/messages/message-2/thread"),
    );
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({
          anchorMessageId: "message-2",
          kind: "thread",
        }),
      ),
    );
    expect(router.state.location.search).toBe("");
    openPanelTab.mockClear();

    const ordinaryMessage = screen
      .getByText(/Keep the first release focused/)
      .closest("article")!;
    fireEvent.click(
      within(ordinaryMessage).getByRole("button", {
        name: "More message actions",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({
          anchorMessageId: "message-4",
          kind: "thread",
        }),
      ),
    );
    expect(router.state.location.search).toBe("");
  });

  it("keeps Human avatars static while names mention and Agent avatars open Agent info", async () => {
    const runtime = createTestTeamHubRuntime();

    const router = await renderRoomChat(runtime, testQueryClient());

    await screen.findByText(/I moved the launch notes/);
    const mayaMessage = screen
      .getAllByRole("article")
      .find((article) =>
        article.textContent?.includes("I moved the launch notes"),
      );
    expect(mayaMessage).toBeDefined();
    fireEvent.click(
      within(mayaMessage!).getByRole("button", { name: "Maya Chen" }),
    );
    expect(
      await screen.findByRole("textbox", { name: "Message Room" }),
    ).toHaveValue("@Maya Chen ");
    expect(router.state.location.search).toBe("");

    const avatar = within(mayaMessage!).getByRole("img", {
      name: "Maya Chen avatar",
    });
    expect(avatar.closest("button, a, [role=button]")).toBeNull();
    fireEvent.click(avatar);
    expect(router.state.location.search).toBe("");
    expect(
      within(mayaMessage!).queryByRole("button", {
        name: "Open Maya Chen profile",
      }),
    ).toBeNull();

    fireEvent.click(
      within(mayaMessage!).getByRole("button", {
        name: "More message actions",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "thread",
        }),
      ),
    );
    expect(router.state.location.search).toBe("");

    fireEvent.click(
      screen.getAllByRole("button", { name: "Open Codex status" })[0]!,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "View activity" }));
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "agentActivity",
          actorId: "actor-codex",
          title: "Codex",
        }),
      ),
    );
    expect(router.state.location.search).toBe("");
  });

  it("inserts an author mention once without replacing a saved draft", async () => {
    writeRoomComposerDraft(
      {
        accountId: "account-jenny",
        tenantId: "tenant-northstar",
        roomId: "room-all",
      },
      {
        body: "Draft for review",
        documentContexts: [],
        documentReferences: [],
        mentions: [],
        skillReferences: [],
      },
    );
    await renderRoomChat(createTestTeamHubRuntime(), testQueryClient());
    const message = await screen.findByText(/I moved the launch notes/);
    fireEvent.click(
      within(message.closest("article")!).getByRole("button", {
        name: "Maya Chen",
      }),
    );
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    expect(editor.value).toContain("Draft for review");
    expect(editor.value.match(/@Maya Chen/g)).toHaveLength(1);
    cleanup();
  });

  it("keeps local Thread inspection available in live mode", async () => {
    const fixture = createTestTeamHubRuntime();

    const runtime: TeamHubRuntime = {
      client: fixture.client,
      runStatuses: fixture.runStatuses,
      events: fixture.events,
    };

    await renderRoomChat(runtime, testQueryClient());

    await screen.findByText(/Reviewed the checklist/);
    expect(
      screen.getAllByRole("button", { name: "More message actions" }).length,
    ).toBeGreaterThanOrEqual(4);
    expect(screen.queryByLabelText("Agent Run")).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Lev8 GTM publication review"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Files view/)).not.toBeInTheDocument();

    const editor = screen.getByLabelText("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });
    expect(screen.getByRole("option", { name: /Maya Chen/ })).toBeVisible();
    expect(await screen.findByRole("option", { name: /Codex/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Jenny Bin/ })).toBeNull();
  });

  it("preserves the visible history position when an older page is prepended", async () => {
    const fixture = createTestTeamHubRuntime();

    const allMessages = await listRoomMessages(fixture, "room-all");
    let resolveOlder!: (page: TeamHubMessagePage) => void;
    const olderPage = new Promise<TeamHubMessagePage>((resolve) => {
      resolveOlder = resolve;
    });
    const listMessages = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce({
        items: allMessages.items.slice(2),
        page: { has_more: true, next_cursor: "older" },
        snapshot_room_seq: allMessages.snapshot_room_seq,
      })
      .mockReturnValueOnce(olderPage);
    fixture.server.on("GET", "/v0/rooms/{roomId}/messages", listMessages);
    const runtime = withoutRealtime(fixture);

    await renderRoomChat(runtime, testQueryClient());

    await screen.findByText(/Keep the first release focused/);
    const timeline = screen.getByLabelText("Room timeline");
    let scrollHeight = 400;
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    // Scrolling near the top loads the older page; there is no button.
    timeline.scrollTop = 100;
    fireEvent.scroll(timeline);
    expect(
      screen.queryByRole("button", { name: /Load earlier/ }),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(listMessages).toHaveBeenCalledTimes(2));
    expect(
      screen.getByRole("status", { name: "Loading earlier Messages" }),
    ).toBeVisible();
    scrollHeight = 620;
    resolveOlder({
      items: allMessages.items.slice(0, 2),
      page: { has_more: false },
      snapshot_room_seq: allMessages.snapshot_room_seq,
    });

    await screen.findByText(/I moved the launch notes/);
    await waitFor(() => expect(timeline.scrollTop).toBe(320));
  });

  it("positions initial history at the bottom before revealing the timeline", async () => {
    const fixture = createTestTeamHubRuntime();

    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLDivElement.prototype,
      "clientHeight",
    );
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLDivElement.prototype,
      "scrollHeight",
    );
    Object.defineProperty(HTMLDivElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 200,
    });
    Object.defineProperty(HTMLDivElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => 1_000,
    });

    try {
      await renderRoomChat(withoutRealtime(fixture), testQueryClient());

      const timeline = await screen.findByLabelText("Room timeline");
      expect(timeline).toHaveAttribute("data-initial-scroll-ready", "true");
      expect(timeline).not.toHaveClass("invisible");
      expect(timeline.scrollTop).toBe(1_000);
    } finally {
      restoreProperty(
        HTMLDivElement.prototype,
        "clientHeight",
        originalClientHeight,
      );
      restoreProperty(
        HTMLDivElement.prototype,
        "scrollHeight",
        originalScrollHeight,
      );
    }
  });

  it("keeps a realtime Message that arrives while an older page is loading", async () => {
    const fixture = createTestTeamHubRuntime();

    const allMessages = await listRoomMessages(fixture, "room-all");
    let resolveOlder!: (page: TeamHubMessagePage) => void;
    const olderPage = new Promise<TeamHubMessagePage>((resolve) => {
      resolveOlder = resolve;
    });
    const listMessages = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce({
        items: allMessages.items.slice(2),
        page: { has_more: true, next_cursor: "older" },
        snapshot_room_seq: allMessages.snapshot_room_seq,
      })
      .mockReturnValueOnce(olderPage);
    fixture.server.on("GET", "/v0/rooms/{roomId}/messages", listMessages);
    const queryClient = testQueryClient();

    await renderRoomChat(withoutRealtime(fixture), queryClient);

    await screen.findByText(/Keep the first release focused/);
    const timeline = screen.getByLabelText("Room timeline");
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      value: 400,
    });
    timeline.scrollTop = 0;
    fireEvent.scroll(timeline);
    await waitFor(() => expect(listMessages).toHaveBeenCalledTimes(2));
    appendCommittedMessage(queryClient, {
      ...message("message-realtime", "Arrived during pagination"),
      // Newer than fixture room-all messages so reconcile keeps it across page merge.
      created_at: "2026-08-12T12:00:00Z",
    });
    await waitFor(() =>
      expect(screen.getByText("Arrived during pagination")).toBeVisible(),
    );

    resolveOlder({
      items: allMessages.items.slice(0, 2),
      page: { has_more: false },
      snapshot_room_seq: allMessages.snapshot_room_seq,
    });

    await screen.findByText(/I moved the launch notes/);
    expect(screen.getByText("Arrived during pagination")).toBeVisible();
    expect(screen.getAllByText("Arrived during pagination")).toHaveLength(1);
  });

  it("follows new Messages only while the reader remains near the bottom", async () => {
    const fixture = createTestTeamHubRuntime();

    const runtime = withoutRealtime(fixture);
    const queryClient = testQueryClient();

    await renderRoomChat(runtime, queryClient);

    const timeline = await screen.findByLabelText("Room timeline");
    let scrollHeight = 500;
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    timeline.scrollTop = 100;
    fireEvent.scroll(timeline);

    scrollHeight = 550;
    appendCommittedMessage(queryClient, message("message-new-1", "First"));
    await screen.findByText("First");
    expect(timeline.scrollTop).toBe(100);

    timeline.scrollTop = 345;
    fireEvent.scroll(timeline);
    scrollHeight = 600;
    appendCommittedMessage(queryClient, message("message-new-2", "Second"));
    await screen.findByText("Second");
    await waitFor(() => expect(timeline.scrollTop).toBe(600));
  });

  it("scrolls to the bottom when the user sends their own message while scrolled away", async () => {
    const fixture = createTestTeamHubRuntime();
    fixture.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ body, params }) => ({
        ...message(
          "message-own-sent",
          (body as { raw_message: string }).raw_message,
        ),
        author: fixture.seed.identity.actors[0]!,
        room_id: params.roomId!,
      }),
    );
    const runtime = withoutRealtime(fixture);
    const queryClient = testQueryClient();

    await renderRoomChat(runtime, queryClient);

    const timeline = await screen.findByLabelText("Room timeline");
    let scrollHeight = 900;
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      value: 240,
    });
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    // Simulate expanding a long code block or reading earlier content so sticky-bottom is off.
    timeline.scrollTop = 120;
    fireEvent.scroll(timeline);
    expect(timeline.scrollTop).toBe(120);

    const composer = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(composer, {
      target: { value: "My newly sent message" },
    });
    scrollHeight = 1040;
    fireEvent.keyDown(composer, { key: "Enter" });

    await screen.findByText("My newly sent message");
    await waitFor(() => expect(timeline.scrollTop).toBe(1040));
  });

  it("does not force short-timeline layout reads during unrelated streaming updates when no older page exists", async () => {
    const scenario = repliedRunScenario();
    const queryClient = testQueryClient();

    await renderRoomChat(scenario.runtime, queryClient);

    const timeline = await screen.findByLabelText("Room timeline");
    let clientHeightReads = 0;
    let scrollHeightReads = 0;
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      get: () => {
        clientHeightReads += 1;
        return 400;
      },
    });
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 200;
      },
    });

    // Reset counts after initial render & scroll setup, then trigger 10 unrelated
    // RoomChat re-renders (same revision so progressVersion stays stable).
    clientHeightReads = 0;
    scrollHeightReads = 0;
    for (let tick = 1; tick <= 10; tick += 1) {
      scenario.publish({
        updated_at: `2026-10-20T02:00:${String(tick + 1).padStart(2, "0")}Z`,
      });
    }

    expect(clientHeightReads).toBe(0);
    expect(scrollHeightReads).toBe(0);
  });

  it("prevents horizontal scrollbar overflow on the room timeline across long markdown, tables, rate-limit notices, and room switches", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = testQueryClient();
    const richMarkdown = [
      "Long unbroken URL: https://example.com/" + "a".repeat(120),
      "",
      "| Column A | Column B | Column C | Column D | Column E |",
      "| --- | --- | --- | --- | --- |",
      "| Value 1 | Value 2 | Value 3 | Value 4 | Value 5 |",
      "",
      "- List item code block:",
      "  ```ts",
      `  const token = "${"x".repeat(120)}";`,
      "  ```",
    ].join("\n");

    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => ({
      items:
        params.roomId === "room-all"
          ? [
              {
                ...message("msg-rich-overflow", richMarkdown),
                room_seq: 1,
              },
            ]
          : [
              {
                ...message("msg-other-room", "Switched room message"),
                room_id: String(params.roomId),
                room_seq: 1,
              },
            ],
      page: { has_more: false },
      snapshot_room_seq: 1,
    }));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/run-statuses",
      ({ params }) => ({
        items: [
          {
            agent: {
              display_name: "Codex",
              id: "actor-codex",
              kind: "agent" as const,
            },
            created_at: "2026-10-20T02:00:00Z",
            event_ordinal: 1,
            failure: {
              code: "rate_limited" as const,
            },
            finished_at: "2026-10-20T02:00:05Z",
            id: `run-status-${String(params.roomId)}`,
            replied: false,
            revision: 1,
            room_id: String(params.roomId),
            run_id: `run-${String(params.roomId)}`,
            status: "aborted" as const,
            updated_at: "2026-10-20T02:00:05Z",
          },
        ],
        page: { has_more: false },
      }),
    );

    await renderRoomChat(
      runtime,
      queryClient,
      "/t/tenant-northstar/rooms/room-all/chat",
    );

    const timeline = await screen.findByLabelText("Room timeline");
    expect(timeline).toHaveClass(
      "room-timeline",
      "workspace-scrollbar",
      "min-w-0",
      "overflow-x-hidden",
      "overflow-y-scroll",
    );

    const readable = timeline.querySelector(":scope > .room-readable");
    expect(readable).toHaveClass("min-w-0");
    const list = timeline.querySelector(".room-message-list");
    expect(list).toHaveClass("min-w-0");

    // Wide Markdown tables still keep their dedicated internal horizontal scroll viewport.
    expect(
      timeline.querySelector(".tiptap-table-scroll-viewport"),
    ).not.toBeNull();

    // Terminal rate-limit notice wrapper stays bounded inside the timeline lane.
    const failedToggle = await screen.findByTestId("failed-run-details-toggle");
    const noticeHost = failedToggle.closest("[data-run-status-id]");
    expect(noticeHost).toHaveClass("min-w-0", "max-w-full");

    // Switching into another Room keeps the horizontal overflow guard active.
    const secondRoomId =
      runtime.seed.rooms.find(
        (room) =>
          room.tenant_id === "tenant-northstar" &&
          room.kind !== "thread" &&
          room.id !== "room-all",
      )?.id ?? "room-all";
    cleanup();
    await renderRoomChat(
      runtime,
      testQueryClient(),
      `/t/tenant-northstar/rooms/${secondRoomId}/chat`,
    );
    const switchedTimeline = await screen.findByLabelText("Room timeline");
    expect(switchedTimeline).toHaveClass(
      "room-timeline",
      "workspace-scrollbar",
      "min-w-0",
      "overflow-x-hidden",
      "overflow-y-scroll",
    );
    if (secondRoomId !== "room-all") {
      await screen.findByText("Switched room message");
    }
  });

  it("opens read-only Skill detail modal on /skill chip click and opens right Agent drawer Skills tab from / Manage Skills", async () => {
    const runtime = createTestTeamHubRuntime();
    const dmRoomId = "room-dm-codex";
    const codex = runtime.seed.actors.find(
      (actor) => actor.id === "actor-codex",
    )!;
    runtime.seed.messagesByRoom.set(dmRoomId, [
      {
        ...message("message-skill-chip", "Run /review-changes on this diff"),
        room_id: dmRoomId,
        segments: [
          { content: "Run ", type: "text" },
          {
            content: "/review-changes",
            manifest_version: "1.0.0",
            skill_id: "skill-review-changes",
            target: codex.id,
            type: "skill",
          },
          { content: " on this diff", type: "text" },
        ],
      },
    ]);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      () => ({
        access_scope: "owner",
        availability: "active",
        file_count: 1,
        files: [{ path: "SKILL.md", size_bytes: 200 }],
        is_default: false,
        manifest_version: "1.0.0",
        package_name: "review-changes",
        skill_id: "skill-review-changes",
        skill_md:
          '---\nname: review-changes\ndescription: "Review code diffs."\n---\n\n# Checklist\n\nCheck edge cases.\n',
      }),
    );

    await renderRoomChat(
      runtime,
      testQueryClient(),
      `/t/tenant-northstar/rooms/${dmRoomId}/chat`,
    );

    // Clicking the /skill chip in a sent message opens the lazy read-only Skill detail ModalDialog.
    const skillChip = await screen.findByRole("button", {
      name: "Inspect Skill /review-changes",
    });
    fireEvent.click(skillChip);
    const modal = await screen.findByRole("dialog", {
      name: "/review-changes",
    });
    expect(
      await within(modal).findByRole("tab", {
        name: "Preview",
        selected: true,
      }),
    ).toBeVisible();
    expect(
      within(modal).queryByRole("button", { name: "Edit SKILL.md" }),
    ).toBeNull();
    fireEvent.click(within(modal).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "/review-changes" }),
      ).toBeNull(),
    );

    // Opening `/` and clicking Manage Skills opens the right Agent drawer on the Skills tab instead of leaving the Room.
    const composer = screen.getByPlaceholderText(
      new RegExp(`Message ${codex.display_name}`, "i"),
    );
    fireEvent.change(composer, { target: { selectionStart: 1, value: "/" } });
    fireEvent.click(
      await screen.findByRole("button", { name: "Manage Skills" }),
    );
    expect(openPanelTab).toHaveBeenCalledWith({
      actorId: codex.id,
      agentInfoTab: "skills",
      kind: "agentInfo",
      title: codex.display_name,
    });
  });
});
