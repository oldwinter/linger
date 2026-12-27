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
import { Profiler, Suspense, useRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installVitePreloadRecovery } from "@/app/vite-preload-recovery";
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
import { DeferredChatHistoryRail } from "../room-chat-timeline-section";
import {
  resetRoomTimelineReadingPositionsForTest,
  type ScrollToMessageResult,
  useRoomTimelineScroll,
} from "../use-room-timeline-scroll";
import { ChatHistoryRail } from "./chat-history-rail";
import {
  arePromptInputsEquivalent,
  buildRailTicks,
  extractPromptEntries,
  filterPromptEntries,
  formatPromptRelativeTime,
  MAX_VISIBLE_RAIL_TICKS,
  segmentGraphemesFallback,
  splitHighlightedSegments,
  truncatePromptPreview,
} from "./prompt-projection";
import {
  isHistoryRailShortcut,
  MIN_RETURN_DISPLACEMENT_PX,
  resolvePromptJumpScrollTop,
  resolveReturnAnchorScrollTop,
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

    // Fallback grapheme splitter keeps ZWJ family emoji, flag pairs, and combining marks intact
    const zwjFamily = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const cnFlag = "\u{1F1E8}\u{1F1F3}";
    const accentedE = "e\u0301";
    const clusters = segmentGraphemesFallback(
      `ab${zwjFamily}${cnFlag}${accentedE}z`,
    );
    expect(clusters).toEqual(["a", "b", zwjFamily, cnFlag, accentedE, "z"]);
    const fallbackTruncated = truncatePromptPreview(
      `${"a".repeat(8)}${zwjFamily}${cnFlag}end`,
      10,
      { forceFallbackSegmenter: true },
    );
    expect(fallbackTruncated).toBe(`${"a".repeat(8)}${zwjFamily}\u2026`);
    expect(hasLoneSurrogate(fallbackTruncated)).toBe(false);
  });

  it("invalidates WeakMap prompt cache when translate function changes without language prop or message fields mutate", () => {
    const imgMsg = makeMessage({
      attachments: [
        {
          available: true,
          document_id: "doc-cache-1",
          document_version_id: "ver-cache-1",
          filename: "pic.png",
          id: "att-cache-1",
          media_type: "image/png",
          sha256: "9".repeat(64),
          size_bytes: 100,
        },
      ],
      id: "cache-img",
      raw_message: "",
      segments: [],
    });
    expect(extractPromptEntries([imgMsg], { t: translate })[0]!.preview).toBe(
      "[Image]",
    );
    // Same object ref + omitted `language`, but switched translator `t` -> must NOT return stale English!
    expect(
      extractPromptEntries([imgMsg], { t: makeZhTranslation().t })[0]!.preview,
    ).toBe(ZH_IMAGE_FALLBACK);

    // Mutated text fields on the same message object invalidate cache cleanly
    const mutableMsg = makeMessage({
      id: "cache-mut",
      raw_message: "Initial text",
      segments: [{ content: "Initial text", type: "text" }],
    });
    expect(
      extractPromptEntries([mutableMsg], { t: translate })[0]!.preview,
    ).toBe("Initial text");
    (mutableMsg as { raw_message: string }).raw_message = "Updated text";
    (
      mutableMsg as { segments: Array<{ content: string; type: "text" }> }
    ).segments = [{ content: "Updated text", type: "text" }];
    expect(
      extractPromptEntries([mutableMsg], { t: translate })[0]!.preview,
    ).toBe("Updated text");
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

describe("RoomChat threshold (< 8 hidden vs >= 8 visible), spotlight isolation, and error boundary resilience", () => {
  it("hides the rail when prompts < 8, mounts with #1935 spotlight when >= 8 (side chats included)", async () => {
    installViewportMatchMedia(1280);
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-all";

    // Case 1: 7 human prompts (< 8) -> rail stays completely absent so short chats stay clean
    const sevenTurns = makeConversationTurns(7).map((m) => ({
      ...m,
      author: { ...m.author, tenant_id: tenantId },
      room_id: roomId,
      tenant_id: tenantId,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: sevenTurns,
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

    await screen.findByText(/User prompt number 7/);
    expect(screen.queryByTestId("chat-history-rail")).toBeNull();
    expect(screen.queryByTestId("chat-history-rail-mobile-trigger")).toBeNull();
    unmount();
    queryClient1.clear();

    // Case 2: Side chat room with 8 user prompts -> lazy rail mounts and triggers #1935 spotlight on jump
    const sideRoomId = "room-side-branch-1";
    const eightTurns = makeConversationTurns(8).map((m) => ({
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
      latest_room_seq: eightTurns.length,
      name: "Branch Exploration",
      read_through_room_seq: eightTurns.length,
      side_chat_of_room_id: roomId,
      tenant_id: tenantId,
      updated_at: "2026-12-23T10:10:00Z",
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: eightTurns,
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
      expect(rail.querySelectorAll("[data-tick-message-id]")).toHaveLength(8);

      // Open via Cmd+Alt+O, click first prompt -> spotlight activates + return capsule portals to footer slot!
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyO",
        key: "o",
        metaKey: true,
      });
      const popover = await screen.findByTestId("chat-history-rail-popover");
      const options = popover.querySelectorAll('[role="option"]');
      expect(options).toHaveLength(8);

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

  it("recovers from rejected lazy chunk loads on online without poisoning loader or triggering vite:preloadError reload", async () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();
    const reload = vi.fn();
    const stopPreloadRecovery = installVitePreloadRecovery({
      buildId: "build-rail-test",
      eventTarget: window,
      reload,
      storage: window.sessionStorage,
    });

    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages);
    let attempts = 0;
    const mockLoader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("Failed to fetch dynamically imported module");
        const preloadEvt = Object.assign(
          new Event("vite:preloadError", { cancelable: true }),
          { payload: err },
        );
        window.dispatchEvent(preloadEvt);
        throw err;
      }
      return { ChatHistoryRail };
    });

    try {
      render(
        <div data-testid="timeline-shell">
          <article data-testid="message-content">Timeline stays alive</article>
          <DeferredChatHistoryRail
            awayFromLatest={false}
            loader={mockLoader}
            messages={messages}
            onJumpToMessage={() => makeJumpResult()}
            onReturnToPosition={() => undefined}
            roomId="room-offline"
            timelineElement={timeline}
          />
        </div>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        vi.advanceTimersByTime(50);
      });

      // Attempt 1 failed: timeline stays alive, rail is null, AND vite:preloadError did NOT reload the page!
      expect(mockLoader).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByTestId("message-content")).toHaveTextContent(
        "Timeline stays alive",
      );
      expect(screen.queryByTestId("chat-history-rail")).toBeNull();

      // Browser comes back online -> invokes loader fresh (not poisoned!) and mounts real rail!
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockLoader).toHaveBeenCalledTimes(2);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByTestId("chat-history-rail")).toBeInTheDocument();
    } finally {
      stopPreloadRecovery();
      vi.useRealTimers();
    }
  });

  it("keeps rail focusedMessageNonce isolated from out-of-page LinkedSourceMessagePanel focusNonce including null", () => {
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
      linkedSourceNonce: null as number | null,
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
    const linkedArticleNullBefore = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "old-linked-msg");
    const railTargetBefore = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "user-1");
    expect(linkedArticleNullBefore).not.toHaveAttribute("data-focus-pulse");
    expect(railTargetBefore).toHaveAttribute("data-focus-pulse", "odd");

    // Rail jump bumps focusedMessageNonce 1 -> 2 while linkedSourceNonce is null -> must NOT inherit rail nonce!
    rerender(
      <QueryClientProvider client={queryClient}>
        <MessageTimeline {...baseProps} focusedMessageNonce={2} />
      </QueryClientProvider>,
    );
    const linkedArticleNullAfter = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "old-linked-msg");
    const railTargetAfter = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "user-1");
    expect(railTargetAfter).toHaveAttribute("data-focus-pulse", "even");
    expect(linkedArticleNullAfter).not.toHaveAttribute("data-focus-pulse");

    // With explicit linkedSourceNonce = 1, rail bumping focusedMessageNonce 2 -> 3 keeps linked at "odd"
    rerender(
      <QueryClientProvider client={queryClient}>
        <MessageTimeline
          {...baseProps}
          focusedMessageNonce={3}
          linkedSourceNonce={1}
        />
      </QueryClientProvider>,
    );
    const linkedArticleNum = screen
      .getAllByRole("article")
      .find((el) => el.dataset.messageId === "old-linked-msg");
    expect(linkedArticleNum).toHaveAttribute("data-focus-pulse", "odd");
    queryClient.clear();
  });
});

describe("keyboard shortcuts (conflict-free Cmd/Ctrl+Alt+O), profile/multi-rail scoping, focus safety, and Arrow roving focus", () => {
  it("blocks hover and shortcuts only while the mounted network popover is open", () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();
    const messages = makeConversationTurns(16);
    render(
      <>
        <div popover="auto" role="dialog">
          <div role="menu" />
        </div>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={messages}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-network"
          timelineElement={createTimelineElement(messages)}
        />
      </>,
    );

    // jsdom has no showPopover/hidePopover. Keep the same mounted element.
    const network = screen.getByRole("dialog", { hidden: true });
    const matches = network.matches.bind(network);
    let open = false;
    vi.spyOn(network, "matches").mockImplementation((selector) =>
      selector === ":popover-open" ? open : matches(selector),
    );
    const rail = screen.getByTestId("chat-history-rail");
    const search = () => screen.queryByTestId("chat-history-rail-search");
    const shortcut = () =>
      fireEvent.keyDown(window, { altKey: true, metaKey: true, key: "o" });
    const hover = () => {
      fireEvent.mouseEnter(rail);
      act(() => {
        vi.advanceTimersByTime(200);
      });
    };

    hover();
    expect(search()).toBeInTheDocument();
    fireEvent.mouseLeave(rail);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(search()).toBeNull();

    open = true;
    hover();
    expect(search()).toBeNull();
    shortcut();
    expect(search()).toBeNull();

    open = false;
    shortcut();
    expect(search()).toBeInTheDocument();
  });

  it("ignores macOS Hide Others Cmd+Alt+H and Chrome Page Setup Cmd+Alt+P with zero DOM scan, blocks profile panel, and toggles closed on second Cmd+Alt+O", async () => {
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
        <aside className="room-profile-panel">
          <button data-testid="profile-btn" type="button">
            Human Profile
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
    screen.getByTestId("active-room").appendChild(timeline);

    // Ordinary keys, Cmd+Alt+H (macOS Hide Others), and Cmd+Alt+P (Chrome Page Setup) MUST NOT touch the DOM!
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
    expect(
      isHistoryRailShortcut(
        new KeyboardEvent("keydown", {
          altKey: true,
          code: "KeyP",
          key: "p",
          metaKey: true,
        }),
        { timelineElement: timeline },
      ),
    ).toBe(false);
    expect(qsaSpy).not.toHaveBeenCalled();
    qsaSpy.mockRestore();

    // Focus in sidebar navigation, human profile panel, or another room column must NOT steal Cmd+Alt+O
    for (const testId of ["nav-btn", "profile-btn", "other-room-input"]) {
      screen.getByTestId(testId).focus();
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyO",
        key: "o",
        metaKey: true,
      });
      expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    }

    // Hidden room must NOT claim Cmd+Alt+O
    const composer = screen.getByTestId("mock-composer");
    composer.focus();
    timeline.style.display = "none";
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    timeline.style.display = "";

    // Unrelated open modal blocks Cmd+Alt+O
    const unrelatedDialog = document.createElement("dialog");
    unrelatedDialog.setAttribute("open", "");
    document.body.appendChild(unrelatedDialog);
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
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

    // Cmd+Alt+O opens cleanly from active composer
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    await screen.findByTestId("chat-history-rail-popover");
    const searchInput = screen.getByTestId("chat-history-rail-search");
    await waitFor(() => expect(document.activeElement).toBe(searchInput));

    // Pressing Cmd+Alt+O a SECOND time while our own dialog is open toggles it CLOSED and restores focus!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(composer));

    // Re-open with Ctrl+Alt+O, filter, navigate arrows, test Esc and Enter in search input
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      ctrlKey: true,
      key: "o",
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
      code: "KeyO",
      ctrlKey: true,
      key: "o",
    });
    const searchInput3 = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(searchInput3, { target: { value: "keyboard" } });
    fireEvent.keyDown(searchInput3, { key: "Enter" });
    expect(onJump).toHaveBeenCalledWith("u3");
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
  });

  it("never hijacks Enter on Clear button and keeps DOM focus locked to ArrowUp/ArrowDown when navigating prompt rows", async () => {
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
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const searchInput = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(searchInput, { target: { value: "release" } });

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

    fireEvent.click(clearBtn);
    expect((searchInput as HTMLInputElement).value).toBe("");

    // Focus row 0 via keyboard, then press ArrowDown -> BOTH highlight AND DOM activeElement move to row 1!
    const options = screen
      .getByTestId("chat-history-rail-popover")
      .querySelectorAll<HTMLButtonElement>('[role="option"]');
    act(() => {
      options[0]!.focus();
    });
    expect(options[0]!.getAttribute("data-highlighted")).toBe("true");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(options[1]!.getAttribute("data-highlighted")).toBe("true");
    expect(document.activeElement).toBe(options[1]);

    // Activating the focused row activates user-2 (never a stale different row)
    fireEvent.click(document.activeElement!);
    expect(onJump).toHaveBeenCalledWith("user-2");
  });

  it("prevents multiple mounted rails from opening duplicate popovers or duplicating mobile header portals", async () => {
    const viewport = installViewportMatchMedia(390);
    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(4);

    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    surface.appendChild(headerSlot);

    const colHidden = document.createElement("div");
    colHidden.className = "room-chat-column";
    colHidden.style.display = "none";
    const tlHidden = createTimelineElement(msgsA, { clientWidth: 390 });
    colHidden.appendChild(tlHidden);

    const colVisible = document.createElement("div");
    colVisible.className = "room-chat-column";
    const tlVisible = createTimelineElement(msgsB, { clientWidth: 390 });
    colVisible.appendChild(tlVisible);

    surface.appendChild(colHidden);
    surface.appendChild(colVisible);
    document.body.appendChild(surface);

    render(
      <>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsA}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-hidden"
          timelineElement={tlHidden}
        />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-visible"
          timelineElement={tlVisible}
        />
      </>,
    );

    // Hidden column MUST NOT duplicate the mobile header trigger!
    await waitFor(() => {
      expect(
        headerSlot.querySelectorAll(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).toHaveLength(1);
    });

    // Switch to desktop and make both columns visible with neutral document.body focus -> only 1 popover opens!
    colHidden.style.display = "";
    Object.defineProperty(tlHidden, "clientWidth", {
      configurable: true,
      get: () => 960,
    });
    Object.defineProperty(tlVisible, "clientWidth", {
      configurable: true,
      get: () => 960,
    });
    act(() => {
      viewport.setWidth(1280);
    });
    document.body.focus();
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("chat-history-rail-popover")).toHaveLength(
        1,
      );
    });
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

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest
        isProgrammaticNavActive={() => programmaticActive}
        latestJumpNonce={0}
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

    // 3. Canceled 2nd hop aimed near origin (user-5 -> targetScrollTop 2380) must KEEP return capsule intact!
    onJump.mockImplementationOnce(() => {
      programmaticActive = true;
      return {
        jumped: true,
        moved: true,
        startScrollTop: 100,
        targetScrollTop: 2380,
      };
    });
    const tick5 = screen
      .getByTestId("chat-history-rail")
      .querySelector('[data-tick-message-id="user-5"]')!;
    fireEvent.click(tick5);
    // User interrupts mid-flight at 500 -> capsule MUST stay visible pointing to 2400!
    fireEvent.wheel(timeline);
    timeline.scrollTop = 500;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // 4. Rapid consecutive hop DOWN to user-4 while downward scroll events animate -> must NOT self-dismiss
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

    // 5. Clicking return restores original pre-hop-1 reading anchor (2400)
    fireEvent.click(screen.getByTestId("chat-history-rail-return"));
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(onReturn.mock.calls[0]![0]).toMatchObject({
      originScrollTop: 2400,
      wasAtBottom: true,
    });
    expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();

    // 6. Quick Jump-to-Latest click immediately after jump (before 650ms guard) dismisses return capsule!
    timeline.scrollTop = 2400;
    fireEvent.click(tick1);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();
    timeline.scrollTop = 100;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        isProgrammaticNavActive={() => false}
        latestJumpNonce={1}
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={onReturn}
        roomId="room-hops"
        showUnreadJump={false}
        timelineElement={timeline}
      />,
    );
    expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();

    // 7. Jump again, leave origin zone, then rapidly press End + arrive at bottom -> auto-dismisses immediately!
    timeline.scrollTop = 2400;
    fireEvent.click(tick1);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();
    timeline.scrollTop = 100;
    programmaticActive = false;
    fireEvent.scroll(timeline);
    fireEvent.keyDown(timeline, { key: "End" });
    timeline.scrollTop = 2400;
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

describe("smooth scrolling (2->1->0 pagination guard, pending prepend isolation, resume persistence), stay-at-prompt streaming, and exact signed offset return", () => {
  it("keeps pagination suppressed through 2->1->0, blocks pending prepends from clobbering jumps, persists room resume scrollTop, chases moving bottom, and restores exact mid-row offset", () => {
    const messages = makeConversationTurns(6);
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | undefined;
    let currentScrollHeight = 4000;
    let currentScrollTop = 3400;
    let extraHeightAboveRow4 = 0;
    const smoothTargets: number[] = [];
    const roomScope = {
      accountId: "acc-1",
      roomId: "room-smooth-1",
      tenantId: "tenant-1",
      threadId: "main",
    };

    function Harness({
      firstMessageId = "user-1",
      messageCount,
      progressVersion,
      streamingScrollMode,
    }: {
      readonly firstMessageId?: string;
      readonly messageCount: number;
      readonly progressVersion: string;
      readonly streamingScrollMode: "follow_bottom" | "stay_at_prompt";
    }) {
      const timeline = useRoomTimelineScroll({
        firstMessageId,
        linkedMessageId: null,
        messageCount,
        pendingMessageCount: 0,
        progressVersion,
        scope: roomScope,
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

    const jumpTo = (messageId: string, behavior: ScrollBehavior = "smooth") =>
      scrollApi!.navigateProgrammatically({
        behavior,
        followBottom: false,
        minDisplacementPx: MIN_RETURN_DISPLACEMENT_PX,
        resolveTop: (tl) => resolvePromptJumpScrollTop(tl, messageId),
      });

    const returnTo = (opts: {
      anchorMessageId?: string | null;
      anchorOffset?: number | null;
      behavior?: ScrollBehavior;
      followIntent: "follow_bottom" | "manual";
      originScrollTop: number;
    }) =>
      scrollApi!.navigateProgrammatically({
        behavior: opts.behavior ?? "auto",
        followBottom: opts.followIntent === "follow_bottom",
        resolveTop: (tl) =>
          resolveReturnAnchorScrollTop(tl, {
            ...opts,
            followIntent: "manual",
          }),
      });

    const { rerender, unmount } = render(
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

    // 1. P1 #1: Pending older-page prepend MUST NOT clobber a newer programmatic jump!
    currentScrollTop = 3400;
    act(() => {
      scrollApi!.prepareForOlderMessages();
    });
    let jumpRes!: ScrollToMessageResult;
    act(() => {
      jumpRes = jumpTo("user-1", "smooth");
    });
    expect(jumpRes.jumped).toBe(true);
    expect(jumpRes.moved).toBe(true);
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);

    // Older page arrives mid-jump (firstMessageId changes & scrollHeight grows by 500px) -> MUST NOT snap to 3900!
    currentScrollTop = 3360;
    currentScrollHeight = 4500;
    rerender(
      <Harness
        firstMessageId="older-0"
        messageCount={messages.length + 2}
        progressVersion="v0"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(currentScrollTop).toBe(3360);

    // Early smooth-scroll animation frame (3360) + streaming growth under stay_at_prompt -> must NOT snap back!
    let userScrolled = true;
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);
    currentScrollHeight = 4610;
    rerender(
      <Harness
        firstMessageId="older-0"
        messageCount={messages.length + 2}
        progressVersion="v1"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(currentScrollTop).toBe(3360);

    // Final smooth-scroll frames near top: 120 -> 2 -> 1 -> 0 MUST ALL stay suppressed (no premature 2->1->0 release!)
    for (const frameTop of [120, 2, 1, 0]) {
      currentScrollTop = frameTop;
      act(() => {
        userScrolled = scrollApi!.recordTimelineScroll(viewport);
      });
      expect(userScrolled).toBe(false);
      expect(scrollApi!.isProgrammaticNavActive()).toBe(true);
    }

    // scrollend settles programmatic nav and persists room resume scrollTop = 0!
    act(() => {
      viewport.dispatchEvent(new Event("scrollend"));
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);

    // Even a trailing scroll event at 0 right after scrollend stays suppressed
    act(() => {
      userScrolled = scrollApi!.recordTimelineScroll(viewport);
    });
    expect(userScrolled).toBe(false);

    // 2. P1 #3: Stationary / tiny 44px jump returns { jumped: false, moved: false }
    currentScrollTop = 412;
    act(() => {
      jumpRes = jumpTo("user-2", "smooth");
    });
    expect(jumpRes.jumped).toBe(false);
    expect(jumpRes.moved).toBe(false);

    act(() => {
      jumpRes = jumpTo("missing-id", "smooth");
    });
    expect(jumpRes.jumped).toBe(false);
    expect(jumpRes.moved).toBe(false);

    // 3. P1 #2: Exact signed mid-row reading position return (origin 1780, anchor row at 1500 => anchorOffset = -280)
    currentScrollHeight = 4110;
    currentScrollTop = 1780;
    extraHeightAboveRow4 = 0;
    act(() => {
      jumpTo("user-1", "auto");
    });
    expect(currentScrollTop).toBe(0);

    act(() => {
      returnTo({
        anchorMessageId: "user-4",
        anchorOffset: -280,
        behavior: "auto",
        followIntent: "manual",
        originScrollTop: 1780,
      });
    });
    expect(currentScrollTop).toBe(1780);

    // Even if 120px of earlier content grew above row 4 while away -> adjusts to 1780 + 120 = 1900!
    extraHeightAboveRow4 = 120;
    currentScrollTop = 0;
    act(() => {
      returnTo({
        anchorMessageId: "user-4",
        anchorOffset: -280,
        behavior: "auto",
        followIntent: "manual",
        originScrollTop: 1780,
      });
    });
    expect(currentScrollTop).toBe(1900);

    // 4. P1 #2: stay_at_prompt origin 3350 while streaming grows bottom to 4400 -> returns to 3350, NOT 4400!
    currentScrollHeight = 5000;
    currentScrollTop = 0;
    act(() => {
      returnTo({
        anchorMessageId: null,
        anchorOffset: null,
        behavior: "auto",
        followIntent: "follow_bottom",
        originScrollTop: 3350,
      });
    });
    expect(currentScrollTop).toBe(3350);
    expect(scrollApi!.isFollowingLatest()).toBe(false);

    // 5. P1 #1: Returning to a moving bottom in follow_bottom mode chases streaming growth and re-engages follow
    rerender(
      <Harness
        firstMessageId="older-0"
        messageCount={messages.length + 2}
        progressVersion="v2"
        streamingScrollMode="follow_bottom"
      />,
    );
    currentScrollHeight = 4000;
    currentScrollTop = 100;
    smoothTargets.length = 0;
    act(() => {
      returnTo({
        anchorMessageId: null,
        anchorOffset: null,
        behavior: "smooth",
        followIntent: "follow_bottom",
        originScrollTop: 3400,
      });
    });
    expect(smoothTargets.at(-1)).toBe(3400);
    currentScrollHeight = 4600;
    rerender(
      <Harness
        firstMessageId="older-0"
        messageCount={messages.length + 2}
        progressVersion="v3"
        streamingScrollMode="follow_bottom"
      />,
    );
    expect(smoothTargets.at(-1)).toBe(4000);
    currentScrollTop = 3850;
    act(() => {
      viewport.dispatchEvent(new Event("scrollend"));
    });
    expect(currentScrollTop).toBe(4000);
    expect(scrollApi!.isFollowingLatest()).toBe(true);

    // 6. P2 #6: Programmatic jump + wheel interruption persists exact settled scrollTop across room reopen!
    currentScrollTop = 3400;
    act(() => {
      jumpTo("user-1", "smooth");
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);
    currentScrollTop = 900;
    act(() => {
      fireEvent.wheel(viewport);
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);

    // Unmount and remount same room scope -> restores exact saved 900 (not stale bottom 4000!)
    unmount();
    currentScrollTop = 0;
    render(
      <Harness
        firstMessageId="older-0"
        messageCount={messages.length + 2}
        progressVersion="v3"
        streamingScrollMode="follow_bottom"
      />,
    );
    expect(currentScrollTop).toBe(900);
    expect(scrollApi!.isFollowingLatest()).toBe(false);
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
    let humanAttachmentsReads = 0;
    let humanSegmentsReads = 0;
    const instrumentedMessages: TeamHubMessage[] = baseMessages.map((msg) => {
      if (msg.author.kind !== "human") return msg;
      const { attachments, author, created_at, raw_message, segments } = msg;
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
      Object.defineProperty(copy, "attachments", {
        configurable: true,
        enumerable: true,
        get() {
          humanAttachmentsReads += 1;
          return attachments;
        },
      });
      Object.defineProperty(copy, "segments", {
        configurable: true,
        enumerable: true,
        get() {
          humanSegmentsReads += 1;
          return segments;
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
    humanAttachmentsReads = 0;
    humanSegmentsReads = 0;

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

    // Real ChatHistoryRail bailed out on all 25 ticks: zero human author/created_at/raw_message/attachments/segments reads!
    expect(humanAuthorReads).toBe(0);
    expect(humanCreatedAtReads).toBe(0);
    expect(humanRawMessageReads).toBe(0);
    expect(humanAttachmentsReads).toBe(0);
    expect(humanSegmentsReads).toBe(0);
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

  it("collapses right-edge ticks below 768px (aligning 720px-768px band cleanly), recovers from detached header portals, and syncs active tick on new prompts without scroll", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages, { clientWidth: 740 });

    const { rerender, unmount } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-narrow-pane"
        timelineElement={timeline}
      />,
    );

    // 740px pane (< 768px) collapses into compact trigger (no ticks overlapping 640px lane)
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-rail")).toBeNull();
      expect(
        screen.getByTestId("chat-history-rail-mobile-trigger"),
      ).toBeInTheDocument();
    });

    // Widening pane to 768px mounts right-edge tick rail cleanly
    Object.defineProperty(timeline, "clientWidth", {
      configurable: true,
      get: () => 768,
    });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("chat-history-rail")).toBeInTheDocument();
    });

    // Appending a 5th prompt updates active tick cleanly without waiting for a manual scroll event
    const fiveTurns = makeConversationTurns(5);
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={fiveTurns}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-narrow-pane"
        timelineElement={timeline}
      />,
    );
    await waitFor(() => {
      expect(
        screen
          .getByTestId("chat-history-rail")
          .querySelector('[data-tick-message-id="user-5"]'),
      ).toHaveAttribute("data-active", "true");
    });
    unmount();

    // Detached/remounted mobile header portal recovery
    installViewportMatchMedia(390);
    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const oldSlot = document.createElement("span");
    oldSlot.setAttribute("data-history-rail-header-slot", "");
    surface.appendChild(oldSlot);
    const mobileTimeline = createTimelineElement(messages, {
      clientWidth: 390,
    });
    surface.appendChild(mobileTimeline);
    document.body.appendChild(surface);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-slot-recovery"
        timelineElement={mobileTimeline}
      />,
    );

    await waitFor(() => {
      expect(
        oldSlot.querySelector(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).not.toBeNull();
    });

    // Detach old slot and mount a replacement header slot -> rail recovers and portals into the new slot!
    const newSlot = document.createElement("span");
    newSlot.setAttribute("data-history-rail-header-slot", "");
    act(() => {
      oldSlot.remove();
      surface.prepend(newSlot);
    });
    await waitFor(() => {
      expect(
        newSlot.querySelector(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).not.toBeNull();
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
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const search = await screen.findByTestId("chat-history-rail-search");
    fireEvent.change(search, { target: { value: "zzzz-no-hit" } });
    expect(screen.getByTestId("chat-history-rail-empty")).toHaveTextContent(
      ZH_EMPTY_MATCHES,
    );
  });
});

describe("Round 3 regression coverage (5 P1 + 6 P2 exact scenarios)", () => {
  it("P1 #1: never releases a still-gliding jump at the 1200ms deadline and keeps trailing 2->1->0 frames from triggering pagination", () => {
    vi.useFakeTimers();
    resetRoomTimelineReadingPositionsForTest();

    const messages = makeConversationTurns(6);
    const currentScrollHeight = 4000;
    let currentScrollTop = 3400;
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | null = null;

    function Harness() {
      const timeline = useRoomTimelineScroll({
        firstMessageId: "user-1",
        linkedMessageId: null,
        messageCount: messages.length,
        pendingMessageCount: 0,
        scope: {
          accountId: "acc-r3",
          roomId: "room-r3-p1-1",
          tenantId: "tenant-1",
          threadId: "main",
        },
        streamingScrollMode: "follow_bottom",
      });
      scrollApi = timeline;
      const mountedRef = useRef(false);
      return (
        <div
          data-testid="r3-p1-1-timeline"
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
              node.scrollTo = vi.fn();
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
        />
      );
    }

    render(<Harness />);
    const viewport = screen.getByTestId("r3-p1-1-timeline");
    if (!(viewport instanceof HTMLDivElement)) {
      throw new Error("Expected HTMLDivElement");
    }

    act(() => {
      scrollApi!.navigateProgrammatically({
        behavior: "smooth",
        followBottom: false,
        resolveTop: () => 0,
      });
    });

    // Simulate active glide reaching 2px right before the 1200ms deadline
    for (const [stepMs, top] of [
      [150, 2600],
      [150, 1800],
      [150, 1100],
      [150, 600],
      [150, 220],
      [150, 80],
      [150, 16],
      [140, 2],
    ] as const) {
      act(() => {
        vi.advanceTimersByTime(stepMs);
        currentScrollTop = top;
        expect(scrollApi!.recordTimelineScroll(viewport)).toBe(false);
      });
    }

    // Cross the 1200ms deadline while still gliding at 2px -> must NOT release mid-glide
    act(() => {
      vi.advanceTimersByTime(15);
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);

    // Trailing 1px and 0px frames must NEVER return true (zero fetchNextPage trigger!)
    for (const trailing of [1, 0]) {
      currentScrollTop = trailing;
      act(() => {
        expect(scrollApi!.recordTimelineScroll(viewport)).toBe(false);
      });
    }

    // Even if silence completes after 180ms and a stale 0px scroll arrives shortly after, it stays suppressed
    act(() => {
      vi.advanceTimersByTime(185);
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);
    expect(currentScrollTop).toBe(0);
    act(() => {
      expect(scrollApi!.recordTimelineScroll(viewport)).toBe(false);
    });

    // Also verify silence-settle snapping from 2px still guards trailing 1px -> 0px frames immediately after snap
    currentScrollTop = 3400;
    act(() => {
      scrollApi!.navigateProgrammatically({
        behavior: "smooth",
        followBottom: false,
        resolveTop: () => 0,
      });
      currentScrollTop = 2;
      vi.advanceTimersByTime(185);
    });
    expect(currentScrollTop).toBe(0);
    for (const trailing of [1, 0]) {
      currentScrollTop = trailing;
      act(() => {
        expect(scrollApi!.recordTimelineScroll(viewport)).toBe(false);
      });
    }
  });

  it("P1 #2: rebases an in-flight older-page fetch that prepends +500px AFTER a rail jump settles at 1356px and preserves 1856px resume", () => {
    resetRoomTimelineReadingPositionsForTest();

    let currentScrollHeight = 4000;
    let currentScrollTop = 80;
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | null = null;
    const scope = {
      accountId: "acc-r3",
      roomId: "room-r3-p1-2",
      tenantId: "tenant-1",
      threadId: "main",
    };

    function Harness({
      firstMessageId,
      messageCount,
    }: {
      readonly firstMessageId: string;
      readonly messageCount: number;
    }) {
      const timeline = useRoomTimelineScroll({
        firstMessageId,
        linkedMessageId: null,
        messageCount,
        pendingMessageCount: 0,
        scope,
        streamingScrollMode: "follow_bottom",
      });
      scrollApi = timeline;
      const mountedRef = useRef(false);
      return (
        <div
          data-testid="r3-p1-2-timeline"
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
            }
            timeline.timelineRef(node);
          }}
        />
      );
    }

    const { rerender, unmount } = render(
      <Harness firstMessageId="m10" messageCount={20} />,
    );

    // 1. Reader at 80px triggers older-page fetch
    currentScrollTop = 80;
    act(() => {
      scrollApi!.prepareForOlderMessages();
    });

    // 2. Before fetch resolves, reader jumps via rail to 1356px and settles
    act(() => {
      const res = scrollApi!.navigateProgrammatically({
        behavior: "auto",
        followBottom: false,
        resolveTop: () => 1356,
      });
      expect(res.jumped).toBe(true);
    });
    expect(currentScrollTop).toBe(1356);

    // 3. In-flight older-page fetch now resolves, prepending +500px above m10
    currentScrollHeight = 4500;
    rerender(<Harness firstMessageId="m0" messageCount={30} />);
    expect(currentScrollTop).toBe(1856);

    // 4. Leaving and reopening the room must restore 1856px (NOT bottom 3900px)
    unmount();
    currentScrollTop = 0;
    render(<Harness firstMessageId="m0" messageCount={30} />);
    expect(currentScrollTop).toBe(1856);
  });

  it("P1 #5: cancels active rail programmatic nav when a newer linked-source jump moves viewport to 1750px so stale scrollend never snaps back to 356px", () => {
    resetRoomTimelineReadingPositionsForTest();

    let currentScrollTop = 1200;
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | null = null;

    function Harness({
      linkedJumpNonce,
      linkedMessageId,
    }: {
      readonly linkedJumpNonce: number | null;
      readonly linkedMessageId: string | null;
    }) {
      const timeline = useRoomTimelineScroll({
        firstMessageId: "user-1",
        linkedJumpNonce,
        linkedMessageId,
        messageCount: 12,
        pendingMessageCount: 0,
        streamingScrollMode: "follow_bottom",
      });
      scrollApi = timeline;
      const mountedRef = useRef(false);
      return (
        <div
          data-testid="r3-p1-5-timeline"
          ref={(node) => {
            if (node && !mountedRef.current) {
              mountedRef.current = true;
              Object.defineProperty(node, "scrollHeight", {
                configurable: true,
                get: () => 4000,
              });
              Object.defineProperty(node, "clientHeight", {
                configurable: true,
                get: () => 600,
              });
              Object.defineProperty(node, "scrollTop", {
                configurable: true,
                get: () => currentScrollTop,
                set: (value: number) => {
                  currentScrollTop = Math.max(0, Math.min(3400, value));
                },
              });
              node.scrollTo = vi.fn();
            }
            timeline.timelineRef(node);
          }}
        >
          <article
            data-message-id="linked-target"
            ref={(el) => {
              if (el) {
                el.scrollIntoView = vi.fn(() => {
                  currentScrollTop = 1750;
                });
              }
            }}
          />
        </div>
      );
    }

    const { rerender } = render(
      <Harness linkedJumpNonce={null} linkedMessageId={null} />,
    );
    const viewport = screen.getByTestId("r3-p1-5-timeline");

    // Rail starts smooth jump toward 356px
    act(() => {
      scrollApi!.navigateProgrammatically({
        behavior: "smooth",
        followBottom: false,
        resolveTop: () => 356,
      });
    });
    expect(scrollApi!.isProgrammaticNavActive()).toBe(true);

    // Newer linked-source jump moves viewport to 1750px before scrollend fires
    rerender(<Harness linkedJumpNonce={1} linkedMessageId="linked-target" />);
    expect(currentScrollTop).toBe(1750);
    expect(scrollApi!.isProgrammaticNavActive()).toBe(false);

    // Stale scrollend from the canceled rail smooth scroll must NOT revert to 356px!
    act(() => {
      viewport.dispatchEvent(new Event("scrollend"));
    });
    expect(currentScrollTop).toBe(1750);
  });

  it("P1 #3: preserves committed hop #1 capsule when hop #2 aiming at 1856 is interrupted at 500, and dismisses stale chip when reversing 30px from bottom", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(6);
    const timeline = createTimelineElement(messages, {
      clientHeight: 600,
      scrollHeight: 2600,
      scrollTop: 1200,
    });
    let navActive = false;

    const onJump = vi.fn((messageId: string) => {
      if (messageId === "user-1") {
        // Hop #1: 1200 -> 356 (settled above origin)
        timeline.scrollTop = 356;
        navActive = false;
        return makeJumpResult({ startScrollTop: 1200, targetScrollTop: 356 });
      }
      // Hop #2: starts smooth scroll aiming downward at 1856 (> origin 1200)
      navActive = true;
      return makeJumpResult({ startScrollTop: 356, targetScrollTop: 1856 });
    });

    const { unmount } = render(
      <ChatHistoryRail
        awayFromLatest
        isAutoFollowingBottom={() => false}
        isProgrammaticNavActive={() => navActive}
        messages={messages}
        onJumpToMessage={onJump}
        onReturnToPosition={() => undefined}
        roomId="room-r3-p1-3-hop2"
        timelineElement={timeline}
      />,
    );

    // Hop #1: 1200 -> 356 commits capsule
    const ticks = screen
      .getByTestId("chat-history-rail")
      .querySelectorAll<HTMLButtonElement>("[data-tick-message-id]");
    fireEvent.click(ticks[0]!);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();

    // Hop #2 aims downward at 1856, then user interrupts mid-flight at 500 -> capsule MUST survive!
    fireEvent.click(ticks[5]!);
    act(() => {
      timeline.scrollTop = 500;
      navActive = false;
      timeline.dispatchEvent(new Event("wheel"));
      timeline.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();
    unmount();

    // Scenario 2: User starts hop from bottom (2000) and reverses/cancels 30px from bottom (1970) -> dismisses immediately!
    const bottomTimeline = createTimelineElement(messages, {
      clientHeight: 600,
      scrollHeight: 2600,
      scrollTop: 2000,
    });
    let bottomNavActive = false;
    render(
      <ChatHistoryRail
        awayFromLatest={false}
        isAutoFollowingBottom={() => true}
        isProgrammaticNavActive={() => bottomNavActive}
        messages={messages}
        onJumpToMessage={() => {
          bottomNavActive = true;
          return makeJumpResult({ startScrollTop: 2000, targetScrollTop: 356 });
        }}
        onReturnToPosition={() => undefined}
        roomId="room-r3-p1-3-bottom-reverse"
        timelineElement={bottomTimeline}
      />,
    );

    const ticks2 = screen
      .getByTestId("chat-history-rail")
      .querySelectorAll<HTMLButtonElement>("[data-tick-message-id]");
    fireEvent.click(ticks2[0]!);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();

    // Interrupt and reverse at 30px from bottom (maxScrollTop 2000 - 30 = 1970)
    act(() => {
      bottomNavActive = false;
      bottomTimeline.scrollTop = 1970;
      bottomTimeline.dispatchEvent(new Event("wheel"));
      bottomTimeline.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();
    });
  });

  it("P1 #4: keeps strictly one trigger in a shared 390px header via reactive handoff and never opens two dialogs on desktop second Cmd+Alt+O toggle", async () => {
    installViewportMatchMedia(390);
    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(4);

    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    surface.appendChild(headerSlot);

    const colA = document.createElement("div");
    colA.className = "room-chat-column";
    const tlA = createTimelineElement(msgsA, { clientWidth: 390 });
    colA.appendChild(tlA);

    const colB = document.createElement("div");
    colB.className = "room-chat-column";
    const tlB = createTimelineElement(msgsB, { clientWidth: 390 });
    colB.appendChild(tlB);

    surface.appendChild(colA);
    surface.appendChild(colB);
    document.body.appendChild(surface);

    const { unmount } = render(
      <>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsA}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-shared-a"
          timelineElement={tlA}
        />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-shared-b"
          timelineElement={tlB}
        />
      </>,
    );

    // Two visible rails sharing one 390px header MUST produce strictly 1 trigger button total!
    await waitFor(() => {
      expect(
        headerSlot.querySelectorAll(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).toHaveLength(1);
      expect(
        document.querySelectorAll(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).toHaveLength(1);
    });

    // Activating colA reactively hands off ownership back to rail A (still strictly 1 trigger!)
    act(() => {
      colA.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    await waitFor(() => {
      expect(
        headerSlot.querySelectorAll(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).toHaveLength(1);
      expect(
        document.querySelectorAll(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).toHaveLength(1);
    });
    unmount();

    // Desktop two visible rails: first Cmd+Alt+O opens 1 dialog, second Cmd+Alt+O closes it cleanly (NEVER opens 2 dialogs!)
    installViewportMatchMedia(1280);
    Object.defineProperty(tlA, "clientWidth", {
      configurable: true,
      get: () => 960,
    });
    Object.defineProperty(tlB, "clientWidth", {
      configurable: true,
      get: () => 960,
    });
    render(
      <>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsA}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-desktop-a"
          timelineElement={tlA}
        />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-desktop-b"
          timelineElement={tlB}
        />
      </>,
    );

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid="chat-history-rail-popover"]'),
      ).toHaveLength(1);
    });

    // Second Cmd+Alt+O MUST close the open dialog without opening the sibling rail's dialog!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid="chat-history-rail-popover"]'),
      ).toHaveLength(0);
    });
  });

  it("P2 #1, P2 #3, P2 #6: reserves 36px gutter at 768px, portals narrow trigger to header/top chrome, syncs active tick behind linked section, and causes 0 re-renders on 25 streaming span insertions", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(4);

    // P2 #1: 768px pane reserves real 36px gutter; 600px narrow desktop pane portals into header slot (not floating over rows)
    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const header = document.createElement("header");
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    header.appendChild(headerSlot);
    surface.appendChild(header);

    const paneTimeline = createTimelineElement(messages, {
      clientHeight: 600,
      clientWidth: 768,
      scrollHeight: 2400,
      scrollTop: 1800,
    });
    surface.appendChild(paneTimeline);
    document.body.appendChild(surface);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    const { unmount } = render(
      <Profiler id="r3-p2-rail" onRender={onRender}>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={messages}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-p2-gutter"
          timelineElement={paneTimeline}
        />
      </Profiler>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-history-rail")).toBeInTheDocument();
      expect(paneTimeline.style.paddingRight).toBe("36px");
    });

    // P2 #6: 25 streaming <span> insertions inside .room-timeline MUST cause ZERO rail re-renders!
    const lane = document.createElement("div");
    lane.className = "room-readable";
    paneTimeline.appendChild(lane);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const rendersBeforeStreaming = renderCount;
    for (let i = 0; i < 25; i += 1) {
      const span = document.createElement("span");
      span.textContent = `chunk-${i}`;
      lane.appendChild(span);
    }
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(renderCount).toBe(rendersBeforeStreaming);

    // Narrow desktop pane (< 768px) releases gutter and portals compact trigger into Room header slot (not floating over rows)
    Object.defineProperty(paneTimeline, "clientWidth", {
      configurable: true,
      get: () => 600,
    });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(paneTimeline.style.paddingRight).toBe("");
      expect(
        headerSlot.querySelector(
          '[data-testid="chat-history-rail-mobile-trigger"]',
        ),
      ).not.toBeNull();
    });
    unmount();

    // P2 #3: Linked section sits as firstElementChild; +400px growth on sibling message lane still re-syncs active tick!
    const observedTargets: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class SpyResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = SpyResizeObserver;

    try {
      const linkedTimeline = document.createElement("div");
      linkedTimeline.className = "room-timeline";
      Object.defineProperty(linkedTimeline, "clientHeight", {
        configurable: true,
        get: () => 600,
      });
      Object.defineProperty(linkedTimeline, "clientWidth", {
        configurable: true,
        get: () => 960,
      });
      Object.defineProperty(linkedTimeline, "scrollHeight", {
        configurable: true,
        get: () => 2600,
      });
      linkedTimeline.scrollTop = 200;
      linkedTimeline.getBoundingClientRect = () => ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 960,
        top: 0,
        width: 960,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const linkedSection = document.createElement("section");
      linkedTimeline.appendChild(linkedSection);
      const messageLane = document.createElement("div");
      messageLane.className = "room-readable";
      let laneShiftY = 0;
      messages.forEach((msg, index) => {
        const article = document.createElement("article");
        article.dataset.messageId = msg.id;
        article.getBoundingClientRect = () => ({
          bottom: index * 120 - 150 + laneShiftY + 100,
          height: 100,
          left: 0,
          right: 768,
          top: index * 120 - 150 + laneShiftY,
          width: 768,
          x: 0,
          y: index * 120 - 150 + laneShiftY,
          toJSON: () => ({}),
        });
        messageLane.appendChild(article);
      });
      linkedTimeline.appendChild(messageLane);
      document.body.appendChild(linkedTimeline);

      render(
        <ChatHistoryRail
          awayFromLatest
          messages={messages}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r3-linked-lane"
          timelineElement={linkedTimeline}
        />,
      );

      await waitFor(() => {
        expect(observedTargets).toContain(messageLane);
        expect(
          screen
            .getByTestId("chat-history-rail")
            .querySelector('[data-tick-message-id="user-3"]'),
        ).toHaveAttribute("data-active", "true");
      });

      // Shift lane down by +400px -> ResizeObserver fires on messageLane -> active tick re-syncs to user-1!
      laneShiftY = 400;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      await waitFor(() => {
        expect(
          screen
            .getByTestId("chat-history-rail")
            .querySelector('[data-tick-message-id="user-1"]'),
        ).toHaveAttribute("data-active", "true");
      });
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("P2 #2, P2 #4, P2 #5: invalidates same-object attachment replacement docIds, exempts AltGraph Ctrl+Alt+KeyO -> o-acute, and stops hover popover from stealing ArrowDown from profile panel", async () => {
    installViewportMatchMedia(1280);
    const tEn = makeEnTranslation().t;

    // P2 #2: Same-object attachment replacement invalidates cached docIds & prompt preview
    const mutableMsg = makeMessage({
      attachments: [
        {
          available: true,
          document_id: "doc-old",
          document_version_id: "ver-old",
          filename: "",
          id: "att-1",
          media_type: "application/pdf",
          sha256: "sha-old",
          size_bytes: 100,
        },
      ],
      id: "user-mut-att",
      raw_message: "",
      segments: [],
    });
    const metaV1 = {
      "doc-old": {
        title: "old-spec.pdf",
        version: {
          filename: "old-spec.pdf",
          media_type: "application/pdf",
        },
      },
    };
    const beforeReplace = extractPromptEntries([mutableMsg], {
      documentMetadata: metaV1 as never,
      language: "en",
      t: tEn,
    });
    expect(beforeReplace[0]!.preview).toBe("old-spec.pdf");

    // Prime messageStaticDocIdsCache via arePromptInputsEquivalent
    expect(
      arePromptInputsEquivalent(
        { documentMetadata: metaV1 as never, messages: [mutableMsg] },
        {
          documentMetadata: {
            ...metaV1,
            "doc-unrelated": { title: "ignore" },
          } as never,
          messages: [mutableMsg],
        },
      ),
    ).toBe(true);

    // Replace attachment entry on the SAME message object + update metadata for the new doc ID
    (mutableMsg.attachments as unknown[])[0] = {
      available: true,
      document_id: "doc-new",
      document_version_id: "ver-new",
      filename: "",
      id: "att-2",
      media_type: "application/pdf",
      size_bytes: 200,
    };
    const metaV2 = {
      ...metaV1,
      "doc-new": {
        title: "new-spec.pdf",
        version: {
          filename: "new-spec.pdf",
          media_type: "application/pdf",
        },
      },
    };
    expect(
      arePromptInputsEquivalent(
        { documentMetadata: metaV1 as never, messages: [mutableMsg] },
        { documentMetadata: metaV2 as never, messages: [mutableMsg] },
      ),
    ).toBe(false);
    const afterReplace = extractPromptEntries([mutableMsg], {
      documentMetadata: metaV2 as never,
      language: "en",
      t: tEn,
    });
    expect(afterReplace[0]!.preview).toBe("new-spec.pdf");

    // P2 #4: Windows/Linux AltGraph Ctrl+Alt+KeyO -> "ó" is NOT swallowed
    const altGrPrintableEvent = new KeyboardEvent("keydown", {
      altKey: true,
      bubbles: true,
      cancelable: true,
      code: "KeyO",
      ctrlKey: true,
      key: "\u00f3",
    });
    expect(isHistoryRailShortcut(altGrPrintableEvent)).toBe(false);

    const altGrModifierEvent = new KeyboardEvent("keydown", {
      altKey: true,
      bubbles: true,
      cancelable: true,
      code: "KeyO",
      ctrlKey: true,
      key: "o",
    });
    vi.spyOn(altGrModifierEvent, "getModifierState").mockImplementation(
      (key) => key === "AltGraph",
    );
    expect(isHistoryRailShortcut(altGrModifierEvent)).toBe(false);

    // P2 #5: Hover-opened popover must NOT steal ArrowDown from a focused profile panel button
    const messages = makeConversationTurns(4);
    const timeline = createTimelineElement(messages);
    const profilePanel = document.createElement("aside");
    profilePanel.className = "room-profile-panel";
    const profileBtn = document.createElement("button");
    profileBtn.type = "button";
    profileBtn.textContent = "Profile action";
    profilePanel.appendChild(profileBtn);
    document.body.appendChild(profilePanel);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r3-hover-arrow"
        timelineElement={timeline}
      />,
    );

    vi.useFakeTimers();
    try {
      const rail = screen.getByTestId("chat-history-rail");
      fireEvent.mouseEnter(rail);
      act(() => {
        vi.advanceTimersByTime(160);
      });
      expect(
        screen.getByTestId("chat-history-rail-popover"),
      ).toBeInTheDocument();

      profileBtn.focus();
      const arrowDown = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "ArrowDown",
      });
      profileBtn.dispatchEvent(arrowDown);
      expect(arrowDown.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(profileBtn);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Round 4 regression coverage (3 P1 + 3 P2 exact scenarios)", () => {
  it("P1 #1: rebases post-jump scrollTop to 1856 (not 2256) when +500px older prepend and +400px tail streaming happen together, and restores 1856 on reopen", () => {
    resetRoomTimelineReadingPositionsForTest();

    let currentScrollHeight = 4000;
    let currentScrollTop = 80;
    let prependOffset = 0;
    let scrollApi: ReturnType<typeof useRoomTimelineScroll> | null = null;
    const scope = {
      accountId: "acc-r4",
      roomId: "room-r4-p1-1",
      tenantId: "tenant-1",
      threadId: "main",
    };

    const rowDocTops = [
      { id: "m10", top: 0 },
      { id: "m15", top: 700 },
      { id: "m20", top: 1500 },
      { id: "m25", top: 2200 },
    ];

    function Harness({
      firstMessageId,
      messageCount,
    }: {
      readonly firstMessageId: string;
      readonly messageCount: number;
    }) {
      const timeline = useRoomTimelineScroll({
        firstMessageId,
        linkedMessageId: null,
        messageCount,
        pendingMessageCount: 0,
        scope,
        streamingScrollMode: "follow_bottom",
      });
      scrollApi = timeline;
      const mountedRef = useRef(false);
      return (
        <div
          data-testid="r4-p1-1-timeline"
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
              Object.defineProperty(node, "clientWidth", {
                configurable: true,
                get: () => 800,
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
          {rowDocTops.map((row) => (
            <article
              data-message-id={row.id}
              key={row.id}
              ref={(el) => {
                if (el) {
                  el.getBoundingClientRect = () => {
                    const top = row.top + prependOffset - currentScrollTop;
                    return {
                      bottom: top + 120,
                      height: 120,
                      left: 0,
                      right: 760,
                      top,
                      width: 760,
                      x: 0,
                      y: top,
                      toJSON: () => ({}),
                    };
                  };
                }
              }}
            />
          ))}
        </div>
      );
    }

    const { rerender, unmount } = render(
      <Harness firstMessageId="m10" messageCount={20} />,
    );

    // 1. Reader near top starts older-page fetch
    currentScrollTop = 80;
    act(() => {
      scrollApi!.prepareForOlderMessages();
    });

    // 2. Rail jump settles at 1356px (row m20 visible at offset +144)
    act(() => {
      const res = scrollApi!.navigateProgrammatically({
        behavior: "auto",
        followBottom: false,
        resolveTop: () => 1356,
      });
      expect(res.jumped).toBe(true);
    });
    expect(currentScrollTop).toBe(1356);

    // 3. Simultaneously: +500px prepends at top AND +400px streams at tail (total scrollHeight +900px)
    prependOffset = 500;
    currentScrollHeight = 4900;
    rerender(<Harness firstMessageId="m0" messageCount={30} />);

    // Must land at 1856 (1356 + 500), NOT 2256 (1356 + 900)!
    expect(currentScrollTop).toBe(1856);

    // 4. Reopening the room must restore exact 1856px
    unmount();
    currentScrollTop = 0;
    render(<Harness firstMessageId="m0" messageCount={30} />);
    expect(currentScrollTop).toBe(1856);
  });

  it("P1 #2: finalizes pendingHopRef on 180ms silent settlement (without scrollend) so first wheel after hop #2 (1200 -> 356 -> 1856) keeps return capsule intact", () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();
    resetRoomTimelineReadingPositionsForTest();

    const messages = makeConversationTurns(6);
    const currentScrollHeight = 3200;
    let currentScrollTop = 1200;

    // Position prompt rows so user-1 targets 356 and user-6 targets 1856
    // (topLead = Math.round(600 * 0.24) = 144 => docTop = desired + 144)
    const docTopById: Record<string, number> = {
      "user-1": 500,
      "user-2": 800,
      "user-3": 1100,
      "user-4": 1344,
      "user-5": 1650,
      "user-6": 2000,
    };

    function Harness() {
      const timeline = useRoomTimelineScroll({
        firstMessageId: "user-1",
        linkedMessageId: null,
        messageCount: messages.length,
        pendingMessageCount: 0,
        streamingScrollMode: "follow_bottom",
      });
      const mountedRef = useRef(false);
      return (
        <div className="relative">
          <div
            className="room-timeline"
            data-testid="r4-p1-2-timeline"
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
                Object.defineProperty(node, "clientWidth", {
                  configurable: true,
                  get: () => 960,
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
                node.scrollTo = vi.fn();
                node.getBoundingClientRect = () => ({
                  bottom: 600,
                  height: 600,
                  left: 0,
                  right: 960,
                  top: 0,
                  width: 960,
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
                data-message-id={msg.id}
                key={msg.id}
                ref={(el) => {
                  if (el) {
                    const docTop = docTopById[msg.id] ?? idx * 200;
                    el.getBoundingClientRect = () => {
                      const top = docTop - currentScrollTop;
                      return {
                        bottom: top + 100,
                        height: 100,
                        left: 0,
                        right: 760,
                        top,
                        width: 760,
                        x: 0,
                        y: top,
                        toJSON: () => ({}),
                      };
                    };
                  }
                }}
              />
            ))}
          </div>
          <ChatHistoryRail
            awayFromLatest={timeline.awayFromLatest}
            messages={messages}
            roomId="room-r4-p1-2"
            timeline={timeline}
          />
        </div>
      );
    }

    render(<Harness />);
    const viewport = screen.getByTestId("r4-p1-2-timeline");
    const ticks = screen
      .getByTestId("chat-history-rail")
      .querySelectorAll<HTMLButtonElement>("[data-tick-message-id]");

    // Leave initial auto-bottom and position reader genuinely at 1200px
    act(() => {
      currentScrollTop = 1200;
      fireEvent.wheel(viewport);
      viewport.dispatchEvent(new Event("scroll"));
    });
    expect(currentScrollTop).toBe(1200);

    // Hop #1: 1200 -> 356, settles silently via 180ms timer (NO scrollend event!)
    act(() => {
      fireEvent.click(ticks[0]!);
      vi.advanceTimersByTime(190);
    });
    expect(currentScrollTop).toBe(356);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // Hop #2: 356 -> 1856, settles silently via 180ms timer (NO scrollend event!)
    act(() => {
      fireEvent.click(ticks[5]!);
      vi.advanceTimersByTime(190);
    });
    expect(currentScrollTop).toBe(1856);
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // First wheel at 1856 must NOT misclassify hop #2 as interrupted or drop the capsule!
    act(() => {
      fireEvent.wheel(viewport);
      viewport.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();
  });

  it("P1 #3: refuses hover-open on Rail A while Rail B has a pinned dialog open so at most one dialog exists and second Cmd+Alt+O toggles cleanly closed", () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();

    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(4);
    const colA = document.createElement("div");
    colA.className = "room-chat-column";
    const tlA = createTimelineElement(msgsA, { clientWidth: 960 });
    colA.appendChild(tlA);
    const colB = document.createElement("div");
    colB.className = "room-chat-column";
    const tlB = createTimelineElement(msgsB, { clientWidth: 960 });
    colB.appendChild(tlB);
    document.body.appendChild(colA);
    document.body.appendChild(colB);

    render(
      <>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsA}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r4-overlay-a"
          timelineElement={tlA}
        />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r4-overlay-b"
          timelineElement={tlB}
        />
      </>,
    );

    const rails = screen.getAllByTestId("chat-history-rail");
    expect(rails).toHaveLength(2);

    // Open Rail B pinned via Cmd+Alt+O
    act(() => {
      colB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyO",
        key: "o",
        metaKey: true,
      });
    });
    expect(
      document.querySelectorAll('[data-testid="chat-history-rail-popover"]'),
    ).toHaveLength(1);

    // Hover Rail A's tick strip past 140ms hover delay -> must NOT open a second dialog!
    act(() => {
      fireEvent.mouseEnter(rails[0]!);
      vi.advanceTimersByTime(200);
    });
    expect(
      document.querySelectorAll('[data-testid="chat-history-rail-popover"]'),
    ).toHaveLength(1);

    // Second Cmd+Alt+O must cleanly toggle Rail B closed (0 dialogs open)
    act(() => {
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyO",
        key: "o",
        metaKey: true,
      });
    });
    expect(
      document.querySelectorAll('[data-testid="chat-history-rail-popover"]'),
    ).toHaveLength(0);
  });

  it("P2 #1: detects same-object attachment and post-char-24 segment mutations through memoized ChatHistoryRail even when messages array reference is reused", async () => {
    installViewportMatchMedia(1280);
    const mutableAttachmentMsg = makeMessage({
      attachments: [
        {
          available: true,
          document_id: "doc-r4-a",
          document_version_id: "ver-r4-a",
          filename: "initial-brief.pdf",
          id: "att-r4-1",
          media_type: "application/pdf",
          sha256: "sha-a",
          size_bytes: 120,
        },
      ],
      id: "user-1",
      raw_message: "",
      segments: [],
    });
    const mutableSegmentMsg = makeMessage({
      id: "user-2",
      raw_message: "",
      segments: [
        {
          content:
            "Prefix longer than twenty four chars: version alpha text here",
          type: "text",
        },
      ],
    });
    const thirdMsg = makeMessage({
      id: "user-3",
      raw_message: "Third stable prompt for threshold",
    });
    const messages: TeamHubMessage[] = [
      mutableAttachmentMsg,
      mutableSegmentMsg,
      thirdMsg,
    ];
    const timeline = createTimelineElement(messages);

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r4-p2-1"
        timelineElement={timeline}
      />,
    );

    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const popover = await screen.findByTestId("chat-history-rail-popover");
    expect(popover).toHaveTextContent("initial-brief.pdf");
    expect(popover).toHaveTextContent("version alpha text here");

    // Mutate BOTH attachment and post-char-24 segment content in place on the SAME objects & SAME array ref!
    mutableAttachmentMsg.attachments[0]!.filename = "final-brief.pdf";
    (mutableSegmentMsg.segments[0] as { content: string }).content =
      "Prefix longer than twenty four chars: version omega text here";

    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r4-p2-1"
        timelineElement={timeline}
      />,
    );

    expect(screen.getByTestId("chat-history-rail-popover")).toHaveTextContent(
      "final-brief.pdf",
    );
    expect(screen.getByTestId("chat-history-rail-popover")).toHaveTextContent(
      "version omega text here",
    );
  });

  it("P2 #2: reactively transfers mobile header portal and shortcut ownership when an ancestor wrapper becomes inert (with 0 streaming span re-renders)", async () => {
    installViewportMatchMedia(390);
    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(5);

    const surface = document.createElement("div");
    surface.className = "app-room-surface";
    const header = document.createElement("header");
    const headerSlot = document.createElement("span");
    headerSlot.setAttribute("data-history-rail-header-slot", "");
    header.appendChild(headerSlot);
    surface.appendChild(header);

    const colA = document.createElement("div");
    colA.className = "room-chat-column";
    const tlA = createTimelineElement(msgsA, { clientWidth: 390 });
    colA.appendChild(tlA);

    const outerInertWrapperB = document.createElement("div");
    const colB = document.createElement("div");
    colB.className = "room-chat-column";
    const tlB = createTimelineElement(msgsB, { clientWidth: 390 });
    colB.appendChild(tlB);
    outerInertWrapperB.appendChild(colB);

    surface.appendChild(colA);
    surface.appendChild(outerInertWrapperB);
    document.body.appendChild(surface);

    let railARenders = 0;
    render(
      <>
        <Profiler
          id="r4-inert-a"
          onRender={() => {
            railARenders += 1;
          }}
        >
          <ChatHistoryRail
            awayFromLatest={false}
            messages={msgsA}
            onJumpToMessage={() => makeJumpResult()}
            onReturnToPosition={() => undefined}
            roomId="room-r4-inert-a"
            timelineElement={tlA}
          />
        </Profiler>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r4-inert-b"
          timelineElement={tlB}
        />
      </>,
    );

    // Rail B (5 prompts) mounted last -> owns shared header slot (strictly 1 trigger)
    await waitFor(() => {
      const triggers = headerSlot.querySelectorAll(
        '[data-testid="chat-history-rail-mobile-trigger"]',
      );
      expect(triggers).toHaveLength(1);
      expect(triggers[0]).toHaveAttribute(
        "aria-label",
        "Open prompt history (5)",
      );
    });

    // Toggling inert on Rail B's ancestor wrapper MUST reactively transfer header ownership to Rail A (4 prompts)
    act(() => {
      outerInertWrapperB.setAttribute("inert", "");
    });
    await waitFor(() => {
      const triggers = headerSlot.querySelectorAll(
        '[data-testid="chat-history-rail-mobile-trigger"]',
      );
      expect(triggers).toHaveLength(1);
      expect(triggers[0]).toHaveAttribute(
        "aria-label",
        "Open prompt history (4)",
      );
    });

    // Clicking the transferred header trigger opens Rail A's sheet cleanly
    fireEvent.click(
      headerSlot.querySelector(
        '[data-testid="chat-history-rail-mobile-trigger"]',
      )!,
    );
    expect(
      await screen.findByTestId("chat-history-rail-sheet"),
    ).toBeInTheDocument();

    // Streaming 25 <span> nodes inside tlA still causes 0 rail re-renders
    // (create lane & flush initial post-mount/open rAFs before snapshotting baseline).
    const lane = document.createElement("div");
    tlA.appendChild(lane);
    await act(async () => {
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => resolve()),
        ),
      );
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const rendersBefore = railARenders;
    for (let i = 0; i < 25; i += 1) {
      const span = document.createElement("span");
      span.textContent = `tok-${i}`;
      lane.appendChild(span);
    }
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(railARenders).toBe(rendersBefore);
  });

  it("P2 #3: rebases return-capsule origin threshold from live anchor row after +500px prepend (1200 -> 1006 -> prepend 1506 vs live origin 1700)", async () => {
    installViewportMatchMedia(1280);
    const messages = makeConversationTurns(6);
    let currentScrollHeight = 3000;
    let currentScrollTop = 1200;
    let prependShift = 0;

    const timeline = document.createElement("div");
    timeline.className = "room-timeline";
    Object.defineProperty(timeline, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(timeline, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(timeline, "clientWidth", {
      configurable: true,
      get: () => 960,
    });
    Object.defineProperty(timeline, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });
    timeline.getBoundingClientRect = () => ({
      bottom: 600,
      height: 600,
      left: 0,
      right: 960,
      top: 0,
      width: 960,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Place user-4 exactly at docTop 1200 (the starting origin row!)
    const rowTops: Record<string, number> = {
      "user-1": 200,
      "user-2": 600,
      "user-3": 1006,
      "user-4": 1200,
      "user-5": 1600,
      "user-6": 2100,
    };
    messages.forEach((msg, idx) => {
      const el = document.createElement("article");
      el.dataset.messageId = msg.id;
      const baseTop = rowTops[msg.id] ?? idx * 200;
      el.getBoundingClientRect = () => {
        const top = baseTop + prependShift - currentScrollTop;
        return {
          bottom: top + 120,
          height: 120,
          left: 0,
          right: 760,
          top,
          width: 760,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      };
      timeline.appendChild(el);
    });
    document.body.appendChild(timeline);

    render(
      <ChatHistoryRail
        awayFromLatest
        isAutoFollowingBottom={() => false}
        isProgrammaticNavActive={() => false}
        messages={messages}
        onJumpToMessage={() => {
          currentScrollTop = 1006;
          return makeJumpResult({
            startScrollTop: 1200,
            targetScrollTop: 1006,
          });
        }}
        onReturnToPosition={() => undefined}
        roomId="room-r4-p2-3"
        timelineElement={timeline}
      />,
    );

    // 1. Start at 1200px (anchor = user-4 at offset 0), jump to 1006px -> capsule commits
    const ticks = screen
      .getByTestId("chat-history-rail")
      .querySelectorAll<HTMLButtonElement>("[data-tick-message-id]");
    fireEvent.click(ticks[2]!);
    expect(
      await screen.findByTestId("chat-history-rail-return"),
    ).toBeInTheDocument();

    // 2. +500px older messages prepend: viewport rebases 1006 -> 1506, user-4 shifts 1200 -> 1700!
    // Even though 1506 > stale raw originScrollTop (1200), live origin is 1700 so capsule MUST stay!
    prependShift = 500;
    currentScrollHeight = 3500;
    currentScrollTop = 1506;
    act(() => {
      timeline.dispatchEvent(new Event("wheel"));
      timeline.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByTestId("chat-history-rail-return")).toBeInTheDocument();

    // 3. Reader genuinely scrolls down to live origin row (1680 >= 1700 - 40) -> capsule dismisses!
    currentScrollTop = 1680;
    act(() => {
      timeline.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();
    });
  });
});

describe("Round 5 regression coverage (2 P1 + 4 P2 exact scenarios)", () => {
  it("P1 #1: keeps return capsule intact at 1200 -> 356 -> 1856 across BOTH native scrollend AND 180ms silence settlement followed by wheel", () => {
    for (const settlementMode of ["scrollend", "silence"] as const) {
      cleanup();
      installViewportMatchMedia(1280);
      vi.useFakeTimers();
      resetRoomTimelineReadingPositionsForTest();

      const messages = makeConversationTurns(6);
      const currentScrollHeight = 3200;
      let currentScrollTop = 1200;

      // topLead = Math.round(600 * 0.24) = 144 -> user-1 lands at 356, user-6 lands at 1856
      const docTopById: Record<string, number> = {
        "user-1": 500,
        "user-2": 800,
        "user-3": 1100,
        "user-4": 1200,
        "user-5": 1650,
        "user-6": 2000,
      };

      function Harness() {
        const timeline = useRoomTimelineScroll({
          firstMessageId: "user-1",
          linkedMessageId: null,
          messageCount: messages.length,
          pendingMessageCount: 0,
          streamingScrollMode: "follow_bottom",
        });
        const mountedRef = useRef(false);
        return (
          <div className="relative">
            <div
              className="room-timeline"
              data-testid={`r5-p1-1-timeline-${settlementMode}`}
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
                  Object.defineProperty(node, "clientWidth", {
                    configurable: true,
                    get: () => 960,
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
                      typeof arg?.top === "number"
                    ) {
                      currentScrollTop = Math.max(
                        0,
                        Math.min(currentScrollHeight - 600, arg.top),
                      );
                    }
                  });
                  node.getBoundingClientRect = () => ({
                    bottom: 600,
                    height: 600,
                    left: 0,
                    right: 960,
                    top: 0,
                    width: 960,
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
                  data-message-id={msg.id}
                  key={msg.id}
                  ref={(el) => {
                    if (el) {
                      const docTop = docTopById[msg.id] ?? idx * 200;
                      el.getBoundingClientRect = () => {
                        const top = docTop - currentScrollTop;
                        return {
                          bottom: top + 100,
                          height: 100,
                          left: 0,
                          right: 760,
                          top,
                          width: 760,
                          x: 0,
                          y: top,
                          toJSON: () => ({}),
                        };
                      };
                    }
                  }}
                />
              ))}
            </div>
            <ChatHistoryRail
              awayFromLatest={timeline.awayFromLatest}
              messages={messages}
              roomId={`room-r5-p1-1-${settlementMode}`}
              timeline={timeline}
            />
          </div>
        );
      }

      render(<Harness />);
      const viewport = screen.getByTestId(`r5-p1-1-timeline-${settlementMode}`);
      const ticks = screen
        .getByTestId("chat-history-rail")
        .querySelectorAll<HTMLButtonElement>("[data-tick-message-id]");

      // Move reader cleanly off initial auto-bottom to exact reading position 1200px
      act(() => {
        currentScrollTop = 1200;
        fireEvent.wheel(viewport);
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(currentScrollTop).toBe(1200);

      // Hop #1: 1200 (wasAtBottom=false) -> 356
      act(() => {
        fireEvent.click(ticks[0]!);
        if (settlementMode === "scrollend") {
          viewport.dispatchEvent(new Event("scroll"));
          viewport.dispatchEvent(new Event("scrollend"));
        } else {
          vi.advanceTimersByTime(190);
        }
      });
      expect(currentScrollTop).toBe(356);
      expect(
        screen.getByTestId("chat-history-rail-return"),
      ).toBeInTheDocument();

      // Hop #2: 356 -> 1856 (crosses origin 1200 from "up" to "down")
      act(() => {
        fireEvent.click(ticks[5]!);
        if (settlementMode === "scrollend") {
          viewport.dispatchEvent(new Event("scroll"));
          viewport.dispatchEvent(new Event("scrollend"));
        } else {
          vi.advanceTimersByTime(190);
        }
      });
      expect(currentScrollTop).toBe(1856);
      expect(
        screen.getByTestId("chat-history-rail-return"),
      ).toBeInTheDocument();

      // First wheel at 1856 MUST keep the capsule intact!
      act(() => {
        fireEvent.wheel(viewport);
        viewport.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(32);
      });
      expect(
        screen.getByTestId("chat-history-rail-return"),
      ).toBeInTheDocument();

      // Scrolling genuinely back up to origin (1210 <= 1200 + 40) dismisses cleanly!
      currentScrollTop = 1210;
      act(() => {
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(screen.queryByTestId("chat-history-rail-return")).toBeNull();
    }
  });

  it("P1 #2: guarantees strictly <= 1 DOM overlay at every single instant and mutation record when keyboard-clicking earlier narrow Rail A while later Rail B is open", async () => {
    installViewportMatchMedia(1280);
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(5);

    const colA = document.createElement("div");
    colA.className = "room-chat-column";
    // Narrow desktop pane (< 768px) renders compact trigger for Rail A (EARLIER in tree order)
    const tlA = createTimelineElement(msgsA, { clientWidth: 600 });
    colA.appendChild(tlA);

    const colB = document.createElement("div");
    colB.className = "room-chat-column";
    // Wide desktop pane renders tick rail for Rail B (LATER in tree order)
    const tlB = createTimelineElement(msgsB, { clientWidth: 960 });
    colB.appendChild(tlB);

    document.body.appendChild(colA);
    document.body.appendChild(colB);

    let maxOverlaysObservedDuringDomAppend = 0;
    let runningMutationCount = 0;
    let maxOverlaysAcrossMutationRecords = 0;

    const origAppendChild = document.body.appendChild.bind(document.body);
    const appendSpy = vi
      .spyOn(document.body, "appendChild")
      .mockImplementation((node) => {
        const result = origAppendChild(node);
        const currentCount = document.querySelectorAll(
          '[data-history-rail-overlay="true"]',
        ).length;
        if (currentCount > maxOverlaysObservedDuringDomAppend) {
          maxOverlaysObservedDuringDomAppend = currentCount;
        }
        return result;
      });

    const mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof HTMLElement &&
            node.getAttribute("data-history-rail-overlay") === "true"
          ) {
            runningMutationCount += 1;
            if (runningMutationCount > maxOverlaysAcrossMutationRecords) {
              maxOverlaysAcrossMutationRecords = runningMutationCount;
            }
          }
        }
        for (const node of record.removedNodes) {
          if (
            node instanceof HTMLElement &&
            node.getAttribute("data-history-rail-overlay") === "true"
          ) {
            runningMutationCount -= 1;
          }
        }
      }
    });
    mutationObserver.observe(document.body, { childList: true });

    try {
      render(
        <>
          <ChatHistoryRail
            awayFromLatest={false}
            messages={msgsA}
            onJumpToMessage={() => makeJumpResult()}
            onReturnToPosition={() => undefined}
            roomId="room-r5-narrow-a"
            timelineElement={tlA}
          />
          <ChatHistoryRail
            awayFromLatest={false}
            messages={msgsB}
            onJumpToMessage={() => makeJumpResult()}
            onReturnToPosition={() => undefined}
            roomId="room-r5-wide-b"
            timelineElement={tlB}
          />
        </>,
      );

      // Open later Rail B pinned via Cmd+Alt+O
      act(() => {
        colB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        fireEvent.keyDown(window, {
          altKey: true,
          code: "KeyO",
          key: "o",
          metaKey: true,
        });
      });
      const overlaysAfterB = document.querySelectorAll(
        '[data-history-rail-overlay="true"]',
      );
      expect(overlaysAfterB).toHaveLength(1);
      const ownerB = overlaysAfterB[0]!.getAttribute("data-history-rail-owner");

      // Keyboard-click earlier narrow Rail A's trigger (click WITHOUT pointerdown!)
      const triggerA = screen.getByTestId("chat-history-rail-mobile-trigger");
      act(() => {
        triggerA.focus();
        fireEvent.click(triggerA);
      });

      // Flush MutationObserver microtasks
      await act(async () => {
        await Promise.resolve();
      });

      const overlaysAfterA = document.querySelectorAll(
        '[data-history-rail-overlay="true"]',
      );
      expect(overlaysAfterA).toHaveLength(1);
      expect(
        overlaysAfterA[0]!.getAttribute("data-history-rail-owner"),
      ).not.toBe(ownerB);
      expect(maxOverlaysObservedDuringDomAppend).toBe(1);
      expect(maxOverlaysAcrossMutationRecords).toBe(1);

      // Second Cmd+Alt+O toggles Rail A's overlay cleanly closed to 0
      act(() => {
        fireEvent.keyDown(window, {
          altKey: true,
          code: "KeyO",
          key: "o",
          metaKey: true,
        });
      });
      expect(
        document.querySelectorAll('[data-history-rail-overlay="true"]'),
      ).toHaveLength(0);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    } finally {
      mutationObserver.disconnect();
      appendSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      consoleWarnSpy.mockRestore();
    }
  });

  it("P2 #1: preserves fresh previews across popover close/reopen AND refreshes mutations made while popover was closed", async () => {
    installViewportMatchMedia(1280);
    const mutableAttachmentMsg = makeMessage({
      attachments: [
        {
          available: true,
          document_id: "doc-r5-a",
          document_version_id: "ver-r5-a",
          filename: "initial-brief.pdf",
          id: "att-r5-1",
          media_type: "application/pdf",
          sha256: "sha-a",
          size_bytes: 120,
        },
      ],
      id: "user-1",
      raw_message: "",
      segments: [],
    });
    const mutableSegmentMsg = makeMessage({
      id: "user-2",
      raw_message: "",
      segments: [
        {
          content: "Prefix longer than twenty four chars: alpha edition",
          type: "text",
        },
      ],
    });
    const thirdMsg = makeMessage({
      id: "user-3",
      raw_message: "Third stable prompt for reopen test",
    });
    const messages: TeamHubMessage[] = [
      mutableAttachmentMsg,
      mutableSegmentMsg,
      thirdMsg,
    ];
    const timeline = createTimelineElement(messages);

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r5-p2-1"
        timelineElement={timeline}
      />,
    );

    // 1. Open popover -> initial preview
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(
      await screen.findByTestId("chat-history-rail-popover"),
    ).toHaveTextContent("initial-brief.pdf");

    // 2. Mutate in place & rerender with same messages array ref -> fresh preview
    mutableAttachmentMsg.attachments[0]!.filename = "final-brief.pdf";
    (mutableSegmentMsg.segments[0] as { content: string }).content =
      "Prefix longer than twenty four chars: omega edition";
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r5-p2-1"
        timelineElement={timeline}
      />,
    );
    expect(screen.getByTestId("chat-history-rail-popover")).toHaveTextContent(
      "final-brief.pdf",
    );

    // 3. Close popover and REOPEN -> MUST NOT revert to stale "initial-brief.pdf"!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const reopened = await screen.findByTestId("chat-history-rail-popover");
    expect(reopened).toHaveTextContent("final-brief.pdf");
    expect(reopened).toHaveTextContent("omega edition");

    // 4. Close again, mutate in place WHILE closed (NO parent rerender!), then reopen -> MUST show newest!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();
    mutableAttachmentMsg.attachments[0]!.filename = "reopened-brief.pdf";
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(
      await screen.findByTestId("chat-history-rail-popover"),
    ).toHaveTextContent("reopened-brief.pdf");
  });

  it("P2 #3: cancels pending hover-open timer when ancestor becomes inert so inert Rail A never steals overlay or blocks visible Rail B shortcut", async () => {
    installViewportMatchMedia(1280);
    vi.useFakeTimers();

    const msgsA = makeConversationTurns(4);
    const msgsB = makeConversationTurns(5);

    const inertWrapperA = document.createElement("div");
    const colA = document.createElement("div");
    colA.className = "room-chat-column";
    const tlA = createTimelineElement(msgsA, { clientWidth: 960 });
    colA.appendChild(tlA);
    inertWrapperA.appendChild(colA);

    const colB = document.createElement("div");
    colB.className = "room-chat-column";
    const tlB = createTimelineElement(msgsB, { clientWidth: 960 });
    colB.appendChild(tlB);

    document.body.appendChild(inertWrapperA);
    document.body.appendChild(colB);

    render(
      <>
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsA}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r5-inert-hover-a"
          timelineElement={tlA}
        />
        <ChatHistoryRail
          awayFromLatest={false}
          messages={msgsB}
          onJumpToMessage={() => makeJumpResult()}
          onReturnToPosition={() => undefined}
          roomId="room-r5-inert-hover-b"
          timelineElement={tlB}
        />
      </>,
    );

    const rails = screen.getAllByTestId("chat-history-rail");
    expect(rails).toHaveLength(2);

    // Start hovering Rail A (schedules 140ms hover timer while openMode is still closed)
    act(() => {
      fireEvent.mouseEnter(rails[0]!);
      vi.advanceTimersByTime(70);
    });

    // Ancestor becomes inert MID-TIMER before 140ms elapses!
    await act(async () => {
      inertWrapperA.setAttribute("inert", "");
      await Promise.resolve();
    });

    // Advance well past 140ms hover delay -> inert Rail A must NOT open or claim overlay!
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(
      document.querySelectorAll('[data-history-rail-overlay="true"]'),
    ).toHaveLength(0);

    // Pressing Cmd+Alt+O MUST open visible Rail B cleanly (never blocked by inert Rail A)!
    act(() => {
      fireEvent.keyDown(window, {
        altKey: true,
        code: "KeyO",
        key: "o",
        metaKey: true,
      });
    });
    const overlays = document.querySelectorAll(
      '[data-history-rail-overlay="true"]',
    );
    expect(overlays).toHaveLength(1);
    expect(screen.getByTestId("chat-history-rail-count")).toHaveTextContent(
      "5",
    );
  });
});

describe("Round 6 regression coverage (3 final P2 prompt-projection scenarios)", () => {
  it("P2 #1: invalidates closed document content changes and inline -> card transitions (draft.pdf -> final.pdf) on popover reopen", async () => {
    installViewportMatchMedia(1280);
    const docContentMsg = makeMessage({
      id: "user-doc-content",
      raw_message: "",
      segments: [
        {
          content: "draft.pdf",
          document_id: "doc-r6-content",
          presentation: "card",
          type: "document",
        },
      ],
    });
    const inlineToCardMsg = makeMessage({
      id: "user-doc-mode",
      raw_message: "",
      segments: [
        {
          content: "draft.pdf",
          document_id: "doc-r6-mode",
          presentation: "inline",
          type: "document",
        },
      ],
    });
    const thirdMsg = makeMessage({
      id: "user-doc-3",
      raw_message: "Third prompt for rail threshold",
    });
    const messages: TeamHubMessage[] = [
      docContentMsg,
      inlineToCardMsg,
      thirdMsg,
    ];
    const documentMetadata = {
      "doc-r6-mode": {
        title: "final.pdf",
        version: {
          filename: "final.pdf",
          media_type: "application/pdf",
        },
      },
    };
    const timeline = createTimelineElement(messages);

    render(
      <ChatHistoryRail
        awayFromLatest={false}
        documentMetadata={documentMetadata as never}
        messages={messages}
        onJumpToMessage={() => makeJumpResult()}
        onReturnToPosition={() => undefined}
        roomId="room-r6-p2-1"
        timelineElement={timeline}
      />,
    );

    // Open -> verify both entries initially show draft.pdf
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const initialPopover = await screen.findByTestId(
      "chat-history-rail-popover",
    );
    expect(
      initialPopover.querySelector('[data-prompt-id="user-doc-content"]'),
    ).toHaveTextContent("draft.pdf");
    expect(
      initialPopover.querySelector('[data-prompt-id="user-doc-mode"]'),
    ).toHaveTextContent("draft.pdf");

    // Close popover
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    expect(screen.queryByTestId("chat-history-rail-popover")).toBeNull();

    // Mutate BOTH while closed (no parent rerender):
    // 1) document segment content draft.pdf -> final.pdf
    // 2) document segment presentation inline -> card (resolving metadata final.pdf)
    (docContentMsg.segments[0] as { content: string }).content = "final.pdf";
    (inlineToCardMsg.segments[0] as { presentation: string }).presentation =
      "card";

    // Reopen -> both rows MUST immediately show final.pdf!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const reopenedPopover = await screen.findByTestId(
      "chat-history-rail-popover",
    );
    expect(
      reopenedPopover.querySelector('[data-prompt-id="user-doc-content"]'),
    ).toHaveTextContent("final.pdf");
    expect(
      reopenedPopover.querySelector('[data-prompt-id="user-doc-mode"]'),
    ).toHaveTextContent("final.pdf");
  });

  it("P2 #2: caches combined (message, presentation) docIds so 220 rows with a presented human attachment incur 0 human reads across 25 assistant streaming + unrelated documentMetadata updates", () => {
    installViewportMatchMedia(1280);
    const baseMessages = makeConversationTurns(110); // 220 rows
    const firstHumanId = baseMessages[0]!.id;

    let humanAuthorReads = 0;
    let humanCreatedAtReads = 0;
    let humanRawMessageReads = 0;
    let humanAttachmentsReads = 0;
    let humanSegmentsReads = 0;

    const instrumentedMessages: TeamHubMessage[] = baseMessages.map((msg) => {
      if (msg.author.kind !== "human") return msg;
      const { attachments, author, created_at, raw_message, segments } = msg;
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
      Object.defineProperty(copy, "attachments", {
        configurable: true,
        enumerable: true,
        get() {
          humanAttachmentsReads += 1;
          return attachments;
        },
      });
      Object.defineProperty(copy, "segments", {
        configurable: true,
        enumerable: true,
        get() {
          humanSegmentsReads += 1;
          return segments;
        },
      });
      return copy;
    });

    const presentedHumanAttachment = {
      attachments: [
        {
          document: { id: "doc-human-presented" },
          filename: "roadmap.pdf",
          id: "pres-att-1",
          mediaType: "application/pdf",
        },
      ],
      body: "",
      messageId: firstHumanId,
    } as unknown as TeamHubMessagePresentation;

    const timeline = createTimelineElement(instrumentedMessages);
    const onJump = vi.fn(() => makeJumpResult());
    const onReturn = vi.fn();

    let presentations: Record<string, TeamHubMessagePresentation> = {
      [firstHumanId]: presentedHumanAttachment,
    };

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        documentMetadata={{}}
        messages={instrumentedMessages}
        onJumpToMessage={onJump}
        onReturnToPosition={onReturn}
        presentations={presentations}
        roomId="room-r6-p2-2"
        timelineElement={timeline}
      />,
    );

    expect(
      screen.getByTestId("chat-history-rail").querySelectorAll("button"),
    ).toHaveLength(MAX_VISIBLE_RAIL_TICKS);

    // Reset all human property counters after initial mount
    humanAuthorReads = 0;
    humanCreatedAtReads = 0;
    humanRawMessageReads = 0;
    humanAttachmentsReads = 0;
    humanSegmentsReads = 0;

    let current = instrumentedMessages;
    for (let chunk = 1; chunk <= 25; chunk += 1) {
      const last = current.at(-1)!;
      current = [
        ...current.slice(0, -1),
        {
          ...last,
          raw_message: `${last.raw_message} stream-${chunk}`,
          segments: [
            { content: `${last.raw_message} stream-${chunk}`, type: "text" },
          ],
        },
      ];
      presentations = {
        ...presentations,
        [last.id]: {
          attachments: [],
          body: `${last.raw_message} stream-${chunk}`,
          messageId: last.id,
        } as unknown as TeamHubMessagePresentation,
      };
      rerender(
        <ChatHistoryRail
          awayFromLatest={false}
          documentMetadata={{
            [`unrelated-stream-doc-${chunk}`]: {
              title: `Stream Doc ${chunk}`,
            } as never,
          }}
          messages={current}
          onJumpToMessage={onJump}
          onReturnToPosition={onReturn}
          presentations={presentations}
          roomId="room-r6-p2-2"
          timelineElement={timeline}
        />,
      );
    }

    expect(humanAuthorReads).toBe(0);
    expect(humanCreatedAtReads).toBe(0);
    expect(humanRawMessageReads).toBe(0);
    expect(humanAttachmentsReads).toBe(0);
    expect(humanSegmentsReads).toBe(0);
  });

  it("P2 #3: refreshes open preview on same-array human filename/text edit with stable callbacks AFTER skipped assistant-tail AND skipped presentation updates", async () => {
    installViewportMatchMedia(1280);
    const humanAttachmentMsg = makeMessage({
      attachments: [
        {
          available: true,
          document_id: "doc-r6-edit",
          document_version_id: "ver-r6-edit",
          filename: "draft-v1.pdf",
          id: "att-r6-1",
          media_type: "application/pdf",
          sha256: "sha-v1",
          size_bytes: 120,
        },
      ],
      id: "user-1",
      raw_message: "",
      segments: [],
    });
    const humanTextMsg = makeMessage({
      id: "user-2",
      raw_message: "Original prompt text v1",
      segments: [{ content: "Original prompt text v1", type: "text" }],
    });
    const thirdHumanMsg = makeMessage({
      id: "user-3",
      raw_message: "Third prompt for rail threshold",
    });
    const assistantTailMsg = makeMessage({
      authorKind: "agent",
      id: "agent-tail",
      raw_message: "Initial assistant reply",
    });

    const initialMessages: TeamHubMessage[] = [
      humanAttachmentMsg,
      humanTextMsg,
      thirdHumanMsg,
      assistantTailMsg,
    ];
    const timeline = createTimelineElement(initialMessages);
    // Stable callbacks across ALL rerenders
    const stableJump = () => makeJumpResult();
    const stableReturn = () => undefined;
    const initialPresentations: Record<string, TeamHubMessagePresentation> = {};

    const { rerender } = render(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={initialMessages}
        onJumpToMessage={stableJump}
        onReturnToPosition={stableReturn}
        presentations={initialPresentations}
        roomId="room-r6-p2-3"
        timelineElement={timeline}
      />,
    );

    // Open popover
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyO",
      key: "o",
      metaKey: true,
    });
    const popover = await screen.findByTestId("chat-history-rail-popover");
    expect(popover).toHaveTextContent("draft-v1.pdf");
    expect(popover).toHaveTextContent("Original prompt text v1");

    // 1. Skipped assistant-tail update (triggers React.memo bailout!)
    const afterAssistantMessages: TeamHubMessage[] = [
      humanAttachmentMsg,
      humanTextMsg,
      thirdHumanMsg,
      {
        ...assistantTailMsg,
        raw_message: "Streamed assistant reply chunk 1",
      },
    ];
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={afterAssistantMessages}
        onJumpToMessage={stableJump}
        onReturnToPosition={stableReturn}
        presentations={initialPresentations}
        roomId="room-r6-p2-3"
        timelineElement={timeline}
      />,
    );

    // Separate same-array human filename edit with STABLE callbacks -> MUST update immediately!
    humanAttachmentMsg.attachments[0]!.filename = "edited-after-tail.pdf";
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={afterAssistantMessages}
        onJumpToMessage={stableJump}
        onReturnToPosition={stableReturn}
        presentations={initialPresentations}
        roomId="room-r6-p2-3"
        timelineElement={timeline}
      />,
    );
    expect(screen.getByTestId("chat-history-rail-popover")).toHaveTextContent(
      "edited-after-tail.pdf",
    );

    // 2. Skipped assistant-only presentation update (triggers React.memo bailout!)
    const afterAssistantPres: Record<string, TeamHubMessagePresentation> = {
      "agent-tail": {
        attachments: [],
        body: "Streamed assistant presentation v2",
        messageId: "agent-tail",
      } as unknown as TeamHubMessagePresentation,
    };
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={afterAssistantMessages}
        onJumpToMessage={stableJump}
        onReturnToPosition={stableReturn}
        presentations={afterAssistantPres}
        roomId="room-r6-p2-3"
        timelineElement={timeline}
      />,
    );

    // Separate same-array human text + filename edit with STABLE callbacks -> MUST update immediately!
    humanAttachmentMsg.attachments[0]!.filename = "edited-after-pres.pdf";
    (humanTextMsg as { raw_message: string }).raw_message =
      "Edited prompt text v2";
    (humanTextMsg.segments[0] as { content: string }).content =
      "Edited prompt text v2";
    rerender(
      <ChatHistoryRail
        awayFromLatest={false}
        messages={afterAssistantMessages}
        onJumpToMessage={stableJump}
        onReturnToPosition={stableReturn}
        presentations={afterAssistantPres}
        roomId="room-r6-p2-3"
        timelineElement={timeline}
      />,
    );
    const updatedPopover = screen.getByTestId("chat-history-rail-popover");
    expect(updatedPopover).toHaveTextContent("edited-after-pres.pdf");
    expect(updatedPopover).toHaveTextContent("Edited prompt text v2");
  });
});
