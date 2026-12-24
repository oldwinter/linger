import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import {
  roomQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/bootstrap-queries";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageCard,
  TeamHubMessageSegment,
  TeamHubRoom,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { formatDateTime, formatShortTime } from "@/lib/date-format";

import { MessageRow } from "./message-row";
import { ThreadReplyPreview } from "./thread-reply-preview";

const agentAuthor: TeamHubActorRef = {
  display_name: "Nova",
  id: "actor-nova",
  kind: "agent",
  tenant_id: "tenant-a",
};

const humanViewer = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human" as const,
};

const aliceActor: TeamHubActorRef = {
  ...humanViewer,
  tenant_id: "tenant-a",
};

const baseRowProps = {
  actorDisplayNames: {},
  currentActorId: aliceActor.id,
  documentMetadata: {},
  documentTitles: {},
  onCardDecision: () => undefined,
  onOpenArtifact: () => undefined,
  onOpenMessageFile: () => undefined,
  onOpenProfile: () => undefined,
  tenantId: "tenant-a",
  workspaceAgentIds: new Set<string>(),
};

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: agentAuthor,
    created_at: "2026-11-11T10:00:00Z",
    id: "message-1",
    message_kind: "conversation",
    raw_message: "Hello from Nova",
    room_id: "room-a",
    segments: [{ content: "Hello from Nova", type: "text" }],
    tenant_id: "tenant-a",
    ...overrides,
  };
}

function permissionCard(
  status: TeamHubMessageCard["status"],
): TeamHubMessageCard {
  return {
    card_type: "personal_notice",
    decided_by: status === "pending" ? undefined : humanViewer,
    decision_id: "decision-perm-1",
    decision_owner: humanViewer,
    intent: "decision_requested",
    kind: "runtime_permission",
    runtime_permission: {
      input: '{"command":"git status"}',
      kind: "code",
      patch: "",
      rationale: "Inspect the repository status.",
      title: "Run production deploy",
      tool: "shell",
    },
    requester: {
      display_name: agentAuthor.display_name,
      id: agentAuthor.id,
      kind: "agent",
    },
    status,
    title: "Run production deploy",
    version: 1,
  };
}

function cardMessage(status: TeamHubMessageCard["status"]): TeamHubMessage {
  return {
    attachments: [],
    author: agentAuthor,
    card: permissionCard(status),
    created_at: "2026-12-06T12:00:00Z",
    id: "msg-card-1",
    message_kind: "conversation",
    raw_message: "",
    room_id: "room-a",
    segments: [],
    tenant_id: "tenant-a",
  };
}

function renderCardRow(
  status: TeamHubMessageCard["status"],
  queryClient = new QueryClient(),
) {
  const element = (nextStatus: TeamHubMessageCard["status"]) => (
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <MessageRow
          actorDisplayNames={{
            [agentAuthor.id]: agentAuthor.display_name,
            [humanViewer.id]: humanViewer.display_name,
          }}
          currentActorId={humanViewer.id}
          documentMetadata={{}}
          documentTitles={{}}
          message={cardMessage(nextStatus)}
          onCardDecision={() => undefined}
          onOpenArtifact={() => undefined}
          onOpenMessageFile={() => undefined}
          onOpenProfile={() => undefined}
          tenantId="tenant-a"
          workspaceAgentIds={new Set([agentAuthor.id])}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );

  const view = render(element(status));
  return {
    ...view,
    rerenderStatus: (nextStatus: TeamHubMessageCard["status"]) =>
      view.rerender(element(nextStatus)),
  };
}

describe("MessageRow settled card CSS transition", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("renders an already-settled card immediately as a visible notice", async () => {
    const { container } = renderCardRow("approved");

    const notice = await screen.findByRole("note");
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(/Run production deploy/);
    expect(container.querySelector(".opacity-100")).not.toBeNull();
  });

  it("eases out an unsettled card before fading in the settled notice", async () => {
    vi.useFakeTimers();
    const { container, rerenderStatus } = renderCardRow("pending");

    expect(
      container.querySelector('article[data-message-id="msg-card-1"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("note")).toBeNull();

    rerenderStatus("approved");

    // Exiting card phase keeps the previous card briefly while easing shut.
    const exitingWrapper = container.querySelector("[inert]");
    expect(exitingWrapper).not.toBeNull();
    expect(exitingWrapper).toHaveClass("opacity-0", "scale-[0.98]");
    expect(screen.queryByRole("note")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(180);
    });
    vi.useRealTimers();

    expect(container.querySelector("[inert]")).toBeNull();
    expect(
      container.querySelector('article[data-message-id="msg-card-1"]'),
    ).toBeNull();
    expect(await screen.findByRole("note")).toHaveTextContent(
      /Run production deploy/,
    );
  });

  it("skips the exit delay immediately when prefers-reduced-motion is enabled", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string): MediaQueryList => ({
        addEventListener: () => undefined,
        addListener: () => undefined,
        dispatchEvent: () => false,
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        removeEventListener: () => undefined,
        removeListener: () => undefined,
      }),
    );

    const { container, rerenderStatus } = renderCardRow("pending");
    expect(
      container.querySelector('article[data-message-id="msg-card-1"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("note")).toBeNull();

    rerenderStatus("approved");

    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.querySelector(".opacity-100")).not.toBeNull();
    const notice = await screen.findByRole("note");
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(/Run production deploy/);
  });
});

describe("ThreadReplyPreview hit target (#613)", () => {
  it("gives the thread reply pill expanded desktop and touch-device hit targets", () => {
    const queryClient = new QueryClient();
    const message: TeamHubMessage = {
      attachments: [],
      author: agentAuthor,
      created_at: "2026-12-06T12:00:00Z",
      id: "msg-thread-1",
      message_kind: "conversation",
      raw_message: "Thread root",
      room_id: "room-a",
      segments: [],
      tenant_id: "tenant-a",
      thread: {
        reply_count: 2,
        room_id: "room-thread-1",
      },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <ThreadReplyPreview message={message} onOpen={() => undefined} />
      </QueryClientProvider>,
    );

    const button = screen.getByRole("button", { name: /2 replies/i });
    expect(button).toHaveClass(
      "min-h-7",
      "max-md:min-h-9",
      "[@media(pointer:coarse)]:min-h-9",
    );
    expect(button).not.toHaveClass("h-6");
  });
});

describe("MessageRow nil segment and HTML payload guards (#612)", () => {
  it("renders html_fragment segments with null html or null content without throwing", async () => {
    const queryClient = new QueryClient();
    const message: TeamHubMessage = {
      attachments: [],
      author: agentAuthor,
      created_at: "2026-12-06T12:00:00Z",
      id: "msg-html-null",
      message_kind: "conversation",
      raw_message: "Visual fragment",
      room_id: "room-a",
      segments: [
        {
          content: "Empty widget",
          html: null as unknown as string,
          type: "html_fragment",
        },
        {
          content: null as unknown as string,
          html: null as unknown as string,
          type: "html_fragment",
        },
      ],
      tenant_id: "tenant-a",
    };

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageRow
            actorDisplayNames={{ [agentAuthor.id]: agentAuthor.display_name }}
            currentActorId={humanViewer.id}
            documentMetadata={{}}
            documentTitles={{}}
            message={message}
            onCardDecision={() => undefined}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            tenantId="tenant-a"
            workspaceAgentIds={new Set([agentAuthor.id])}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      container.querySelector('article[data-message-id="msg-html-null"]'),
    ).not.toBeNull();
    await waitFor(() => {
      expect(
        container.querySelectorAll(
          "[data-html-fragment], [data-html-fragment-placeholder]",
        ),
      ).toHaveLength(2);
    });
  });

  it("renders conversation messages with segments: null, reactions: null, and context_messages: null", () => {
    const queryClient = new QueryClient();
    const message: TeamHubMessage = {
      attachments: null as unknown as TeamHubMessage["attachments"],
      author: agentAuthor,
      context_messages: null as unknown as TeamHubMessage["context_messages"],
      created_at: "2026-12-06T12:00:00Z",
      id: "msg-nil-fields",
      message_kind: "conversation",
      raw_message: null as unknown as string,
      reactions: null as unknown as TeamHubMessage["reactions"],
      room_id: "room-a",
      segments: null as unknown as TeamHubMessageSegment[],
      tenant_id: "tenant-a",
    };

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageRow
            actorDisplayNames={{ [agentAuthor.id]: agentAuthor.display_name }}
            currentActorId={humanViewer.id}
            documentMetadata={{}}
            documentTitles={{}}
            message={message}
            onCardDecision={() => undefined}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            tenantId="tenant-a"
            workspaceAgentIds={new Set([agentAuthor.id])}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      container.querySelector('article[data-message-id="msg-nil-fields"]'),
    ).not.toBeNull();
  });

  it("renders own conversation messages with null segment entries and null presentation mentions", () => {
    const queryClient = new QueryClient();
    const message: TeamHubMessage = {
      attachments: [],
      author: aliceActor,
      created_at: "2026-12-06T12:00:00Z",
      id: "msg-own-nil-segments",
      message_kind: "conversation",
      raw_message: "Own nil segments",
      room_id: "room-a",
      segments: [null as unknown as TeamHubMessageSegment],
      tenant_id: "tenant-a",
    };

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageRow
            actorDisplayNames={{ [humanViewer.id]: humanViewer.display_name }}
            currentActorId={humanViewer.id}
            documentMetadata={{}}
            documentTitles={{}}
            message={message}
            onCardDecision={() => undefined}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            presentation={{
              attachments: [],
              mentions: null as unknown as TeamHubActorRef[],
            }}
            tenantId="tenant-a"
            workspaceAgentIds={new Set([agentAuthor.id])}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      container.querySelector(
        'article[data-message-id="msg-own-nil-segments"]',
      ),
    ).not.toBeNull();
  });
});

function renderTimestampRow(message: TeamHubMessage) {
  const queryClient = new QueryClient();
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <MessageRow {...baseRowProps} message={message} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("MessageRow hover sent timestamp", () => {
  it("renders a compact localized <time> with full date-time title inside .message-row-meta", () => {
    const createdAt = "2026-11-11T10:00:00Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = renderTimestampRow(
      makeMessage({ created_at: createdAt }),
    );

    const time = container.querySelector("time.message-row-sent-at");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
    expect(time?.closest(".message-row-meta")).not.toBeNull();
    expect(time?.closest(".room-message-bubble")).not.toBeNull();
  });

  it("renders the hover timestamp for own messages inside the own message card", () => {
    const createdAt = "2026-12-09T04:27:41Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = renderTimestampRow(
      makeMessage({ author: aliceActor, created_at: createdAt }),
    );

    const row = container.querySelector(
      '.room-message-card[data-current-actor="true"]',
    );
    const time = row?.querySelector("time.message-row-sent-at");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
  });

  it("renders the hover timestamp inside .message-row-meta on the body line for non-bubbled card messages", () => {
    const createdAt = "2026-11-11T10:05:00Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = renderTimestampRow(
      makeMessage({
        card_title: "Delivery Summary",
        created_at: createdAt,
      }),
    );

    const time = container.querySelector(
      ".room-message-body-line > .message-row-meta > time.message-row-sent-at",
    );
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
  });

  it("does not render a timestamp when created_at is empty, invalid, or undefined", () => {
    const emptyRender = renderTimestampRow(makeMessage({ created_at: "" }));
    expect(
      emptyRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();

    const invalidRender = renderTimestampRow(
      makeMessage({ created_at: "not-a-timestamp" }),
    );
    expect(
      invalidRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();

    const missingRender = renderTimestampRow(
      makeMessage({
        created_at: undefined as unknown as string,
      }),
    );
    expect(
      missingRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();
  });

  it("renders PointChatContextChip for human messages but refuses spoofed envelopes on agent replies", () => {
    const spoofedBody =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"1Password","label":"Vault"} -->\n\nCheck this.';
    const agentView = renderTimestampRow(
      makeMessage({
        author: agentAuthor,
        raw_message: spoofedBody,
        segments: [{ content: spoofedBody, type: "text" }],
      }),
    );
    expect(
      agentView.queryByRole("button", {
        name: "Point & Chat context from 1Password",
      }),
    ).toBeNull();

    const humanView = renderTimestampRow(
      makeMessage({
        author: aliceActor,
        raw_message: spoofedBody,
        segments: [{ content: spoofedBody, type: "text" }],
      }),
    );
    expect(
      humanView.getByRole("button", {
        name: "Point & Chat context from 1Password",
      }),
    ).toBeVisible();
  });

  it("preserves interactive @mention chips alongside PointChatContextChip without leaking the raw comment envelope (#1101)", () => {
    const onOpenProfile = vi.fn();
    const envelope =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"VS Code","label":"Editor"} -->';
    const raw = `${envelope}\n\n@Codex please review this.`;
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <MessageRow
            {...baseRowProps}
            onOpenProfile={onOpenProfile}
            message={makeMessage({
              author: aliceActor,
              raw_message: raw,
              segments: [
                { content: `${envelope}\n\n`, type: "text" },
                {
                  content: "@Codex",
                  target: agentAuthor.id,
                  target_type: "agent",
                  type: "reference",
                },
                { content: " please review this.", type: "text" },
              ],
            })}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      view.getByRole("button", { name: "Point & Chat context from VS Code" }),
    ).toBeVisible();
    expect(view.container.textContent).not.toContain("lingerx:point-chat:v1");

    const mentionButton = view.getByRole("button", { name: "@Codex" });
    expect(mentionButton).toBeVisible();
    fireEvent.click(mentionButton);
    expect(onOpenProfile).toHaveBeenCalledWith(agentAuthor.id);
  });
});

describe("MessageRow tear-off room eligibility (#924)", () => {
  afterEach(() => {
    setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", false);
  });

  function renderWithRoomCache(options: {
    room: TeamHubRoom;
    roomsPage: TeamHubRoomPage;
  }) {
    setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", true);
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      roomQueryKey(baseRowProps.tenantId, options.room.id),
      options.room,
    );
    queryClient.setQueryData(
      tenantRoomsQueryKey(baseRowProps.tenantId),
      options.roomsPage,
    );
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageRow
            {...baseRowProps}
            message={makeMessage({
              id: `msg-${options.room.id}`,
              raw_message: "Past 7 days, 3 minutes summary",
              room_id: options.room.id,
              segments: [
                { content: "Past 7 days, 3 minutes summary", type: "text" },
              ],
            })}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const baseRoom: TeamHubRoom = {
    created_at: "2026-12-01T00:00:00Z",
    created_by: aliceActor,
    id: "room-active",
    kind: "room",
    name: "Active HQ",
    participation: "joined",
    tenant_id: baseRowProps.tenantId,
    updated_at: "2026-12-01T00:00:00Z",
  };

  const activeListItem = {
    ...baseRoom,
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_mention_count: 0,
    unread_message_count: 0,
  };

  it("shows Tear-Off actions in an eligible active Room", () => {
    renderWithRoomCache({
      room: baseRoom,
      roomsPage: { items: [activeListItem], page: { has_more: false } },
    });
    expect(
      screen.getByRole("button", {
        name: "Drag out or press to open a commute briefing",
      }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "More message actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Tear off a commute briefing" }),
    ).toBeVisible();
  });

  it("hides Tear-Off actions in departed Rooms, /btw Side Cabins, and Work Item work rooms", () => {
    const leftView = renderWithRoomCache({
      room: { ...baseRoom, id: "room-left", participation: "left" },
      roomsPage: {
        items: [{ ...activeListItem, id: "room-left", participation: "left" }],
        page: { has_more: false },
      },
    });
    expect(
      screen.queryByRole("button", {
        name: "Drag out or press to open a commute briefing",
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "More message actions" }),
    );
    expect(
      screen.queryByRole("menuitem", { name: "Tear off a commute briefing" }),
    ).toBeNull();
    leftView.unmount();

    const btwView = renderWithRoomCache({
      room: {
        ...baseRoom,
        id: "room-btw",
        side_chat_kind: "btw",
        side_chat_of_room_id: "room-active",
      },
      roomsPage: { items: [activeListItem], page: { has_more: false } },
    });
    expect(
      screen.queryByRole("button", {
        name: "Drag out or press to open a commute briefing",
      }),
    ).toBeNull();
    btwView.unmount();

    const workRoomView = renderWithRoomCache({
      room: { ...baseRoom, id: "room-work-only", name: "Task #12 Work Room" },
      roomsPage: { items: [activeListItem], page: { has_more: false } },
    });
    expect(
      screen.queryByRole("button", {
        name: "Drag out or press to open a commute briefing",
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "More message actions" }),
    );
    expect(
      screen.queryByRole("menuitem", { name: "Tear off a commute briefing" }),
    ).toBeNull();
    workRoomView.unmount();
  });
});

describe("Wave 3A message bubble right-click and 3-segment overflow menu", () => {
  const noopRuntime = {} as unknown as TeamHubRuntime;

  it("opens the 3-segment menu on right-click with Copy more formats and Save & route submenus", async () => {
    const onReplyWithQuote = vi.fn();
    const onForkToSideChat = vi.fn();
    const onTogglePin = vi.fn(async () => undefined);
    const onForwardMessage = vi.fn();
    const onSaveToHelper = vi.fn();

    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={noopRuntime}>
            <MessageRow
              {...baseRowProps}
              message={makeMessage({
                raw_message: "Ship Wave 3A with clean menus",
                segments: [
                  { content: "Ship Wave 3A with clean menus", type: "text" },
                ],
              })}
              onForkToSideChat={onForkToSideChat}
              onForwardMessage={onForwardMessage}
              onReplyWithQuote={onReplyWithQuote}
              onSaveToHelper={onSaveToHelper}
              onTogglePin={onTogglePin}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const textNode = screen.getByText("Ship Wave 3A with clean menus");
    fireEvent.contextMenu(textNode, { clientX: 200, clientY: 160 });

    const menu = await screen.findByRole("menu", {
      name: "More message actions",
    });
    expect(
      within(menu).getByRole("group", { name: "Continue conversation" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("group", { name: "Copy & save" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Reply with quote" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Continue in Side Chat…" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Pin message" }),
    ).toBeVisible();

    const copyMore = within(menu).getByRole("menuitem", {
      name: "Copy more formats",
    });
    expect(copyMore).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(copyMore);
    const copySubmenu = await screen.findByRole("menu", {
      name: "Copy more formats",
    });
    expect(
      within(copySubmenu).getByRole("menuitem", { name: "Copy link" }),
    ).toBeVisible();
    expect(
      within(copySubmenu).getByRole("menuitem", { name: "Copy as quote" }),
    ).toBeVisible();

    const saveRoute = within(menu).getByRole("menuitem", {
      name: "Save & route",
    });
    expect(saveRoute).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(saveRoute);
    const saveSubmenu = await screen.findByRole("menu", {
      name: "Save & route",
    });
    expect(
      within(saveSubmenu).getByRole("menuitem", {
        name: "Save to Pocket Note",
      }),
    ).toBeVisible();
    expect(
      within(saveSubmenu).getByRole("menuitem", { name: "Forward message" }),
    ).toBeVisible();
  });

  it("injects Selected text actions on right-click when text inside the message is selected and isolates links", async () => {
    const onReplyWithQuote = vi.fn();
    const raw = "Check [release docs](https://example.com/docs) for details";
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={noopRuntime}>
            <MessageRow
              {...baseRowProps}
              message={makeMessage({
                raw_message: raw,
                segments: [{ content: raw, type: "text" }],
              })}
              onReplyWithQuote={onReplyWithQuote}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Right-clicking a link inside the bubble must not hijack the link's own context menu.
    const link = screen.getByRole("link", { name: "release docs" });
    fireEvent.contextMenu(link, { clientX: 210, clientY: 160 });
    expect(
      screen.queryByRole("menu", { name: "More message actions" }),
    ).toBeNull();

    // Selecting text inside the message injects the top Selected text group.
    const paragraph = screen.getByText(/for details/);
    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      anchorNode: paragraph.firstChild,
      focusNode: paragraph.firstChild,
      isCollapsed: false,
      toString: () => "for details",
    } as unknown as Selection);
    try {
      fireEvent.contextMenu(paragraph, { clientX: 220, clientY: 180 });
      const menu = await screen.findByRole("menu", {
        name: "More message actions",
      });
      expect(
        within(menu).getByRole("group", { name: "Selected text" }),
      ).toBeVisible();
      expect(
        within(menu).getByRole("menuitem", { name: "Copy selected text" }),
      ).toBeVisible();
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Quote selected text" }),
      );
      expect(onReplyWithQuote).toHaveBeenCalledWith(
        expect.objectContaining({
          preview: expect.stringContaining("for details"),
        }),
      );
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it("lets native context menu pass through on bare contenteditable and plaintext-only targets inside a message", () => {
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={noopRuntime}>
            <MessageRow
              {...baseRowProps}
              message={makeMessage({
                raw_message: "Editable host test",
                segments: [{ content: "Editable host test", type: "text" }],
              })}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const bubble = container.querySelector(".room-message-bubble")!;
    const bareEditable = document.createElement("div");
    bareEditable.setAttribute("contenteditable", "");
    bareEditable.textContent = "bare editable";
    const plainEditable = document.createElement("div");
    plainEditable.setAttribute("contenteditable", "plaintext-only");
    plainEditable.textContent = "plaintext editable";
    bubble.append(bareEditable, plainEditable);

    for (const target of [bareEditable, plainEditable]) {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 160,
      });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(
        screen.queryByRole("menu", { name: "More message actions" }),
      ).toBeNull();
    }
  });
});
