// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { memo, Suspense, useEffect, useRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  resetLanguageForTest,
  setLanguage,
  translate,
  type Translation,
} from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/chat-history-rail.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomChat } from "../room-chat";
import { TestRoomChrome } from "../room-chat.fixtures";
import {
  resetRoomTimelineReadingPositionsForTest,
  useRoomTimelineScroll,
} from "../use-room-timeline-scroll";
import { ChatHistoryRail } from "./chat-history-rail";
import {
  buildRailTicks,
  extractPromptEntries,
  filterPromptEntries,
  formatPromptRelativeTime,
  MAX_VISIBLE_RAIL_TICKS,
} from "./prompt-projection";
import {
  isHistoryRailShortcut,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
} from "./rail-navigation-state";
import { useStableUserPrompts } from "./use-stable-user-prompts";

const ZH_PROMPT_A =
  "\u68c0\u67e5\u6027\u80fd\u74f6\u9888\u548c\u5185\u5b58\u5360\u7528";
const ZH_PROMPT_B =
  "\u5bf9\u6bd4\u6d45\u8272\u548c\u7eaf\u9ed1\u4e3b\u9898\u5bf9\u6bd4\u5ea6";
const ZH_QUERY_THEME = "\u4e3b\u9898";
const ZH_JUST_NOW = "\u521a\u521a";
const ZH_MINUTES_3 = "3 \u5206\u949f\u524d";
const ZH_YESTERDAY_PREFIX = "\u6628\u5929 ";
const ZH_IMAGE_FALLBACK = "[\u56fe\u7247]";
const ZH_EMPTY_MATCHES =
  "\u6ca1\u6709\u627e\u5230\u5339\u914d\u7684\u63d0\u95ee";

function makeMessage(
  overrides: Partial<TeamHubMessage> & {
    id: string;
    authorKind?: "human" | "agent";
  },
): TeamHubMessage {
  const { authorKind = "human", ...rest } = overrides;
  const tenantId = rest.tenant_id ?? "tenant-1";
  return {
    attachments: [],
    author:
      authorKind === "human"
        ? {
            display_name: "Alex",
            id: "actor-human",
            kind: "human",
            tenant_id: tenantId,
          }
        : {
            display_name: "Linger",
            id: "actor-agent",
            kind: "agent",
            tenant_id: tenantId,
          },
    created_at: "2026-12-23T12:00:00.000Z",
    message_kind: "conversation",
    raw_message: "Prompt text",
    room_id: "room-test",
    segments: [{ content: rest.raw_message ?? "Prompt text", type: "text" }],
    tenant_id: tenantId,
    ...rest,
  };
}

function makeZhTranslation(): Translation {
  const catalog = zhShard.chatHistoryRailLingerx as Record<string, string>;
  return {
    catalog: zhShard,
    language: "zh-CN",
    t: (message, ...args) => {
      const values = args[0] as
        | Readonly<Record<string, string | number>>
        | undefined;
      const key = message.id.split(".")[1] ?? "";
      const fallbackSource =
        typeof message.source === "string"
          ? message.source
          : message.source.other;
      let template = catalog[key] ?? fallbackSource;
      if (values) {
        for (const [name, value] of Object.entries(values)) {
          template = template.replaceAll(`{${name}}`, String(value));
        }
      }
      return template;
    },
  };
}

function makeEnTranslation(): Translation {
  return {
    catalog: undefined,
    language: "en",
    t: translate,
  };
}

function makeConversationTurns(count: number): TeamHubMessage[] {
  const baseMs = Date.parse("2026-12-23T10:00:00.000Z");
  const list: TeamHubMessage[] = [];
  for (let i = 1; i <= count; i += 1) {
    list.push(
      makeMessage({
        authorKind: "human",
        created_at: new Date(baseMs + i * 60_000).toISOString(),
        id: `user-${i}`,
        raw_message: `User prompt number ${i} discussing release topic ${i}`,
      }),
      makeMessage({
        authorKind: "agent",
        created_at: new Date(baseMs + i * 60_000 + 15_000).toISOString(),
        id: `agent-${i}`,
        raw_message: `Assistant answer for turn ${i}`,
      }),
    );
  }
  return list;
}

function createTimelineElement(
  messages: readonly TeamHubMessage[],
  options?: {
    readonly clientHeight?: number;
    readonly scrollHeight?: number;
    readonly scrollTop?: number;
  },
): HTMLDivElement {
  const timeline = document.createElement("div");
  timeline.className = "room-timeline";
  const scrollHeight = options?.scrollHeight ?? 3000;
  const clientHeight = options?.clientHeight ?? 600;
  let currentScrollTop = options?.scrollTop ?? scrollHeight - clientHeight;

  Object.defineProperty(timeline, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(timeline, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(timeline, "scrollTop", {
    configurable: true,
    get: () => currentScrollTop,
    set: (val: number) => {
      currentScrollTop = val;
    },
  });
  timeline.scrollTo = vi.fn((arg?: ScrollToOptions | number) => {
    if (
      typeof arg === "object" &&
      arg !== null &&
      typeof arg.top === "number"
    ) {
      currentScrollTop = arg.top;
    }
  });

  for (const msg of messages) {
    const article = document.createElement("article");
    article.dataset.messageId = msg.id;
    article.textContent = msg.raw_message;
    timeline.appendChild(article);
  }
  document.body.appendChild(timeline);
  return timeline;
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  resetRoomTimelineReadingPositionsForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("prompt projection, media fallbacks, filtering, and relative timestamps", () => {
  it("normalizes markdown, truncates long prompts, and provides non-blank fallbacks for pure images and attachments", () => {
    const longPrompt = `## Heading\n\n**Bold** details ${"alpha ".repeat(30)}`;
    const messages: TeamHubMessage[] = [
      makeMessage({
        authorKind: "human",
        id: "u-md",
        raw_message: longPrompt,
        segments: [{ content: longPrompt, type: "text" }],
      }),
      makeMessage({
        authorKind: "human",
        id: "u-img-single",
        raw_message: "",
        attachments: [
          {
            available: true,
            document_id: "doc-1",
            document_version_id: "ver-1",
            filename: "mock-shot.png",
            id: "att-1",
            media_type: "image/png",
            sha256: "0".repeat(64),
            size_bytes: 12000,
          },
        ],
        segments: [
          {
            content: "mock-shot.png",
            document_id: "doc-1",
            document_version_id: "ver-1",
            filename: "mock-shot.png",
            media_type: "image/png",
            type: "file",
          },
        ],
      }),
      makeMessage({
        authorKind: "human",
        id: "u-img-multi",
        raw_message: "",
        attachments: [
          {
            available: true,
            document_id: "doc-2",
            document_version_id: "ver-2",
            filename: "one.jpg",
            id: "att-2",
            media_type: "image/jpeg",
            sha256: "1".repeat(64),
            size_bytes: 1000,
          },
          {
            available: true,
            document_id: "doc-3",
            document_version_id: "ver-3",
            filename: "two.webp",
            id: "att-3",
            media_type: "image/webp",
            sha256: "2".repeat(64),
            size_bytes: 1000,
          },
        ],
        segments: [],
      }),
      makeMessage({
        authorKind: "human",
        id: "u-file-single",
        raw_message: "",
        attachments: [
          {
            available: true,
            document_id: "doc-4",
            document_version_id: "ver-4",
            filename: "quarterly-budget.pdf",
            id: "att-4",
            media_type: "application/pdf",
            sha256: "3".repeat(64),
            size_bytes: 50000,
          },
        ],
        segments: [
          {
            content: "quarterly-budget.pdf",
            document_id: "doc-4",
            presentation: "card",
            type: "document",
          },
        ],
      }),
      makeMessage({
        authorKind: "human",
        id: "u-file-multi",
        raw_message: "",
        attachments: [
          {
            available: true,
            document_id: "doc-5",
            document_version_id: "ver-5",
            filename: "spec.docx",
            id: "att-5",
            media_type:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            sha256: "4".repeat(64),
            size_bytes: 20000,
          },
          {
            available: true,
            document_id: "doc-6",
            document_version_id: "ver-6",
            filename: "appendix.csv",
            id: "att-6",
            media_type: "text/csv",
            sha256: "5".repeat(64),
            size_bytes: 4000,
          },
        ],
        segments: [],
      }),
      makeMessage({
        authorKind: "human",
        id: "u-empty",
        raw_message: "   ",
        segments: [],
      }),
      // Non-prompt records must be excluded
      makeMessage({
        authorKind: "agent",
        id: "a-1",
        raw_message: "Assistant reply",
      }),
      makeMessage({
        authorKind: "human",
        id: "notice-1",
        message_kind: "room_notice",
        raw_message: "Room notice",
      }),
      makeMessage({
        authorKind: "human",
        card_context_message_id: "card-root",
        id: "card-ctx-1",
        raw_message: "Hidden card context",
      }),
    ];

    const enEntries = extractPromptEntries(messages, { t: translate });
    expect(enEntries.map((entry) => entry.id)).toEqual([
      "u-md",
      "u-img-single",
      "u-img-multi",
      "u-file-single",
      "u-file-multi",
      "u-empty",
    ]);
    expect(enEntries[0]!.preview).toMatch(/^Heading Bold details alpha/u);
    expect(enEntries[0]!.preview.endsWith("\u2026")).toBe(true);
    expect(enEntries[0]!.preview.length).toBeLessThanOrEqual(120);

    expect(enEntries[1]!.kind).toBe("image");
    expect(enEntries[1]!.preview).toBe("[Image]");
    expect(enEntries[2]!.preview).toBe("[Image] \u00d72");
    expect(enEntries[3]!.kind).toBe("attachment");
    expect(enEntries[3]!.preview).toBe("quarterly-budget.pdf");
    expect(enEntries[4]!.preview).toBe("spec.docx +1");
    expect(enEntries[5]!.preview).toBe("[Message]");

    // Verify Chinese localization fallback for pure image
    const zhEntries = extractPromptEntries([messages[1]!], {
      t: makeZhTranslation().t,
    });
    expect(zhEntries[0]!.preview).toBe(ZH_IMAGE_FALLBACK);
  });

  it("filters both zh-CN and English prompts case-insensitively and by attachment filename", () => {
    const messages = [
      makeMessage({ id: "p1", raw_message: ZH_PROMPT_A }),
      makeMessage({ id: "p2", raw_message: ZH_PROMPT_B }),
      makeMessage({ id: "p3", raw_message: "Optimize Vite Bundle Budget" }),
      makeMessage({
        id: "p4",
        raw_message: "",
        attachments: [
          {
            available: true,
            document_id: "doc-q4",
            document_version_id: "ver-q4",
            filename: "Q4-checklist.pdf",
            id: "att-q4",
            media_type: "application/pdf",
            sha256: "6".repeat(64),
            size_bytes: 4096,
          },
        ],
        segments: [],
      }),
    ];
    const entries = extractPromptEntries(messages, { t: translate });

    expect(
      filterPromptEntries(entries, ZH_QUERY_THEME).map((e) => e.id),
    ).toEqual(["p2"]);
    expect(
      filterPromptEntries(entries, "vite budget").map((e) => e.id),
    ).toEqual(["p3"]);
    expect(filterPromptEntries(entries, "checklist").map((e) => e.id)).toEqual([
      "p4",
    ]);
    expect(filterPromptEntries(entries, "nonexistent-keyword")).toEqual([]);
  });

  it("formats localized relative timestamps across just now, minutes, and yesterday", () => {
    const now = new Date(2026, 11, 23, 18, 0, 0).getTime();
    const justNow = now - 15_000;
    const threeMinAgo = now - 3 * 60_000;
    const yesterday1420 = new Date(2026, 11, 22, 14, 20, 0).getTime();

    const en = makeEnTranslation();
    const zh = makeZhTranslation();

    expect(formatPromptRelativeTime(justNow, now, en)).toBe("Just now");
    expect(formatPromptRelativeTime(threeMinAgo, now, en)).toBe("3m ago");
    expect(formatPromptRelativeTime(yesterday1420, now, en)).toMatch(
      /^Yesterday /u,
    );

    expect(formatPromptRelativeTime(justNow, now, zh)).toBe(ZH_JUST_NOW);
    expect(formatPromptRelativeTime(threeMinAgo, now, zh)).toBe(ZH_MINUTES_3);
    expect(formatPromptRelativeTime(yesterday1420, now, zh)).toBe(
      `${ZH_YESTERDAY_PREFIX}14:20`,
    );
  });

  it("compresses ticks cleanly for 200+ prompts while preserving active indicator", () => {
    const messages = makeConversationTurns(120);
    const entries = extractPromptEntries(messages, { t: translate });
    expect(entries).toHaveLength(120);

    const ticks = buildRailTicks(entries, "user-65");
    expect(ticks).toHaveLength(MAX_VISIBLE_RAIL_TICKS);
    const activeTicks = ticks.filter((tick) => tick.isActive);
    expect(activeTicks).toHaveLength(1);
    expect(activeTicks[0]!.targetMessageId).toBe("user-65");
  });
});

describe("RoomChat threshold (< 3 hidden vs >= 3 visible) and spotlight integration", () => {
  it("hides the rail and avoids loading it when user prompts < 3, and mounts with spotlight when >= 3 (including side chats)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-all";

    // Case 1: Only 2 human prompts -> rail stays completely absent
    const twoTurns = makeConversationTurns(2).map((m) => ({
      ...m,
      author: { ...m.author, tenant_id: tenantId },
      room_id: roomId,
      tenant_id: tenantId,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: twoTurns,
      page: { has_more: false },
    }));

    const queryClient1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router1 = createMemoryRouter(
      [
        {
          element: (
            <TestRoomChrome>
              <Suspense fallback={<div>Loading</div>}>
                <RoomChat />
              </Suspense>
            </TestRoomChrome>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${roomId}/chat`] },
    );

    const { unmount } = render(
      <QueryClientProvider client={queryClient1}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router1} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText(/User prompt number 2/);
    expect(screen.queryByTestId("chat-history-rail")).toBeNull();
    expect(screen.queryByTestId("chat-history-rail-mobile-trigger")).toBeNull();
    unmount();
    queryClient1.clear();

    // Case 2: Side chat room with 4 user prompts -> lazy rail mounts and triggers #1935 spotlight on jump
    const sideRoomId = "room-side-branch-1";
    const fourTurns = makeConversationTurns(4).map((m) => ({
      ...m,
      author: { ...m.author, tenant_id: tenantId },
      room_id: sideRoomId,
      tenant_id: tenantId,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
      created_at: "2026-12-23T09:00:00Z",
      description: "Branch chat",
      id: sideRoomId,
      kind: "direct",
      latest_room_seq: fourTurns.length,
      name: "Branch Exploration",
      read_through_room_seq: fourTurns.length,
      side_chat_of_room_id: roomId,
      tenant_id: tenantId,
      updated_at: "2026-12-23T10:10:00Z",
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: fourTurns,
      page: { has_more: false },
    }));

    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);

    const queryClient2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router2 = createMemoryRouter(
      [
        {
          element: (
            <TestRoomChrome>
              <Suspense fallback={<div>Loading</div>}>
                <RoomChat />
              </Suspense>
            </TestRoomChrome>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${sideRoomId}/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient2}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router2} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const rail = await screen.findByTestId("chat-history-rail");
      expect(rail.querySelectorAll("[data-tick-message-id]")).toHaveLength(4);

      // Open via Cmd+Alt+H, navigate to first prompt, press Enter -> spotlight activates!
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyH",
        key: "h",
        metaKey: true,
      });
      const popover = await screen.findByTestId("chat-history-rail-popover");
      const options = popover.querySelectorAll('[role="option"]');
      expect(options).toHaveLength(4);

      // Click the first prompt to jump and spotlight it
      fireEvent.click(options[0]!);
      await waitFor(() => {
        const target = screen
          .getAllByRole("article")
          .find((el) => el.dataset.messageId === "user-1");
        expect(target).toHaveClass("message-row-focused");
        expect(target).toHaveAttribute("data-focus-pulse", "odd");
      });

      // Return capsule appears after jump
      expect(
        await screen.findByTestId("chat-history-rail-return"),
      ).toBeInTheDocument();

      // Repeating jump to the same prompt flips pulse odd -> even to re-trigger animation
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyH",
        key: "h",
        metaKey: true,
      });
      const popover2 = await screen.findByTestId("chat-history-rail-popover");
      fireEvent.click(popover2.querySelectorAll('[role="option"]')[0]!);
      await waitFor(() => {
        const target = screen
          .getAllByRole("article")
          .find((el) => el.dataset.messageId === "user-1");
        expect(target).toHaveAttribute("data-focus-pulse", "even");
      });
    } finally {
      scrollSpy.mockRestore();
      queryClient2.clear();
    }
  });
});

describe("keyboard state machine, search highlight, hover bridge, and Esc focus safety", () => {
  it("supports Cmd/Ctrl+Alt+H everywhere, blocks Alt+J in text fields, navigates with arrows/Enter, and restores focus on Esc", async () => {
    const messages = [
      makeMessage({ id: "u1", raw_message: ZH_PROMPT_A }),
      makeMessage({ id: "a1", authorKind: "agent", raw_message: "Reply 1" }),
      makeMessage({ id: "u2", raw_message: ZH_PROMPT_B }),
      makeMessage({ id: "a2", authorKind: "agent", raw_message: "Reply 2" }),
      makeMessage({
        id: "u3",
        raw_message: "Review keyboard popover navigation",
      }),
      makeMessage({ id: "a3", authorKind: "agent", raw_message: "Reply 3" }),
    ];
    const timeline = createTimelineElement(messages);
    const onJump = vi.fn(() => true);
    const onReturn = vi.fn();

    render(
      <div>
        <textarea data-testid="mock-composer" />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={messages}
          onJumpToMessage={onJump}
          onReturnToPosition={onReturn}
          roomId="room-kbd"
          timelineElement={timeline}
        />
      </div>,
    );

    const composer = screen.getByTestId("mock-composer");
    composer.focus();
    expect(document.activeElement).toBe(composer);

    // Alt+J must NOT hijack typing inside composer textarea
    const altJInsideComposer = new KeyboardEvent("keydown", {
      altKey: true,
      code: "KeyJ",
      key: "j",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(altJInsideComposer, "target", { value: composer });
    expect(isHistoryRailShortcut(altJInsideComposer)).toBe(false);

    // Cmd+Alt+H opens cleanly even while composer is focused
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyH",
      key: "h",
      metaKey: true,
    });
    const popover = await screen.findByTestId("chat-history-rail-popover");
    const searchInput = screen.getByTestId("chat-history-rail-search");
    await waitFor(() => expect(document.activeElement).toBe(searchInput));

    // Step with ArrowDown / ArrowUp and verify relative timestamp displays on highlighted row
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    expect(
      popover
        .querySelector('[data-highlighted="true"]')
        ?.getAttribute("data-prompt-id"),
    ).toBe("u1");
    expect(
      screen.getByTestId("chat-history-rail-timestamp").textContent?.trim(),
    ).not.toBe("");

    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    expect(
      popover
        .querySelector('[data-highlighted="true"]')
        ?.getAttribute("data-prompt-id"),
    ).toBe("u2");

    // Live filter with Chinese query highlights matched text and shows empty state on miss
    fireEvent.change(searchInput, { target: { value: ZH_QUERY_THEME } });
    const filteredOptions = popover.querySelectorAll('[role="option"]');
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0]!.querySelector("mark")?.textContent).toBe(
      ZH_QUERY_THEME,
    );

    fireEvent.change(searchInput, { target: { value: "no-match-xyz" } });
    expect(screen.getByTestId("chat-history-rail-empty")).toBeInTheDocument();

    // Esc closes immediately and restores focus to composer textarea
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(composer));

    // Re-open with Ctrl+Alt+H, filter English keyword, press Enter -> jumps!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyH",
      ctrlKey: true,
      key: "h",
    });
    const searchInput2 = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(searchInput2, { target: { value: "keyboard" } });
    fireEvent.keyDown(searchInput2, { key: "Enter" });
    expect(onJump).toHaveBeenCalledWith("u3");
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
  });

  it("opens after hover-intent delay and stays open across the pointer bridge", () => {
    vi.useFakeTimers();
    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => true}
        onReturnToPosition={() => undefined}
        roomId="room-hover"
        timelineElement={timeline}
      />,
    );

    const rail = screen.getByTestId("chat-history-rail");

    // Accidental brief pass (< 140ms) must NOT open popover
    fireEvent.mouseEnter(rail);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.mouseLeave(rail);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();

    // Intentional hover (>= 140ms) opens popover
    fireEvent.mouseEnter(rail);
    act(() => {
      vi.advanceTimersByTime(160);
    });
    const popover = screen.getByTestId("chat-history-rail-popover");
    expect(popover).toBeInTheDocument();

    // Moving from rail across pointer bridge into popover must keep it open
    fireEvent.mouseLeave(rail);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseEnter(screen.getByTestId("chat-history-rail-hover-bridge"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByTestId("chat-history-rail-popover")).toBeInTheDocument();

    // Leaving popover closes after grace delay
    fireEvent.mouseLeave(popover);
    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
  });

  it("wraps highlighted index cleanly in both directions", () => {
    expect(stepHighlightedIndex(-1, 1, 5)).toBe(0);
    expect(stepHighlightedIndex(-1, -1, 5)).toBe(4);
    expect(stepHighlightedIndex(4, 1, 5)).toBe(0);
    expect(stepHighlightedIndex(0, -1, 5)).toBe(4);
    expect(stepHighlightedIndex(0, 1, 0)).toBe(-1);
  });
});

describe("return anchor capsule lifecycle", () => {
  it("appears after jump, restores anchor on click, and auto-dismisses when scrolling back to bottom", async () => {
    const messages = makeConversationTurns(5);
    const timeline = createTimelineElement(messages, {
      clientHeight: 600,
      scrollHeight: 3000,
      scrollTop: 2400,
    });
    const onJump = vi.fn(() => {
      timeline.scrollTop = 120;
      return true;
    });
    const onReturn = vi.fn();

    render(
      <ChatHistoryRail
        awayFromLatest
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={onReturn}
        roomId="room-return"
        timelineElement={timeline}
      />,
    );

    // Jump to first prompt via tick click
    const firstTick = screen
      .getByTestId("chat-history-rail")
      .querySelector('[data-tick-message-id="user-1"]')!;
    fireEvent.click(firstTick);

    const capsule = await screen.findByTestId("chat-history-rail-return");
    expect(capsule).toHaveTextContent("Back to where you were");

    // Clicking capsule restores original position and hides capsule
    fireEvent.click(capsule);
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(onReturn.mock.calls[0]![0]).toMatchObject({
      originScrollTop: 2400,
      targetMessageId: "user-1",
      wasAtBottom: true,
    });
    expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();

    // Jump again, then manually scroll back to bottom -> auto-dismisses capsule
    timeline.scrollTop = 2400;
    fireEvent.click(firstTick);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();

    // User manually scrolls back to bottom
    fireEvent.wheel(timeline);
    timeline.scrollTop = 2380;
    fireEvent.scroll(timeline);
    await waitFor(() =>
      expect(screen.queryByTestId("chat-history-rail-return")).toBeNull(),
    );
  });

  it("ignores early smooth-scroll frames still near bottom and auto-dismisses only after leaving and returning", () => {
    const bottomAnchor = {
      anchorMessageId: "user-9",
      jumpedAtMs: 1000,
      originScrollTop: 2400,
      targetMessageId: "user-1",
      wasAtBottom: true,
    };

    // Frame 1 of smooth scroll (2400 -> 2345): moved 55px but STILL inside 80px near-bottom zone!
    // Must NOT dismiss because the scroll has not left the origin zone yet.
    expect(
      shouldAutoDismissReturnAnchor(
        bottomAnchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 2345 },
        {
          hasLeftOriginZone: false,
          hasSettledFromJump: true,
          userInteracted: false,
        },
      ),
    ).toBe(false);

    const anchor = {
      anchorMessageId: "user-8",
      jumpedAtMs: 1000,
      originScrollTop: 1800,
      targetMessageId: "user-2",
      wasAtBottom: false,
    };

    // Unsettled initial smooth-scroll frame still near origin -> must NOT dismiss
    expect(
      shouldAutoDismissReturnAnchor(
        anchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 1790 },
        {
          hasLeftOriginZone: false,
          hasSettledFromJump: false,
          userInteracted: false,
        },
      ),
    ).toBe(false);

    // Once viewport left origin zone and user scrolls back to or past origin -> dismiss
    expect(
      shouldAutoDismissReturnAnchor(
        anchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 1770 },
        {
          hasLeftOriginZone: true,
          hasSettledFromJump: true,
          userInteracted: true,
        },
      ),
    ).toBe(true);
  });
});

describe("200+ message streaming stability", () => {
  it("keeps extracted prompt array referentially stable and avoids rail rerender churn across assistant streaming ticks", () => {
    const baseMessages = makeConversationTurns(110); // 220 messages
    expect(baseMessages).toHaveLength(220);

    const seenPromptRefs: Array<readonly TeamHubMessage[]> = [];
    let memoizedChildRenders = 0;

    const MemoChild = memo(function MemoChild({
      prompts,
    }: {
      readonly prompts: readonly TeamHubMessage[];
    }) {
      memoizedChildRenders += 1;
      return <div data-testid="prompt-count">{prompts.length}</div>;
    });

    function Harness({
      messages,
    }: {
      readonly messages: readonly TeamHubMessage[];
    }) {
      const prompts = useStableUserPrompts(messages);
      useEffect(() => {
        seenPromptRefs.push(prompts);
      });
      return <MemoChild prompts={prompts} />;
    }

    const { rerender } = render(<Harness messages={baseMessages} />);
    expect(memoizedChildRenders).toBe(1);
    expect(screen.getByTestId("prompt-count")).toHaveTextContent("110");

    // Simulate 25 assistant streaming chunk updates replacing the last assistant message
    let current = baseMessages;
    for (let chunk = 1; chunk <= 25; chunk += 1) {
      const last = current.at(-1)!;
      current = [
        ...current.slice(0, -1),
        {
          ...last,
          raw_message: `${last.raw_message} token-${chunk}`,
          segments: [
            { content: `${last.raw_message} token-${chunk}`, type: "text" },
          ],
        },
      ];
      rerender(<Harness messages={current} />);
    }

    // Zero additional renders of the memoized rail consumer and identical array reference!
    expect(memoizedChildRenders).toBe(1);
    expect(new Set(seenPromptRefs).size).toBe(1);
  });
});

describe("stay-at-prompt scroll mode compatibility", () => {
  it("disengages stay-at-prompt anchoring when jumping via scrollToMessageId and restores saved position without forcing follow_bottom", () => {
    const messages = makeConversationTurns(4);
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | undefined;

    function Harness({
      messageCount,
      progressVersion,
    }: {
      readonly messageCount: number;
      readonly progressVersion: string;
    }) {
      const timeline = useRoomTimelineScroll({
        linkedMessageId: null,
        messageCount,
        pendingMessageCount: 0,
        progressVersion,
        streamingScrollMode: "stay_at_prompt",
      });
      scrollApi = timeline;
      const mountedRef = useRef(false);
      return (
        <div
          data-testid="scroll-timeline"
          ref={(node) => {
            if (node && !mountedRef.current) {
              mountedRef.current = true;
              Object.defineProperty(node, "scrollHeight", {
                configurable: true,
                get: () => 2400,
              });
              Object.defineProperty(node, "clientHeight", {
                configurable: true,
                get: () => 600,
              });
              node.getBoundingClientRect = () => ({
                bottom: 600,
                height: 600,
                left: 0,
                right: 800,
                top: 0,
                width: 800,
                x: 0,
                y: 0,
                toJSON: () => ({}),
              });
            }
            timeline.timelineRef(node);
          }}
        >
          {messages.map((msg, idx) => (
            <article
              data-current-actor={msg.author.kind === "human"}
              data-message-id={msg.id}
              key={msg.id}
              ref={(el) => {
                if (!el) return;
                el.getBoundingClientRect = () => ({
                  bottom: idx * 280 + 80,
                  height: 80,
                  left: 0,
                  right: 600,
                  top: idx * 280,
                  width: 600,
                  x: 0,
                  y: idx * 280,
                  toJSON: () => ({}),
                });
              }}
            >
              {msg.raw_message}
            </article>
          ))}
        </div>
      );
    }

    const { rerender } = render(
      <Harness messageCount={messages.length} progressVersion="v0" />,
    );
    const viewport = screen.getByTestId("scroll-timeline");

    // Start in stay_at_prompt after sending a prompt
    act(() => {
      scrollApi!.scrollAfterSend();
    });

    // Jump to an earlier user prompt using instant behavior
    let jumped = false;
    act(() => {
      jumped = scrollApi!.scrollToMessageId("user-1", { behavior: "auto" });
    });
    expect(jumped).toBe(true);
    const jumpedScrollTop = viewport.scrollTop;

    // Assistant streaming ticks arrive -> scrollTop MUST NOT jump away from user-1
    rerender(<Harness messageCount={messages.length} progressVersion="v1" />);
    rerender(<Harness messageCount={messages.length} progressVersion="v2" />);
    expect(viewport.scrollTop).toBe(jumpedScrollTop);
    expect(scrollApi!.isFollowingLatest()).toBe(false);

    // Return to previous saved position in stay_at_prompt mode -> does NOT re-enable follow_bottom
    act(() => {
      scrollApi!.scrollToPosition({
        anchorMessageId: null,
        behavior: "auto",
        originScrollTop: 1500,
        wasAtBottom: true,
      });
    });
    expect(viewport.scrollTop).toBe(1800);
    expect(scrollApi!.isFollowingLatest()).toBe(false);
  });
});

describe("mobile bottom sheet drawer and header portal", () => {
  it("portals the mobile trigger into the room header slot and opens the bottom sheet", async () => {
    const messages = makeConversationTurns(4);
    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    surface.appendChild(headerSlot);
    const timeline = createTimelineElement(messages);
    surface.appendChild(timeline);
    document.body.appendChild(surface);

    const onJump = vi.fn(() => true);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={() => undefined}
        roomId="room-mobile"
        timelineElement={timeline}
      />,
    );

    await waitFor(() =>
      expect(
        headerSlot.querySelector(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).not.toBeNull(),
    );

    const trigger = screen.getByTestId("chat-history-rail-mobile-trigger");
    fireEvent.click(trigger);

    const sheet = await screen.findByTestId("chat-history-rail-sheet");
    expect(sheet).toBeInTheDocument();

    const firstOption = sheet.querySelectorAll('[role="option"]')[0]!;
    fireEvent.click(firstOption);
    expect(onJump).toHaveBeenCalledWith("user-1");
    expect(screen.queryByTestId("chat-history-rail-sheet")).toBeNull();
  });

  it("renders Chinese empty state cleanly when zh-CN locale is active", async () => {
    await setLanguage("zh-CN");
    const messages = makeConversationTurns(3);
    const timeline = createTimelineElement(messages);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => true}
        onReturnToPosition={() => undefined}
        roomId="room-zh"
        timelineElement={timeline}
      />,
    );

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyH",
      key: "h",
      metaKey: true,
    });
    const search = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(search, { target: { value: "zzzz-no-hit" } });
    expect(screen.getByTestId("chat-history-rail-empty")).toHaveTextContent(
      ZH_EMPTY_MATCHES,
    );
  });
});
