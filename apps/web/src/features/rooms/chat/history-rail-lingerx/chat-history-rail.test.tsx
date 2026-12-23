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
import { lazy, Suspense, useRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type TeamHubMessagePresentation,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  resetLanguageForTest,
  setLanguage,
  translate,
  type Translation,
} from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/chat-history-rail.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { MessageTimeline } from "../message-timeline";
import { RoomChat } from "../room-chat";
import { TestRoomChrome } from "../room-chat.fixtures";
import { ResilientHistoryRail } from "../room-chat-timeline-section";
import {
  resetRoomTimelineReadingPositionsForTest,
  type ScrollToMessageResult,
  useRoomTimelineScroll,
} from "../use-room-timeline-scroll";
import { ChatHistoryRail } from "./chat-history-rail";
import {
  buildRailTicks,
  extractPromptEntries,
  filterPromptEntries,
  formatPromptRelativeTime,
  MAX_VISIBLE_RAIL_TICKS,
  splitHighlightedSegments,
  truncatePromptPreview,
} from "./prompt-projection";
import {
  isHistoryRailShortcut,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
} from "./rail-navigation-state";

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

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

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

function makeJumpResult(
  overrides?: Partial<ScrollToMessageResult>,
): ScrollToMessageResult {
  return {
    jumped: true,
    moved: true,
    startScrollTop: 2400,
    targetScrollTop: 120,
    ...overrides,
  };
}

function createTimelineElement(
  messages: readonly TeamHubMessage[],
  options?: {
    readonly clientHeight?: number;
    readonly clientWidth?: number;
    readonly scrollHeight?: number;
    readonly scrollTop?: number;
  },
): HTMLDivElement {
  const timeline = document.createElement("div");
  timeline.className = "room-timeline";
  const scrollHeight = options?.scrollHeight ?? 3000;
  const clientHeight = options?.clientHeight ?? 600;
  const clientWidth = options?.clientWidth ?? 960;
  let currentScrollTop = options?.scrollTop ?? scrollHeight - clientHeight;

  Object.defineProperty(timeline, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(timeline, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(timeline, "clientWidth", {
    configurable: true,
    get: () => clientWidth,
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

function installViewportMatchMedia(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Set<() => void>();
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    get: () => width,
  });
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    addEventListener: (
      _type: string,
      cb: EventListenerOrEventListenerObject,
    ) => {
      if (typeof cb === "function") listeners.add(cb as () => void);
    },
    addListener: () => undefined,
    dispatchEvent: () => true,
    matches: query.includes("max-width: 767px") ? width <= 767 : false,
    media: query,
    onchange: null,
    removeEventListener: (
      _type: string,
      cb: EventListenerOrEventListenerObject,
    ) => {
      if (typeof cb === "function") listeners.delete(cb as () => void);
    },
    removeListener: () => undefined,
  }));

  return {
    setWidth(nextWidth: number) {
      width = nextWidth;
      for (const listener of listeners) listener();
      window.dispatchEvent(new Event("resize"));
    },
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  resetRoomTimelineReadingPositionsForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("prompt projection, media fallbacks, filtering, Unicode safety, and relative timestamps", () => {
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

    const zhEntries = extractPromptEntries([messages[1]!], {
      language: "zh-CN",
      t: makeZhTranslation().t,
    });
    expect(zhEntries[0]!.preview).toBe(ZH_IMAGE_FALLBACK);
  });

  it("never splits UTF-16 emoji surrogate pairs on truncation and preserves exact highlight indices after Turkish dotted I", () => {
    // 118 ASCII chars + emoji (2 UTF-16 units) + trailing 'b' => 121 UTF-16 units / 120 graphemes
    const emojiPrompt = `${"a".repeat(118)}\u{1F600}b`;
    const truncated = truncatePromptPreview(emojiPrompt, 120);
    expect(hasLoneSurrogate(truncated)).toBe(false);
    expect(truncated).toBe(emojiPrompt);

    const longerEmojiPrompt = `${"a".repeat(118)}\u{1F600}bc`;
    const truncatedLonger = truncatePromptPreview(longerEmojiPrompt, 120);
    expect(hasLoneSurrogate(truncatedLonger)).toBe(false);
    expect(truncatedLonger.endsWith("\u2026")).toBe(true);
    expect(truncatedLonger).toContain("\u{1F600}");

    // Turkish capital dotted I (\u0130) expands to 2 code units under toLocaleLowerCase()
    const segments = splitHighlightedSegments(
      "\u0130stanbul \u{1F600} target check",
      "target",
    );
    expect(segments).toEqual([
      { matched: false, text: "\u0130stanbul \u{1F600} " },
      { matched: true, text: "target" },
      { matched: false, text: " check" },
    ]);
    for (const seg of segments) {
      expect(hasLoneSurrogate(seg.text)).toBe(false);
    }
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

describe("RoomChat threshold (< 3 hidden vs >= 3 visible), spotlight isolation, and error boundary resilience", () => {
  it("hides the rail when prompts < 3, mounts with #1935 spotlight when >= 3 (side chats included)", async () => {
    installViewportMatchMedia(1280);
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

      // Open via Cmd+Alt+P, click first prompt -> spotlight activates + return capsule portals to footer slot!
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyP",
        key: "p",
        metaKey: true,
      });
      const popover = await screen.findByTestId("chat-history-rail-popover");
      const options = popover.querySelectorAll('[role="option"]');
      expect(options).toHaveLength(4);

      fireEvent.click(options[0]!);
      await waitFor(() => {
        const target = screen
          .getAllByRole("article")
          .find((el) => el.dataset.messageId === "user-1");
        expect(target).toHaveClass("message-row-focused");
        expect(target).toHaveAttribute("data-focus-pulse", "odd");
      });

      const returnCapsule = await screen.findByTestId(
        "chat-history-rail-return",
      );
      expect(
        returnCapsule.closest("[data-history-rail-return-slot]"),
      ).not.toBeNull();
    } finally {
      scrollSpy.mockRestore();
      queryClient2.clear();
    }
  });

  it("isolates lazy chunk load failure via ResilientHistoryRail so the chat timeline never crashes", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const FailingChunk = lazy(() =>
      Promise.reject(new Error("Failed to fetch dynamically imported module")),
    );

    render(
      <div data-testid="timeline-shell">
        <article data-testid="message-content">Timeline stays alive</article>
        <ResilientHistoryRail roomId="room-offline">
          <FailingChunk />
        </ResilientHistoryRail>
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("message-content")).toHaveTextContent(
        "Timeline stays alive",
      );
    });
    expect(screen.queryByTestId("chat-history-rail")).toBeNull();
    consoleErrorSpy.mockRestore();
  });

  it("keeps rail focusedMessageNonce isolated from out-of-page LinkedSourceMessagePanel focusNonce", () => {
    const messages = makeConversationTurns(3);
    const linkedOutOfPage = makeMessage({
      authorKind: "human",
      id: "old-linked-msg",
      raw_message: "Out of page linked source",
    });

    const baseProps = {
      actorDisplayNames: { "actor-agent": "Linger", "actor-human": "Alex" },
      actorKinds: { "actor-agent": "agent", "actor-human": "human" } as const,
      backgroundTasks: [],
      canLoadOlder: false,
      currentActorId: "actor-human",
      documentMetadata: {},
      documentTitles: {},
      emptyState: null,
      focusedMessageId: "user-1",
      focusedMessageNonce: 1,
      linkedSource: { kind: "ready" as const, message: linkedOutOfPage },
      linkedSourceNonce: 1,
      loadingDocumentIds: new Set<string>(),
      loadingOlder: false,
      memoryRevisions: [],
      messages,
      onCancel: vi.fn(),
      onCardDecision: vi.fn(),
      onCloseLinkedSource: vi.fn(),
      onCreateIssueMessage: vi.fn(),
      onForwardMessage: vi.fn(),
      onInspectTask: vi.fn(),
      onInspectWorkItem: vi.fn(),
      onMentionAuthor: vi.fn(),
      onNavigateWebSearch: vi.fn(),
      onOpenAgentActivity: vi.fn(),
      onOpenAgentMemory: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenDirectChat: vi.fn(),
      onOpenMessageFile: vi.fn(),
      onOpenProfile: vi.fn(),
      onOpenThread: vi.fn(),
      onOpenUrl: vi.fn(),
      onReply: vi.fn(),
      onRestoreToDraft: vi.fn(),
      onRetry: vi.fn(),
      onTogglePin: vi.fn(),
      pendingMessages: [],
      pinnedMessageIds: new Set<string>(),
      presentations: {},
      redeliverRoomRun: vi.fn(),
      resumeRoomRun: vi.fn(),
      runStatuses: [],
      runtimePresentationEventsByRunStatusId: {},
      scopeKey: ["scope-1"],
      selectedContextMessageIds: new Set<string>(),
      settledLiveReplyMessageIds: new Set<string>(),
      tenantId: "tenant-1",
      workspaceAgentIds: new Set<string>(),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MessageTimeline {...baseProps} />
      </QueryClientProvider>,
    );
    const linkedArticleBefore = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "old-linked-msg");
    const railTargetBefore = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "user-1");
    expect(linkedArticleBefore).toHaveAttribute("data-focus-pulse", "odd");
    expect(railTargetBefore).toHaveAttribute("data-focus-pulse", "odd");

    // Rail jump bumps focusedMessageNonce 1 -> 2, while linkedSourceNonce stays 1
    rerender(
      <QueryClientProvider client={queryClient}>
        <MessageTimeline {...baseProps} focusedMessageNonce={2} />
      </QueryClientProvider>,
    );
    const linkedArticleAfter = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "old-linked-msg");
    const railTargetAfter = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "user-1");
    expect(railTargetAfter).toHaveAttribute("data-focus-pulse", "even");
    expect(linkedArticleAfter).toHaveAttribute("data-focus-pulse", "odd");
    queryClient.clear();
  });
});

describe("keyboard shortcuts (conflict-free Cmd/Ctrl+Alt+P), surface scoping, focus safety, and popover Enter handling", () => {
  it("ignores macOS Hide Others Cmd+Alt+H, checks key chord before DOM scan, toggles closed on second press, and respects competing dialogs/surfaces", async () => {
    installViewportMatchMedia(1280);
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
    const onJump = vi.fn(() => makeJumpResult());
    const onReturn = vi.fn();

    render(
      <div>
        <aside className="app-navigation">
          <button data-testid="nav-btn" type="button">
            Nav
          </button>
        </aside>
        <div className="room-chat-column" data-testid="other-room">
          <textarea data-testid="other-room-input" />
        </div>
        <div className="room-chat-column" data-testid="active-room">
          <textarea data-testid="mock-composer" />
          <ChatHistoryRail
            awayFromLatest={false}
            messages={messages}
            onJumpToMessage={onJump}
            onReturnToPosition={onReturn}
            roomId="room-kbd"
            timelineElement={timeline}
          />
        </div>
      </div>,
    );
    // Attach timeline inside the active room column
    screen.getByTestId("active-room").appendChild(timeline);

    // Ordinary keypresses & Cmd+Alt+H MUST NOT touch the DOM at all
    const qsaSpy = vi.spyOn(document, "querySelectorAll");
    expect(
      isHistoryRailShortcut(
        new KeyboardEvent("keydown", { code: "KeyA", key: "a" }),
        { timelineElement: timeline },
      ),
    ).toBe(false);
    expect(
      isHistoryRailShortcut(
        new KeyboardEvent("keydown", {
          altKey: true,
          code: "KeyH",
          key: "h",
          metaKey: true,
        }),
        { timelineElement: timeline },
      ),
    ).toBe(false);
    expect(qsaSpy).not.toHaveBeenCalled();
    qsaSpy.mockRestore();

    // Focus in sidebar navigation or another room column must NOT steal Cmd+Alt+P
    screen.getByTestId("nav-btn").focus();
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();

    screen.getByTestId("other-room-input").focus();
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();

    // Hidden room must NOT claim Cmd+Alt+P
    const composer = screen.getByTestId("mock-composer");
    composer.focus();
    timeline.style.display = "none";
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    timeline.style.display = "";

    // Unrelated open modal blocks Cmd+Alt+P
    const unrelatedDialog = document.createElement("dialog");
    unrelatedDialog.setAttribute("open", "");
    document.body.appendChild(unrelatedDialog);
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    unrelatedDialog.remove();

    // Alt+J must NOT hijack typing inside composer textarea
    const altJInsideComposer = new KeyboardEvent("keydown", {
      altKey: true,
      code: "KeyJ",
      key: "j",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(altJInsideComposer, "target", { value: composer });
    expect(
      isHistoryRailShortcut(altJInsideComposer, { timelineElement: timeline }),
    ).toBe(false);

    // Cmd+Alt+P opens cleanly from active composer
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    await screen.findByTestId("chat-history-rail-popover");
    const searchInput = screen.getByTestId("chat-history-rail-search");
    await waitFor(() => expect(document.activeElement).toBe(searchInput));

    // Pressing Cmd+Alt+P a SECOND time while our own dialog is open toggles it CLOSED and restores focus!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(composer));

    // Re-open with Ctrl+Alt+P, filter, navigate arrows, test Esc and Enter in search input
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      key: "p",
    });
    const popover2 = await screen.findByTestId("chat-history-rail-popover");
    const searchInput2 = screen.getByTestId("chat-history-rail-search");
    fireEvent.keyDown(searchInput2, { key: "ArrowDown" });
    expect(
      popover2
        .querySelector('[data-highlighted="true"]')
        ?.getAttribute("data-prompt-id"),
    ).toBe("u1");
    expect(
      screen.getByTestId("chat-history-rail-timestamp").textContent?.trim(),
    ).not.toBe("");

    fireEvent.change(searchInput2, { target: { value: ZH_QUERY_THEME } });
    const filteredOptions = popover2.querySelectorAll('[role="option"]');
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0]!.querySelector("mark")?.textContent).toBe(
      ZH_QUERY_THEME,
    );

    fireEvent.change(searchInput2, { target: { value: "no-match-xyz" } });
    expect(screen.getByTestId("chat-history-rail-empty")).toBeInTheDocument();

    fireEvent.keyDown(searchInput2, { key: "Escape" });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(composer));

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      key: "p",
    });
    const searchInput3 = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(searchInput3, { target: { value: "keyboard" } });
    fireEvent.keyDown(searchInput3, { key: "Enter" });
    expect(onJump).toHaveBeenCalledWith("u3");
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
  });

  it("never hijacks Enter on focused Clear button or focused prompt row buttons", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(5);
    const timeline = createTimelineElement(messages);
    const onJump = vi.fn(() => makeJumpResult());

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={() => undefined}
        roomId="room-focus-enter"
        timelineElement={timeline}
      />,
    );

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    const searchInput = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(searchInput, { target: { value: "release" } });

    // Tab to Clear filter button and press Enter -> must NOT jump to a prompt!
    const clearBtn = screen.getByTestId("chat-history-rail-clear");
    clearBtn.focus();
    const enterOnClear = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    clearBtn.dispatchEvent(enterOnClear);
    expect(enterOnClear.defaultPrevented).toBe(false);
    expect(onJump).not.toHaveBeenCalled();

    // Clicking clear resets filter cleanly
    fireEvent.click(clearBtn);
    expect((searchInput as HTMLInputElement).value).toBe("");

    // Hover/highlight last row, then focus first row button -> focusing syncs highlight and clicking activates first row!
    const options = screen
      .getByTestId("chat-history-rail-popover")
      .querySelectorAll<HTMLButtonElement>('[role="option"]');
    fireEvent.mouseEnter(options[4]!);
    expect(options[4]!.getAttribute("data-highlighted")).toBe("true");

    fireEvent.focus(options[0]!);
    expect(options[0]!.tagName).toBe("BUTTON");
    expect(options[0]!.getAttribute("data-highlighted")).toBe("true");
    const enterOnRow = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    options[0]!.dispatchEvent(enterOnRow);
    expect(enterOnRow.defaultPrevented).toBe(false);
    fireEvent.click(options[0]!);
    expect(onJump).toHaveBeenCalledWith("user-1");
  });

  it("opens after hover-intent delay and stays open across the pointer bridge", () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();
    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-hover"
        timelineElement={timeline}
      />,
    );

    const rail = screen.getByTestId("chat-history-rail");

    fireEvent.mouseEnter(rail);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.mouseLeave(rail);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();

    fireEvent.mouseEnter(rail);
    act(() => {
      vi.advanceTimersByTime(160);
    });
    const popover = screen.getByTestId("chat-history-rail-popover");
    expect(popover).toBeInTheDocument();

    fireEvent.mouseLeave(rail);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseEnter(screen.getByTestId("chat-history-rail-hover-bridge"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByTestId("chat-history-rail-popover")).toBeInTheDocument();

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

describe("return anchor capsule lifecycle, hop stability, and non-overlapping placement", () => {
  it("ignores failed or stationary/tiny jumps, survives rapid consecutive hops without self-dismissing, and auto-dismisses only after returning", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(6);
    const timeline = createTimelineElement(messages, {
      clientHeight: 600,
      scrollHeight: 3000,
      scrollTop: 2400,
    });
    let programmaticActive = false;
    const onJump = vi.fn((id: string): ScrollToMessageResult => {
      if (id === "user-6") {
        // Stationary / tiny 44px excursion -> no movement committed
        return {
          jumped: false,
          moved: false,
          startScrollTop: 2400,
          targetScrollTop: 2356,
        };
      }
      if (id === "user-1") {
        programmaticActive = true;
        return {
          jumped: true,
          moved: true,
          startScrollTop: timeline.scrollTop,
          targetScrollTop: 100,
        };
      }
      if (id === "user-4") {
        // Second hop downward while first jump was active
        programmaticActive = true;
        return {
          jumped: true,
          moved: true,
          startScrollTop: timeline.scrollTop,
          targetScrollTop: 1600,
        };
      }
      return makeJumpResult();
    });
    const onReturn = vi.fn();

    render(
      <ChatHistoryRail
        awayFromLatest
        isProgrammaticNavActive={() => programmaticActive}
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={onReturn}
        roomId="room-hops"
        showUnreadJump
        timelineElement={timeline}
      />,
    );

    // 1. Stationary/tiny jump must NOT show return capsule
    const tick6 = screen
      .getByTestId("chat-history-rail")
      .querySelector('[data-tick-message-id="user-6"]')!;
    fireEvent.click(tick6);
    expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();

    // 2. Real jump UP to user-1 -> capsule appears with fallback bottom-24 above RoomUnreadJump
    const tick1 = screen
      .getByTestId("chat-history-rail")
      .querySelector('[data-tick-message-id="user-1"]')!;
    fireEvent.click(tick1);
    const capsule = await screen.findByTestId("chat-history-rail-return");
    expect(capsule.className).toContain("bottom-24");

    // Simulate intermediate smooth-scroll frame still near bottom -> must NOT self-dismiss
    timeline.scrollTop = 2350;
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // Complete first hop at 100
    timeline.scrollTop = 100;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // 3. Rapid consecutive hop DOWN to user-4 while downward scroll events animate -> must NOT self-dismiss
    const tick4 = screen
      .getByTestId("chat-history-rail")
      .querySelector('[data-tick-message-id="user-4"]')!;
    fireEvent.click(tick4);
    timeline.scrollTop = 900;
    fireEvent.scroll(timeline);
    timeline.scrollTop = 1600;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // 4. Clicking return restores original pre-hop-1 reading anchor (2400)
    fireEvent.click(screen.getByTestId("chat-history-rail-return"));
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(onReturn.mock.calls[0]![0]).toMatchObject({
      originScrollTop: 2400,
      wasAtBottom: true,
    });
    expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();

    // 5. Jump again, then manually scroll back to bottom -> auto-dismisses
    timeline.scrollTop = 2400;
    fireEvent.click(tick1);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();
    timeline.scrollTop = 100;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    fireEvent.wheel(timeline);
    timeline.scrollTop = 2380;
    fireEvent.scroll(timeline);
    await waitFor(() =>
      expect(screen.queryByTestId("chat-history-rail-return")).toBeNull(),
    );
  });

  it("never auto-dismisses while programmatic navigation is active or before leaving origin zone", () => {
    const bottomAnchor = {
      anchorMessageId: "user-9",
      anchorOffset: 0,
      direction: "up" as const,
      followIntent: "follow_bottom" as const,
      hopId: 1,
      jumpedAtMs: 1000,
      originScrollTop: 2400,
      targetMessageId: "user-1",
      targetScrollTop: 120,
      wasAtBottom: true,
    };

    expect(
      shouldAutoDismissReturnAnchor(
        bottomAnchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 2400 },
        {
          hasLeftOriginZone: true,
          hasSettledFromJump: true,
          programmaticNavActive: true,
          userInteracted: true,
        },
      ),
    ).toBe(false);

    expect(
      shouldAutoDismissReturnAnchor(
        bottomAnchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 2345 },
        {
          hasLeftOriginZone: false,
          hasSettledFromJump: true,
          programmaticNavActive: false,
          userInteracted: false,
        },
      ),
    ).toBe(false);

    const midAnchor = {
      ...bottomAnchor,
      originScrollTop: 1800,
      wasAtBottom: false,
    };
    expect(
      shouldAutoDismissReturnAnchor(
        midAnchor,
        { clientHeight: 600, scrollHeight: 3000, scrollTop: 1770 },
        {
          hasLeftOriginZone: true,
          hasSettledFromJump: true,
          programmaticNavActive: false,
          userInteracted: true,
        },
      ),
    ).toBe(true);
  });
});

describe("smooth scrolling, stay-at-prompt streaming, top-pagination suppression, and exact signed offset return", () => {
  it("prevents smooth-scroll frames from fighting stay-at-prompt streaming, suppresses top pagination, chases moving bottom, and restores exact mid-row reading position", () => {
    const messages = makeConversationTurns(6);
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | undefined;
    let currentScrollHeight = 4000;
    let currentScrollTop = 3400;
    let extraHeightAboveRow4 = 0;
    const smoothTargets: number[] = [];

    function Harness({
      messageCount,
      progressVersion,
      streamingScrollMode,
    }: {
      readonly messageCount: number;
      readonly progressVersion: string;
      readonly streamingScrollMode: "follow_bottom" | "stay_at_prompt";
    }) {
      const timeline = useRoomTimelineScroll({
        linkedMessageId: null,
        messageCount,
        pendingMessageCount: 0,
        progressVersion,
        streamingScrollMode,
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
                get: () => currentScrollHeight,
              });
              Object.defineProperty(node, "clientHeight", {
                configurable: true,
                get: () => 600,
              });
              Object.defineProperty(node, "scrollTop", {
                configurable: true,
                get: () => currentScrollTop,
                set: (value: number) => {
                  currentScrollTop = Math.max(
                    0,
                    Math.min(currentScrollHeight - 600, value),
                  );
                },
              });
              node.scrollTo = vi.fn((arg?: ScrollToOptions | number) => {
                if (
                  typeof arg === "object" &&
                  arg !== null &&
                  typeof arg.top === "number"
                ) {
                  // Simulate async browser smooth scroll: record target without snapping immediately
                  smoothTargets.push(arg.top);
                }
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
                el.getBoundingClientRect = () => {
                  // Place rows at deterministic document positions relative to currentScrollTop
                  const docTop =
                    idx === 6
                      ? 1500 + extraHeightAboveRow4
                      : idx * 300 + (idx > 6 ? extraHeightAboveRow4 : 0);
                  const viewportTop = docTop - currentScrollTop;
                  return {
                    bottom: viewportTop + 360,
                    height: 360,
                    left: 0,
                    right: 600,
                    top: viewportTop,
                    width: 600,
                    x: 0,
                    y: viewportTop,
                    toJSON: () => ({}),
                  };
                };
              }}
            >
              {msg.raw_message}
            </article>
          ))}
        </div>
      );
    }

    const { rerender } = render(
      <Harness
        messageCount={messages.length}
        progressVersion="v0"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    const viewport = screen.getByTestId("scroll-timeline");
    if (!(viewport instanceof HTMLDivElement)) {
      throw new Error("Expected HTMLDivElement viewport");
    }

    // 1. P1 #1: Smooth jump in stay_at_prompt from 3400 -> early frame 3360 + streaming growth to 4110
    currentScrollTop = 3400;
    let jumpRes!: ScrollToMessageResult;
    act(() => {
      jumpRes = scrollApi!.scrollToMessageId("user-1", { behavior: "smooth" });
    });
    expect(jumpRes.jumped).toBe(true);
    expect(jumpRes.moved).toBe(true);
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);

    // Early smooth-scroll animation frame moves 3400 -> 3360 (still within 80px of bottom)
    currentScrollTop = 3360;
    let userScrolled = true;
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);

    // Streaming grows timeline by 110px (maxScrollTop becomes 3510) -> must NOT snap back to 3510!
    currentScrollHeight = 4110;
    rerender(
      <Harness
        messageCount={messages.length}
        progressVersion="v1"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(currentScrollTop).toBe(3360);

    // Smooth scroll nears top (120px, then 0px) -> recordTimelineScroll MUST return false (suppressing fetchNextPage!)
    currentScrollTop = 120;
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);

    currentScrollTop = 0;
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);

    // Even a trailing scroll event at 0 right after completion must stay suppressed
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);

    // 2. P1 #3: Stationary / tiny 44px jump returns { jumped: false, moved: false }
    currentScrollTop = 180;
    act(() => {
      // user-2 is at docTop = 600 -> desiredTop = 600 - 144 = 456 (moved = true);
      // set scrollTop = 412 so displacement is 44px < 64px!
      currentScrollTop = 412;
      jumpRes = scrollApi!.scrollToMessageId("user-2", { behavior: "smooth" });
    });
    expect(jumpRes.jumped).toBe(false);
    expect(jumpRes.moved).toBe(false);

    // Missing target returns { jumped: false, moved: false }
    act(() => {
      jumpRes = scrollApi!.scrollToMessageId("missing-id");
    });
    expect(jumpRes.jumped).toBe(false);
    expect(jumpRes.moved).toBe(false);

    // 3. P1 #2: Exact signed mid-row reading position return (origin 1780, anchor row at 1500 => anchorOffset = -280)
    currentScrollHeight = 4110;
    currentScrollTop = 1780;
    extraHeightAboveRow4 = 0;
    act(() => {
      scrollApi!.scrollToMessageId("user-1", { behavior: "auto" });
    });
    expect(currentScrollTop).toBe(0);

    // Return with anchorMessageId="user-4" (idx=6, docTop=1500), anchorOffset=-280 -> lands at exact 1780 (NOT 1500!)
    act(() => {
      scrollApi!.scrollToPosition({
        anchorMessageId: "user-4",
        anchorOffset: -280,
        behavior: "auto",
        followIntent: "manual",
        originScrollTop: 1780,
        wasAtBottom: false,
      });
    });
    expect(currentScrollTop).toBe(1780);

    // Even if 120px of earlier content grew above row 4 while away, return adjusts to 1780 + 120 = 1900!
    extraHeightAboveRow4 = 120;
    currentScrollTop = 0;
    act(() => {
      scrollApi!.scrollToPosition({
        anchorMessageId: "user-4",
        anchorOffset: -280,
        behavior: "auto",
        followIntent: "manual",
        originScrollTop: 1780,
        wasAtBottom: false,
      });
    });
    expect(currentScrollTop).toBe(1900);

    // 4. P1 #2: stay_at_prompt origin 3350 while streaming grows bottom to 4400 -> returns to 3350, NOT 4400!
    currentScrollHeight = 5000;
    currentScrollTop = 0;
    act(() => {
      scrollApi!.scrollToPosition({
        anchorMessageId: null,
        anchorOffset: null,
        behavior: "auto",
        followIntent: "manual",
        originScrollTop: 3350,
        wasAtBottom: true,
      });
    });
    expect(currentScrollTop).toBe(3350);
    expect(scrollApi!.isFollowingLatest()).toBe(false);

    // 5. P1 #1: Returning to a moving bottom in follow_bottom mode chases streaming growth and re-engages follow
    rerender(
      <Harness
        messageCount={messages.length}
        progressVersion="v2"
        streamingScrollMode="follow_bottom"
      />,
    );
    currentScrollHeight = 4000;
    currentScrollTop = 100;
    smoothTargets.length = 0;
    act(() => {
      scrollApi!.scrollToPosition({
        anchorMessageId: null,
        anchorOffset: null,
        behavior: "smooth",
        followIntent: "follow_bottom",
        originScrollTop: 3400,
        wasAtBottom: true,
      });
    });
    expect(smoothTargets.at(-1)).toBe(3400);
    // Streaming grows bottom while smooth return is in flight (4000 -> 4600, maxScrollTop = 4000)
    currentScrollHeight = 4600;
    rerender(
      <Harness
        messageCount={messages.length}
        progressVersion="v3"
        streamingScrollMode="follow_bottom"
      />,
    );
    expect(smoothTargets.at(-1)).toBe(4000);
    // Smooth return completes via scrollend -> snaps to live bottom 4000 and re-engages auto-follow!
    currentScrollTop = 3850;
    act(() => {
      viewport.dispatchEvent(new Event("scrollend"));
    });
    expect(currentScrollTop).toBe(4000);
    expect(scrollApi!.isFollowingLatest()).toBe(true);

    // 6. Genuine user wheel interrupts programmatic navigation immediately
    currentScrollTop = 3400;
    act(() => {
      scrollApi!.scrollToMessageId("user-1", { behavior: "smooth" });
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);
    act(() => {
      fireEvent.wheel(viewport);
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);
  });
});

describe("real ChatHistoryRail streaming performance isolation (220+ messages, zero author scan churn)", () => {
  it("avoids re-rendering real ChatHistoryRail and avoids reading human authors during 25 assistant streaming updates and assistant presentation/metadata churn", () => {
    installViewportMatchMedia(1280);
    const baseMessages = makeConversationTurns(110); // 220 messages
    expect(baseMessages).toHaveLength(220);

    let humanAuthorReads = 0;
    let humanCreatedAtReads = 0;
    let humanRawMessageReads = 0;
    const instrumentedMessages: TeamHubMessage[] = baseMessages.map((msg) => {
      if (msg.author.kind !== "human") return msg;
      const { author, created_at, raw_message } = msg;
      const copy: TeamHubMessage = { ...msg };
      Object.defineProperty(copy, "author", {
        configurable: true,
        enumerable: true,
        get() {
          humanAuthorReads += 1;
          return author;
        },
      });
      Object.defineProperty(copy, "created_at", {
        configurable: true,
        enumerable: true,
        get() {
          humanCreatedAtReads += 1;
          return created_at;
        },
      });
      Object.defineProperty(copy, "raw_message", {
        configurable: true,
        enumerable: true,
        get() {
          humanRawMessageReads += 1;
          return raw_message;
        },
      });
      return copy;
    });

    const timeline = createTimelineElement(instrumentedMessages);
    const onJump = vi.fn(() => makeJumpResult());
    const onReturn = vi.fn();

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        documentMetadata={{}}
        messages={instrumentedMessages}
        onJumpToMessage={onJump}
        onReturnToPosition={onReturn}
        presentations={{}}
        roomId="room-perf"
        timelineElement={timeline}
      />,
    );

    // Mount reads each human prompt once; verify ticks mounted then reset counters.
    expect(
      screen.getByTestId("chat-history-rail").querySelectorAll("button"),
    ).toHaveLength(MAX_VISIBLE_RAIL_TICKS);
    expect(humanAuthorReads).toBeGreaterThan(0);
    humanAuthorReads = 0;
    humanCreatedAtReads = 0;
    humanRawMessageReads = 0;

    // 25 assistant tail streaming ticks + assistant presentation updates + unrelated documentMetadata updates
    let current = instrumentedMessages;
    let presentations: Record<string, TeamHubMessagePresentation> = {};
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
      presentations = {
        ...presentations,
        [last.id]: {
          attachments: [],
          body: `${last.raw_message} token-${chunk}`,
          messageId: last.id,
        } as unknown as TeamHubMessagePresentation,
      };
      rerender(
        <ChatHistoryRail
          awayFromLatest={false}
          documentMetadata={{
            [`unrelated-doc-${chunk}`]: {
              title: `Assistant Artifact ${chunk}`,
            } as never,
          }}
          messages={current}
          onJumpToMessage={onJump}
          onReturnToPosition={onReturn}
          presentations={presentations}
          roomId="room-perf"
          timelineElement={timeline}
        />,
      );
    }

    // Real ChatHistoryRail bailed out on all 25 ticks: zero human author/created_at/raw_message reads!
    expect(humanAuthorReads).toBe(0);
    expect(humanCreatedAtReads).toBe(0);
    expect(humanRawMessageReads).toBe(0);
  });
});

describe("responsive breakpoints, mobile sheet focus containment, narrow desktop pane collapse, and zh-CN empty state", () => {
  it("portals mobile trigger at 390px, traps Tab focus inside the modal sheet, and unmounts the sheet cleanly on resize to desktop", async () => {
    const viewport = installViewportMatchMedia(390);
    const messages = makeConversationTurns(4);
    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    surface.appendChild(headerSlot);
    const timeline = createTimelineElement(messages, { clientWidth: 390 });
    surface.appendChild(timeline);
    document.body.appendChild(surface);

    const onJump = vi.fn(() => makeJumpResult());

    render(
      <div>
        <button data-testid="outside-btn" type="button">
          Outside
        </button>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={messages}
          onJumpToMessage={onJump}
          onReturnToPosition={() => undefined}
          roomId="room-mobile"
          timelineElement={timeline}
        />
      </div>,
    );

    await waitFor(() =>
      expect(
        headerSlot.querySelector(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).not.toBeNull(),
    );
    expect(screen.queryByTestId("chat-history-rail")).toBeNull();

    fireEvent.click(screen.getByTestId("chat-history-rail-mobile-trigger"));
    const sheetDialog = await screen.findByTestId(
      "chat-history-rail-sheet-dialog",
    );
    const sheet = screen.getByTestId("chat-history-rail-sheet");
    expect(sheet).toBeInTheDocument();

    // Tab containment inside mobile bottom sheet
    const focusables = [
      ...sheetDialog.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled])",
      ),
    ];
    expect(focusables.length).toBeGreaterThanOrEqual(4);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Resizing from 390px mobile to 1280px desktop MUST close & unmount the mobile sheet!
    Object.defineProperty(timeline, "clientWidth", {
      configurable: true,
      get: () => 1020,
    });
    act(() => {
      viewport.setWidth(1280);
    });
    expect(screen.queryByTestId("chat-history-rail-sheet")).toBeNull();
    expect(screen.queryByTestId("chat-history-rail-sheet-dialog")).toBeNull();
    expect(screen.getByTestId("chat-history-rail")).toBeInTheDocument();

    // ArrowDown / Enter are no longer swallowed after resize
    const arrowAfterResize = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "ArrowDown",
    });
    document.dispatchEvent(arrowAfterResize);
    expect(arrowAfterResize.defaultPrevented).toBe(false);
  });

  it("collapses right-edge ticks into a compact trigger when a desktop pane is squeezed below 720px", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages, { clientWidth: 640 });

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-narrow-pane"
        timelineElement={timeline}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-rail")).toBeNull();
      expect(
        screen.getByTestId("chat-history-rail-mobile-trigger"),
      ).toBeInTheDocument();
    });
  });

  it("renders Chinese empty state cleanly when zh-CN locale is active", async () => {
    installViewportMatchMedia(1280);
    await setLanguage("zh-CN");
    const messages = makeConversationTurns(3);
    const timeline = createTimelineElement(messages);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-zh"
        timelineElement={timeline}
      />,
    );

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "p",
      metaKey: true,
    });
    const search = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(search, { target: { value: "zzzz-no-hit" } });
    expect(screen.getByTestId("chat-history-rail-empty")).toHaveTextContent(
      ZH_EMPTY_MATCHES,
    );
  });
});
