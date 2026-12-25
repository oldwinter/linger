import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ContextType, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import zhCatalog from "@/i18n/locales/lingerx/herdr-core-ux.zh-CN.json";

import {
  createHerdrCoreClient,
  parseHerdrCoreConversationSseEvent,
  VALID_HERDR_IMAGE_NAME_RE,
} from "../api";
import { TerminalLightView } from "../terminal-light-view";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "../terminal-test-fixtures";
import type {
  HerdrCoreConversationItem,
  HerdrCoreConversationPageResponse,
  HerdrCoreConversationStreamHandlers,
  HerdrCoreStatusResponse,
} from "../types";
import { EMPTY_PAGE_GRACE_MS } from "./conversation-stability";
import {
  formatContextTokensCompact,
  hasConversationV2Feature,
  isValidHerdrImageName,
  mergeConversationItemsAppend,
  mergeConversationItemsPrepend,
  splitSettledAndLiveItems,
} from "./conversation-v2-state";
import { herdrCoreUxMessages } from "./herdr-core-ux.messages";
import { computeTurnSummaries } from "./turn-changes-summary";

const VALID_IMG_NAME = "0123456789abcdef0123456789abcdef.png";
const VALID_IMG_NAME_2 = "fedcba9876543210fedcba9876543210.webp";

function v2Status(
  features: readonly string[] = ["herdr_core_v1", "herdr_core_conversation_v2"],
): HerdrCoreStatusResponse {
  return {
    available: true,
    version: "0.1.22",
    core_id: "core-v2",
    core_name: "mac-studio",
    pid: 4321,
    uptime_ms: 99_000,
    live_count: 1,
    finished_count: 0,
    blocked_count: 0,
    working_count: 1,
    machines: [],
    features,
  };
}

function sampleV2Page(
  overrides: Partial<HerdrCoreConversationPageResponse> = {},
): HerdrCoreConversationPageResponse {
  return {
    supported: true,
    agent: "claude",
    session_id: "sess-1",
    start: 100,
    end: 500,
    has_more: false,
    items: [
      {
        id: "u1",
        kind: "user",
        time: "2026-12-26T00:10:00Z",
        text: "Refactor the cache layer",
      },
      {
        id: "a1",
        kind: "assistant",
        time: "2026-12-26T00:10:05Z",
        text: "I will inspect the current cache implementation.",
      },
    ],
    ...overrides,
  };
}

function renderWithProviders(
  ui: ReactNode,
  options?: { readonly simple?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const content =
    options?.simple !== undefined ? (
      <InterfaceContext.Provider
        value={
          {
            simple: options.simple,
            completed: vi.fn(),
          } as unknown as ContextType<typeof InterfaceContext>
        }
      >
        {ui}
      </InterfaceContext.Provider>
    ) : (
      ui
    );
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>,
    ),
  };
}

function createSseStreamResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function createDirectBridgeInfo() {
  return {
    running: true,
    baseUrl: "http://127.0.0.1:49999/herdr-core",
    wsBaseUrl: "ws://127.0.0.1:49999/herdr-core",
    token: "local-bridge-secret",
    detection: {
      installed: true,
      running: true,
      binaryPath: "/usr/local/bin/hc",
      socketPath: "/tmp/hc.sock",
      session: "default",
      platform: "darwin",
      sharedCore: false,
      version: "0.1.22",
      installHint: "",
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Wave 2B: Transport Client & Pure Helpers", () => {
  it("routes all 4 B2 endpoints over both TeamHub relay and Desktop direct bridge with auth & strict filename validation", async () => {
    const sseResp = createSseStreamResponse([
      `event: items\ndata: ${JSON.stringify({ agent: "claude", session_id: "s1", start: 0, end: 120, has_more: false, items: [{ id: "m1", kind: "assistant", text: "Hi" }] })}\n\n`,
      `event: tick\ndata: ${JSON.stringify({ supported: true, offset: 120 })}\n\n`,
    ]);
    const fakeBlob = new Blob([new Uint8Array([137, 80, 78, 71])], {
      type: "image/png",
    });

    const teamHubGet = vi.fn(async (path: string) => {
      if (path.endsWith("/terminal/conversation")) {
        return { data: sampleV2Page() };
      }
      if (path.endsWith("/terminal/conversation/subagent")) {
        return { data: sampleV2Page({ session_id: "sub-1" }) };
      }
      if (path.endsWith("/terminal/conversation/stream")) {
        return { response: sseResp };
      }
      if (path.endsWith("/image/{name}")) {
        return { data: fakeBlob };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const relayClient = createHerdrCoreClient({
      computerId: "comp-1",
      teamHubApi: { GET: teamHubGet } as unknown as TeamHubApi,
    });

    const page = await relayClient.getConversation!({
      address: "t1",
      before: 200,
      limit: 60,
    });
    expect(page.supported).toBe(true);
    expect(teamHubGet).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/terminal/conversation",
      expect.objectContaining({
        params: {
          path: { computerId: "comp-1" },
          query: { address: "t1", before: 200, since: undefined, limit: 60 },
        },
      }),
    );

    const subPage = await relayClient.getSubagentConversation!({
      address: "t1",
      tool_id: "tool_123",
      before: 50,
      limit: 60,
    });
    expect(subPage.session_id).toBe("sub-1");

    const received: string[] = [];
    let opened = false;
    await relayClient.subscribeConversationStream!(
      { address: "t1", from: 0 },
      {
        onOpen: () => {
          opened = true;
        },
        onMessage: (msg) => {
          received.push(msg.kind);
        },
      },
    );
    expect(opened).toBe(true);
    expect(received).toEqual(["items", "tick"]);

    const imgBlob = await relayClient.fetchConversationImage!(VALID_IMG_NAME);
    expect(imgBlob).toBe(fakeBlob);

    await expect(
      relayClient.fetchConversationImage!("../etc/passwd"),
    ).rejects.toThrow(/Invalid image name/i);
    await expect(
      relayClient.getSubagentConversation!({
        address: "t1",
        tool_id: "../bad",
      }),
    ).rejects.toThrow(/Invalid subagent identifier/i);

    // Desktop direct bridge transport
    const directFetch = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/terminal/conversation/stream")) {
          return createSseStreamResponse([
            `event: todos\ndata: ${JSON.stringify({ todos: [{ content: "Test", status: "completed" }] })}\n\n`,
          ]);
        }
        if (url.includes("/image/")) {
          return new Response(fakeBlob, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response(JSON.stringify(sampleV2Page()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const directClient = createHerdrCoreClient({
      computerId: "comp-local",
      directBridge: createDirectBridgeInfo(),
      fetchImpl: directFetch,
    });

    await directClient.getConversation!({ address: "t1", limit: 60 });
    await directClient.getSubagentConversation!({
      address: "t1",
      tool_id: "call_1",
      limit: 60,
    });
    const directEvents: string[] = [];
    await directClient.subscribeConversationStream!(
      { address: "t1", from: 42 },
      {
        onMessage: (m) => directEvents.push(m.kind),
      },
    );
    expect(directEvents).toEqual(["todos"]);
    const directBlob =
      await directClient.fetchConversationImage!(VALID_IMG_NAME);
    expect(directBlob.size).toBeGreaterThan(0);

    for (const call of directFetch.mock.calls) {
      const init = call[1];
      expect(
        (init?.headers as Record<string, string> | undefined)?.authorization,
      ).toBe("Bearer local-bridge-secret");
    }
  });

  it("validates pure helpers: feature flag, image regex, compact token formatting, item merge/dedupe, and settled/live split", () => {
    expect(hasConversationV2Feature(undefined)).toBe(false);
    expect(hasConversationV2Feature(v2Status(["herdr_core_v1"]))).toBe(false);
    expect(hasConversationV2Feature(v2Status())).toBe(true);

    expect(isValidHerdrImageName(VALID_IMG_NAME)).toBe(true);
    expect(VALID_HERDR_IMAGE_NAME_RE.test(VALID_IMG_NAME_2)).toBe(true);
    expect(isValidHerdrImageName("not-hex.png")).toBe(false);
    expect(isValidHerdrImageName("../" + VALID_IMG_NAME)).toBe(false);
    expect(isValidHerdrImageName("0123456789abcdef0123456789abcdef.svg")).toBe(
      false,
    );

    expect(formatContextTokensCompact(48_200)).toBe("48.2k");
    expect(formatContextTokensCompact(1_000)).toBe("1k");
    expect(formatContextTokensCompact(1_250_000)).toBe("1.25M");
    expect(formatContextTokensCompact(850)).toBe("850");

    const base: HerdrCoreConversationItem[] = [
      { id: "u1", kind: "user", text: "First" },
      { id: "a1", kind: "assistant", text: "Hello" },
    ];
    const appended = mergeConversationItemsAppend(base, [
      { id: "a1", kind: "assistant", text: "Hello world" },
      { id: "u2", kind: "user", text: "Second" },
    ]);
    expect(appended.map((i) => `${i.id}:${i.text}`)).toEqual([
      "u1:First",
      "a1:Hello world",
      "u2:Second",
    ]);

    const prepended = mergeConversationItemsPrepend(
      [
        { id: "u0", kind: "user", text: "Zero" },
        { id: "u1", kind: "user", text: "Duplicate" },
      ],
      appended,
    );
    expect(prepended.addedCount).toBe(1);
    expect(prepended.items.map((i) => i.id)).toEqual(["u0", "u1", "a1", "u2"]);

    const split = splitSettledAndLiveItems(prepended.items);
    expect(split.settled.map((i) => i.id)).toEqual(["u0", "u1", "a1"]);
    expect(split.live.map((i) => i.id)).toEqual(["u2"]);
    expect(split.liveStartIndex).toBe(3);

    expect(
      parseHerdrCoreConversationSseEvent(
        "session_changed",
        JSON.stringify({ agent: "codex", session_id: "s2", start: 0, end: 10 }),
      ),
    ).toEqual({
      kind: "session_changed",
      data: { agent: "codex", session_id: "s2", start: 0, end: 10 },
    });
  });
});

describe("Wave 2B: Capability Negotiation, Graceful Fallback & Polling Suppression", () => {
  it("falls back to legacy polling when daemon lacks herdr_core_conversation_v2 or returns supported:false, and stops legacy 2.5s/5s polling once v2 is active", async () => {
    const readTerminal = vi.fn(async () => ({
      text: "shell$ ls",
      complete: true,
      how: "screen",
      why: "",
    }));
    const getConversation = vi.fn(async () => sampleV2Page());
    const subscribeConversationStream = vi.fn(
      async (
        _params: { readonly address: string; readonly from?: number },
        handlers: HerdrCoreConversationStreamHandlers,
        signal?: AbortSignal,
      ) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    const client = createMockClient({
      readTerminal,
      getConversation,
      subscribeConversationStream,
    });
    const terminal = sampleTerminal({ address: "t-cap" });

    // 1. Legacy daemon without feature flag uses readTerminal and never calls v2
    const { unmount: unmountLegacy } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status(["herdr_core_v1"])}
        terminal={terminal}
      />,
    );
    await waitFor(() => {
      expect(readTerminal).toHaveBeenCalledTimes(1);
    });
    expect(getConversation).not.toHaveBeenCalled();
    unmountLegacy();

    // 2. V2 daemon returning supported: false falls back cleanly to legacy readTerminal
    readTerminal.mockClear();
    getConversation.mockResolvedValueOnce({
      supported: false,
      start: 0,
      end: 0,
      has_more: false,
      items: [],
    });
    const { unmount: unmountUnsupported } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={terminal}
      />,
    );
    await waitFor(() => {
      expect(getConversation).toHaveBeenCalledTimes(1);
      expect(readTerminal).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("shell$ ls")).toBeInTheDocument();
    unmountUnsupported();

    // 3. V2 active completely suppresses legacy 2.5s / 5s HTTP polling!
    readTerminal.mockClear();
    getConversation.mockClear();
    getConversation.mockResolvedValue(sampleV2Page());

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { unmount: unmountV2 } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={terminal}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Refactor the cache layer")).toBeInTheDocument();
    });
    expect(subscribeConversationStream).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(12_000);
    });
    expect(readTerminal).not.toHaveBeenCalled();
    unmountV2();
    vi.useRealTimers();
  });
});

describe("Wave 2B: Upward Pagination, 7 SSE Events, Disconnect Recovery & Lifecycle Cleanup", () => {
  it("dedupes upward before= pages, preserves scroll position, and locks concurrent pagination requests", async () => {
    const earlierDeferred = deferred<HerdrCoreConversationPageResponse>();
    const getConversation = vi.fn(async (query: { before?: number }) => {
      if (query.before === 100) {
        return earlierDeferred.promise;
      }
      return sampleV2Page({ start: 100, end: 500, has_more: true });
    });
    const subscribeConversationStream = vi.fn(
      async (
        _p: { readonly address: string; readonly from?: number },
        handlers: HerdrCoreConversationStreamHandlers,
        signal?: AbortSignal,
      ) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    const client = createMockClient({
      getConversation,
      subscribeConversationStream,
    });

    renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-page" })}
      />,
    );

    const loadEarlierBtn = await screen.findByTestId("herdr-v2-load-earlier");
    const transcriptEl = screen.getByTestId("herdr-transcript");

    let mockScrollHeight = 400;
    Object.defineProperty(transcriptEl, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight,
    });
    transcriptEl.scrollTop = 20;

    // Rapid double-click MUST trigger only one before=100 request
    fireEvent.click(loadEarlierBtn);
    fireEvent.click(loadEarlierBtn);
    expect(
      getConversation.mock.calls.filter((c) => c[0]?.before === 100),
    ).toHaveLength(1);

    mockScrollHeight = 760;
    await act(async () => {
      earlierDeferred.resolve(
        sampleV2Page({
          start: 0,
          end: 100,
          has_more: false,
          items: [
            { id: "u0", kind: "user", text: "Earlier prompt" },
            { id: "u1", kind: "user", text: "Refactor the cache layer" },
          ],
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByText("Earlier prompt")).toBeInTheDocument();
    });
    // Deduped: u1 appears only once
    expect(screen.getAllByText("Refactor the cache layer")).toHaveLength(1);
    // Scroll position preserved: 20 + (760 - 400) = 380
    expect(transcriptEl.scrollTop).toBe(380);
    // has_more is now false -> Load earlier bar disappears
    expect(screen.queryByTestId("herdr-v2-load-earlier")).toBeNull();
  });

  it("handles all 7 SSE events (items, todos, queued, settings, subagents, session_changed, tick)", async () => {
    let streamHandlers: HerdrCoreConversationStreamHandlers | null = null;
    let streamCount = 0;
    const getConversation = vi.fn(async () => {
      if (streamCount === 0) {
        return sampleV2Page({ session_id: "sess-1", start: 0, end: 200 });
      }
      return sampleV2Page({
        session_id: "sess-2",
        start: 0,
        end: 120,
        items: [{ id: "s2-u1", kind: "user", text: "Fresh session started" }],
      });
    });

    const subscribeConversationStream = vi.fn(
      async (
        _params: { readonly address: string; readonly from?: number },
        handlers: HerdrCoreConversationStreamHandlers,
        signal?: AbortSignal,
      ) => {
        streamCount += 1;
        streamHandlers = handlers;
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    const client = createMockClient({
      getConversation,
      subscribeConversationStream,
    });

    renderWithProviders(
      <TerminalLightView
        canWrite={true}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-sse" })}
      />,
      { simple: false },
    );

    await waitFor(() => {
      expect(streamHandlers).not.toBeNull();
    });

    // 1. items
    act(() => {
      streamHandlers!.onMessage({
        kind: "items",
        data: {
          agent: "claude",
          session_id: "sess-1",
          start: 200,
          end: 350,
          has_more: false,
          items: [
            { id: "a2", kind: "assistant", text: "Streamed incremental reply" },
          ],
        },
      });
    });
    expect(screen.getByText("Streamed incremental reply")).toBeInTheDocument();

    // 2. todos
    act(() => {
      streamHandlers!.onMessage({
        kind: "todos",
        todos: [
          { content: "Read files", status: "completed" },
          {
            content: "Run tests",
            status: "in_progress",
            active_form: "Running unit tests",
          },
        ],
      });
    });
    expect(screen.getByTestId("herdr-v2-todos-progress").textContent).toBe(
      "1/2",
    );
    expect(
      screen.getByTestId("herdr-v2-todos-active-step").textContent,
    ).toContain("Running unit tests");

    // 3. queued
    act(() => {
      streamHandlers!.onMessage({
        kind: "queued",
        queued: [{ id: "q1", text: "Follow up after tests" }],
      });
    });
    expect(screen.getByTestId("herdr-v2-queued-strip").textContent).toContain(
      "1 queued",
    );

    // 4. settings
    act(() => {
      streamHandlers!.onMessage({
        kind: "settings",
        settings: {
          model: "claude-sonnet-4",
          effort: "high",
          permission_mode: "acceptEdits",
          context_tokens: 48_200,
          git_branch: "neon/w2b",
        },
      });
    });
    expect(screen.getByTestId("herdr-v2-context-model").textContent).toContain(
      "claude-sonnet-4",
    );
    expect(screen.getByTestId("herdr-v2-context-tokens").textContent).toContain(
      "48.2k",
    );

    // 5. subagents
    act(() => {
      streamHandlers!.onMessage({
        kind: "subagents",
        pending_subagents: [
          { tool_id: "sub_99", role: "Test runner", running: true },
        ],
      });
    });
    expect(
      screen.getByTestId("herdr-v2-subagent-pill-sub_99"),
    ).toBeInTheDocument();

    // 6. tick
    act(() => {
      streamHandlers!.onMessage({
        kind: "tick",
        data: { supported: true, offset: 360 },
      });
    });
    expect(screen.getByText("Streamed incremental reply")).toBeInTheDocument();

    // 7. session_changed -> resets state and re-fetches new session
    act(() => {
      streamHandlers!.onMessage({
        kind: "session_changed",
        data: { agent: "claude", session_id: "sess-2", start: 0, end: 120 },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Fresh session started")).toBeInTheDocument();
    });
    expect(screen.queryByText("Streamed incremental reply")).toBeNull();
    expect(screen.queryByTestId("herdr-v2-todos-capsule")).toBeNull();
    expect(subscribeConversationStream).toHaveBeenCalledTimes(2);
  });

  it("recovers from disconnect with since= catch-up, reloads on truncation, aborts immediately on unmount/switch, and drops stale cross-machine responses", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let disconnectStream!: () => void;
    let streamCalls = 0;
    const signals: AbortSignal[] = [];

    const getConversation = vi.fn(
      async (query: { address: string; since?: number }) => {
        if (query.since === 500) {
          // Return truncated offset < 500 -> triggers clean full reload!
          return sampleV2Page({
            session_id: "sess-truncated",
            start: 0,
            end: 80,
            items: [{ id: "trunc-1", kind: "assistant", text: "Truncated" }],
          });
        }
        if (streamCalls > 0) {
          return sampleV2Page({
            session_id: "sess-truncated",
            start: 0,
            end: 80,
            items: [
              {
                id: "reloaded-1",
                kind: "assistant",
                text: "Reloaded after truncation",
              },
            ],
          });
        }
        return sampleV2Page({ session_id: "sess-1", start: 100, end: 500 });
      },
    );

    const subscribeConversationStream = vi.fn(
      async (
        _params: { readonly address: string; readonly from?: number },
        handlers: HerdrCoreConversationStreamHandlers,
        signal?: AbortSignal,
      ) => {
        streamCalls += 1;
        if (signal) signals.push(signal);
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          disconnectStream = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    const clientA = createMockClient({
      computerId: "comp-A",
      getConversation,
      subscribeConversationStream,
    });

    const { rerender, unmount } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={clientA}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t1", created_ms: 1000 })}
      />,
    );

    await waitFor(() => {
      expect(subscribeConversationStream).toHaveBeenCalledTimes(1);
    });

    // Simulate stream disconnect -> backoff -> since=500 catch-up -> truncation reload
    await act(async () => {
      disconnectStream();
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await waitFor(() => {
      expect(screen.getByText("Reloaded after truncation")).toBeInTheDocument();
    });
    expect(getConversation.mock.calls.some((c) => c[0]?.since === 500)).toBe(
      true,
    );

    // Cross-computer / cross-terminal isolation: in-flight stale response from comp-A must be dropped
    const staleDeferred = deferred<HerdrCoreConversationPageResponse>();
    const clientStale = createMockClient({
      computerId: "comp-stale",
      getConversation: vi.fn(() => staleDeferred.promise),
      subscribeConversationStream: vi.fn(async () => undefined),
    });
    const clientB = createMockClient({
      computerId: "comp-B",
      getConversation: vi.fn(async () =>
        sampleV2Page({
          items: [{ id: "b1", kind: "assistant", text: "Computer B clean" }],
        }),
      ),
      subscribeConversationStream,
    });

    const prevSignal = signals[signals.length - 1]!;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <TerminalLightView
          canWrite={false}
          client={clientStale}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          status={v2Status()}
          terminal={sampleTerminal({ address: "t-stale", created_ms: 2000 })}
        />
      </QueryClientProvider>,
    );
    // Previous stream signal aborted immediately on computer switch
    expect(prevSignal.aborted).toBe(true);

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <TerminalLightView
          canWrite={false}
          client={clientB}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          status={v2Status()}
          terminal={sampleTerminal({ address: "t-b", created_ms: 3000 })}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Computer B clean")).toBeInTheDocument();
    });

    // Resolve stale comp-stale response AFTER switching to comp-B -> must NOT pollute comp-B!
    await act(async () => {
      staleDeferred.resolve(
        sampleV2Page({
          items: [
            { id: "leak", kind: "assistant", text: "LEAKED FROM COMP STALE" },
          ],
        }),
      );
    });
    expect(screen.queryByText("LEAKED FROM COMP STALE")).toBeNull();
    expect(screen.getByText("Computer B clean")).toBeInTheDocument();

    const lastSignal = signals[signals.length - 1]!;
    unmount();
    expect(lastSignal.aborted).toBe(true);
    vi.useRealTimers();
  });
});

describe("Wave 2B: I8 Optimistic Bubbles, I9 Empty Grace & TurnChangesSummary Compatibility", () => {
  it("reconciles I8 optimistic bubbles 1:1 on SSE arrival, honors I9 10s grace window, and computes TurnChangesSummary for v2 tool items", async () => {
    const v2ItemsWithTool: HerdrCoreConversationItem[] = [
      { id: "u1", kind: "user", text: "Fix bug" },
      {
        id: "t1",
        kind: "tool",
        time: "2026-12-26T00:15:00Z",
        text: "Edit src/cache.ts",
        tool: {
          id: "call_edit_1",
          name: "Edit",
          summary: "src/cache.ts",
          input: { file_path: "src/cache.ts" },
          diff: [
            "--- a/src/cache.ts",
            "+++ b/src/cache.ts",
            "@@ -1,2 +1,3 @@",
            "-const ttl = 10;",
            "+const ttl = 60;",
            "+export const maxEntries = 200;",
          ].join("\n"),
          done: true,
        },
      },
      {
        id: "a1",
        kind: "assistant",
        time: "2026-12-26T00:15:02Z",
        text: "Updated cache TTL to 60s.",
      },
    ];

    const summaries = computeTurnSummaries(v2ItemsWithTool);
    const turn = summaries.get(2);
    expect(turn).toBeDefined();
    expect(turn?.totalAdded).toBe(2);
    expect(turn?.totalRemoved).toBe(1);
    expect(turn?.files[0]?.filePath).toBe("src/cache.ts");

    // I8 optimistic bubble + reconciliation + TurnChangesSummary render in TerminalLightView
    let streamHandlers: HerdrCoreConversationStreamHandlers | null = null;
    const sendPrompt = vi.fn(async () => ({ started: true, turn: 2 }));
    const getConversation = vi.fn(async (query: { since?: number }) => {
      if (typeof query.since === "number" && query.since >= 600) {
        return sampleV2Page({
          start: query.since,
          end: query.since,
          items: [],
        });
      }
      return sampleV2Page({ items: v2ItemsWithTool, end: 600 });
    });
    const subscribeConversationStream = vi.fn(
      async (
        _p: { readonly address: string; readonly from?: number },
        handlers: HerdrCoreConversationStreamHandlers,
        signal?: AbortSignal,
      ) => {
        streamHandlers = handlers;
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    const client = createMockClient({
      sendPrompt,
      getConversation,
      subscribeConversationStream,
    });

    renderWithProviders(
      <TerminalLightView
        canWrite={true}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-i8" })}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-turn-diff-toggle").textContent,
      ).toContain("+2");
      expect(
        screen.getByTestId("herdr-turn-diff-toggle").textContent,
      ).toContain("−1");
    });

    // Send a new prompt -> optimistic bubble appears immediately
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Now add tests" } });
    fireEvent.submit(input.closest("form")!);
    expect(screen.getByTestId("herdr-optimistic-bubble").textContent).toContain(
      "Now add tests",
    );

    await waitFor(() => {
      expect(sendPrompt).toHaveBeenCalledTimes(1);
    });

    // Matching user item arrives over SSE -> reconciles optimistic bubble 1:1
    act(() => {
      streamHandlers!.onMessage({
        kind: "items",
        data: {
          agent: "claude",
          session_id: "sess-1",
          start: 600,
          end: 720,
          has_more: false,
          items: [{ id: "u2", kind: "user", text: "Now add tests" }],
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("herdr-optimistic-bubble")).toBeNull();
    });
    expect(screen.getByText("Now add tests")).toBeInTheDocument();

    // I9: verify EMPTY_PAGE_GRACE_MS constant is 10s and session_changed clears items immediately
    expect(EMPTY_PAGE_GRACE_MS).toBe(10_000);
    getConversation.mockResolvedValueOnce(
      sampleV2Page({
        session_id: "sess-fresh-empty",
        start: 0,
        end: 0,
        items: [],
      }),
    );
    act(() => {
      streamHandlers!.onMessage({
        kind: "session_changed",
        data: {
          agent: "claude",
          session_id: "sess-fresh-empty",
          start: 0,
          end: 0,
        },
      });
    });
    await waitFor(() => {
      expect(screen.queryByText("Now add tests")).toBeNull();
    });
  });
});

describe("Wave 2B: 7-Engine Rich Items, Zero XSS & Authenticated Image Lightbox", () => {
  it("renders thinking, tool, notice, teammate, recap safely with static status badges (no pulsing dots) and zero XSS", async () => {
    const xssPayload = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>`;
    const richItems: HerdrCoreConversationItem[] = [
      { id: "th1", kind: "thinking", text: `Hidden reasoning ${xssPayload}` },
      {
        id: "tl1",
        kind: "tool",
        text: "Run tests",
        tool: {
          id: "call_1",
          name: "Bash",
          summary: "pnpm test",
          input: { command: `echo ${xssPayload}` },
          result: `PASS ${xssPayload}`,
          done: false,
        },
      },
      { id: "nt1", kind: "notice", text: "Session resumed cleanly" },
      { id: "tm1", kind: "teammate", text: "Reviewer finished audit" },
      { id: "rc1", kind: "recap", text: "Completed 3 tasks" },
    ];

    const client = createMockClient({
      getConversation: vi.fn(async () =>
        sampleV2Page({ agent: "agy", items: richItems }),
      ),
      subscribeConversationStream: vi.fn(async (_p, handlers, signal) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
    });

    const { container } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-rich" })}
      />,
      { simple: true },
    );

    await waitFor(() => {
      expect(screen.getByTestId("herdr-v2-thinking-item")).toBeInTheDocument();
    });

    // Thinking collapsed by default; clicking expands safely; toggle omits data-voice-risk
    const thinkingToggle = screen.getByTestId("herdr-v2-thinking-toggle");
    expect(thinkingToggle.getAttribute("data-voice-risk")).toBeNull();
    expect(screen.queryByTestId("herdr-v2-thinking-body")).toBeNull();
    fireEvent.click(thinkingToggle);
    expect(screen.getByTestId("herdr-v2-thinking-body").textContent).toContain(
      xssPayload,
    );

    // Tool card shows static status badge (ZERO animate-pulse / animate-ping)
    const statusBadge = screen.getByTestId("herdr-v2-tool-status");
    expect(statusBadge.textContent).toContain("Running");
    expect(statusBadge.className).not.toMatch(/animate-pulse|animate-ping/);
    expect(container.querySelector(".animate-pulse")).toBeNull();
    expect(container.querySelector(".animate-ping")).toBeNull();

    fireEvent.click(screen.getByTestId("herdr-v2-tool-toggle"));
    const details = screen.getByTestId("herdr-v2-tool-details");
    expect(details.textContent).toContain(xssPayload);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[src='x']")).toBeNull();

    // Notice, teammate, recap rendered cleanly
    expect(screen.getByTestId("herdr-v2-notice-item").textContent).toContain(
      "Session resumed cleanly",
    );
    expect(screen.getByTestId("herdr-v2-teammate-item").textContent).toContain(
      "Reviewer finished audit",
    );
    expect(screen.getByTestId("herdr-v2-recap-item").textContent).toContain(
      "Completed 3 tasks",
    );
  });

  it("fetches authenticated images via createObjectURL, revokes URLs on unmount, shows error fallback, and Escape closes ONLY lightbox without closing outer dialog", async () => {
    const createUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-image-1");
    const revokeUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    const fetchConversationImage = vi.fn(async (name: string) => {
      if (name === VALID_IMG_NAME) {
        return new Blob(["png-bytes"], { type: "image/png" });
      }
      throw new Error("Not found");
    });

    const client = createMockClient({
      getConversation: vi.fn(async () =>
        sampleV2Page({
          items: [
            {
              id: "img-item",
              kind: "assistant",
              text: "Captured screenshots",
              images: [
                {
                  name: VALID_IMG_NAME,
                  url: `/herdr-core/image/${VALID_IMG_NAME}`,
                  mime: "image/png",
                },
                {
                  name: VALID_IMG_NAME_2,
                  url: `/herdr-core/image/${VALID_IMG_NAME_2}`,
                  mime: "image/webp",
                },
                {
                  name: "../evil.png",
                  url: "/herdr-core/image/../evil.png",
                  mime: "image/png",
                },
              ],
            },
          ],
        }),
      ),
      subscribeConversationStream: vi.fn(async (_p, handlers, signal) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
      fetchConversationImage,
    });

    const outerDialogEscapeSpy = vi.fn();
    const onOuterKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") outerDialogEscapeSpy();
    };
    window.addEventListener("keydown", onOuterKeyDown);
    const { unmount } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-img" })}
      />,
    );

    const thumb = await screen.findByTestId("herdr-v2-image-thumb");
    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    // Invalid filename "../evil.png" never called fetchConversationImage
    expect(fetchConversationImage).not.toHaveBeenCalledWith(
      "../evil.png",
      expect.anything(),
    );
    // Both failed fetch and invalid filename render fallback placeholders
    await waitFor(() => {
      expect(screen.getAllByTestId("herdr-v2-image-fallback")).toHaveLength(2);
    });

    // Open lightbox
    fireEvent.click(thumb);
    const lightbox = screen.getByTestId("herdr-image-lightbox");
    expect(lightbox).toBeInTheDocument();
    const closeBtn = screen.getByTestId("herdr-image-lightbox-close");
    expect(closeBtn.hasAttribute("data-voice-close")).toBe(true);
    expect(closeBtn.getAttribute("data-voice-risk")).toBeNull();

    // Press Escape -> closes ONLY lightbox, never reaches outer dialog
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("herdr-image-lightbox")).toBeNull();
    });
    expect(outerDialogEscapeSpy).not.toHaveBeenCalled();

    // Unmount revokes blob URL
    window.removeEventListener("keydown", onOuterKeyDown);
    unmount();
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:mock-image-1");
  });
});

describe("Wave 2B: Todos, Subagent Drawer, Queued Send Now & Everyday vs Engineering Mode", () => {
  it("renders Todos capsule with tabular-nums, opens paginated subagent drawer with Escape isolation, and guards Claude queued Send now", async () => {
    const sendKeys = vi.fn(async () => ({ turn: 5 }));
    let resolveSendKeys!: () => void;
    sendKeys.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSendKeys = () => resolve({ turn: 5 });
        }),
    );

    const getSubagentConversation = vi.fn(
      async (query: { tool_id: string; before?: number }) => {
        if (query.before === 50) {
          return sampleV2Page({
            start: 0,
            end: 50,
            has_more: false,
            items: [
              { id: "sub-old", kind: "user", text: "Earlier subagent step" },
            ],
          });
        }
        return sampleV2Page({
          start: 50,
          end: 200,
          has_more: true,
          items: [
            { id: "sub-now", kind: "assistant", text: "Subagent active work" },
          ],
        });
      },
    );

    const client = createMockClient({
      sendKeys,
      getSubagentConversation,
      getConversation: vi.fn(async () =>
        sampleV2Page({
          agent: "claude",
          todos: [
            { content: "Step 1", status: "completed" },
            {
              content: "Step 2",
              status: "in_progress",
              active_form: "Verifying bundle size",
            },
            { content: "Step 3", status: "pending" },
          ],
          queued: [
            { id: "q1", text: "Run lint after build" },
            { id: "q2", text: "Open draft PR" },
          ],
          pending_subagents: [
            { tool_id: "sub_alpha", role: "Code reviewer", running: true },
          ],
          settings: {
            model: "claude-opus-4",
            effort: "high",
            permission_mode: "plan",
            context_tokens: 64_500,
            git_branch: "neon/alma-herdr-ux-w2b",
          },
        }),
      ),
      subscribeConversationStream: vi.fn(async (_p, handlers, signal) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
    });

    const outerEscapeSpy = vi.fn();
    const onOuterEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") outerEscapeSpy();
    };
    window.addEventListener("keydown", onOuterEscape);
    const { rerender } = renderWithProviders(
      <TerminalLightView
        canWrite={true}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-full" })}
      />,
      { simple: false },
    );

    // Todos capsule
    const todosToggle = await screen.findByTestId("herdr-v2-todos-toggle");
    expect(todosToggle.getAttribute("data-voice-risk")).toBeNull();
    expect(screen.getByTestId("herdr-v2-todos-progress").className).toContain(
      "tabular-nums",
    );
    expect(screen.getByTestId("herdr-v2-todos-progress").textContent).toBe(
      "1/3",
    );
    expect(
      screen.getByTestId("herdr-v2-todos-active-step").textContent,
    ).toContain("Verifying bundle size");
    fireEvent.click(todosToggle);
    expect(screen.getByTestId("herdr-v2-todos-list").textContent).toContain(
      "Step 3",
    );

    // Subagent capsule -> drawer -> upward pagination -> Escape closes ONLY drawer
    fireEvent.click(screen.getByTestId("herdr-v2-subagent-pill-sub_alpha"));
    await waitFor(() => {
      expect(screen.getByText("Subagent active work")).toBeInTheDocument();
    });
    const drawerClose = screen.getByTestId("herdr-subagent-drawer-close");
    expect(drawerClose.hasAttribute("data-voice-close")).toBe(true);
    expect(drawerClose.getAttribute("data-voice-risk")).toBeNull();

    fireEvent.click(screen.getByTestId("herdr-subagent-load-earlier"));
    await waitFor(() => {
      expect(screen.getByText("Earlier subagent step")).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("herdr-subagent-drawer")).toBeNull();
    });
    expect(outerEscapeSpy).not.toHaveBeenCalled();

    // Queued strip + Claude Send now (data-voice-risk="never", anti-double-click, sends ctrl+x + ctrl+s)
    const queuedToggle = screen.getByTestId("herdr-v2-queued-toggle");
    expect(queuedToggle.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(queuedToggle);
    expect(screen.getByTestId("herdr-v2-queued-list").textContent).toContain(
      "Run lint after build",
    );

    const sendNowBtn = screen.getByTestId("herdr-v2-queued-send-now");
    expect(sendNowBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(sendNowBtn);
    fireEvent.click(sendNowBtn);
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(sendKeys).toHaveBeenCalledWith({
      address: "t-full",
      keys: ["ctrl+x", "ctrl+s"],
    });
    await act(async () => {
      resolveSendKeys();
    });

    // Read-only state MUST NOT render Send now or call sendKeys; shows gentle guidance
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <InterfaceContext.Provider
          value={
            {
              simple: false,
              completed: vi.fn(),
            } as unknown as ContextType<typeof InterfaceContext>
          }
        >
          <TerminalLightView
            canWrite={false}
            client={client}
            onRefreshList={vi.fn()}
            onToggleWrite={vi.fn()}
            status={v2Status()}
            terminal={sampleTerminal({ address: "t-full" })}
          />
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-v2-queued-readonly-hint"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("herdr-v2-queued-send-now")).toBeNull();
    window.removeEventListener("keydown", onOuterEscape);
  });

  it("enforces zero developer jargon in Everyday Mode (text, title, aria-label) while showing full metadata in Engineering Mode", async () => {
    const client = createMockClient({
      getConversation: vi.fn(async () =>
        sampleV2Page({
          settings: {
            model: "claude-sonnet-4",
            effort: "high",
            permission_mode: "bypassPermissions",
            context_tokens: 48_200,
            git_branch: "feat/secret-worktree-branch",
          },
          pending_subagents: [{ tool_id: "tool_xyz_99", running: true }],
        }),
      ),
      getSubagentConversation: vi.fn(async () => {
        throw new Error("daemon JSONL WAL error");
      }),
      subscribeConversationStream: vi.fn(async (_p, handlers, signal) => {
        handlers.onOpen?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
    });

    const forbiddenJargonRe =
      /\b(?:herdr-core|hc|JSONL|WAL|SSE|PTY|git|worktree|project|daemon|tool_id|bypassPermissions|tool_xyz_99)\b/i;

    const { container, unmount } = renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-everyday" })}
      />,
      { simple: true },
    );

    const pill = await screen.findByTestId("herdr-v2-context-pill");
    expect(pill.textContent).toContain("claude-sonnet-4");
    expect(pill.textContent).toContain("48.2k");
    expect(screen.getByTestId("herdr-v2-context-tokens").className).toContain(
      "tabular-nums",
    );
    expect(screen.queryByTestId("herdr-v2-context-branch")).toBeNull();
    expect(screen.queryByTestId("herdr-v2-context-permission")).toBeNull();
    expect(screen.queryByTestId("herdr-v2-context-effort")).toBeNull();

    // Open subagent drawer and let error fallback render -> still zero jargon!
    fireEvent.click(screen.getByTestId("herdr-v2-subagent-pill-tool_xyz_99"));
    await waitFor(() => {
      expect(
        screen.getByText("Could not load helper activity right now."),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("herdr-subagent-drawer-tool-id")).toBeNull();

    // Inspect visible text, titles, and aria-labels across Wave 2B surfaces
    const w2bElements = container.querySelectorAll(
      '[data-testid^="herdr-v2-"], [data-testid^="herdr-subagent-"]',
    );
    expect(w2bElements.length).toBeGreaterThan(0);
    w2bElements.forEach((el) => {
      const text = el.textContent ?? "";
      const title = el.getAttribute("title") ?? "";
      const aria = el.getAttribute("aria-label") ?? "";
      expect(text).not.toMatch(forbiddenJargonRe);
      expect(title).not.toMatch(forbiddenJargonRe);
      expect(aria).not.toMatch(forbiddenJargonRe);
    });
    unmount();

    // Engineering Mode exposes effort, git_branch, permission_mode, and tool_id
    renderWithProviders(
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={v2Status()}
        terminal={sampleTerminal({ address: "t-eng" })}
      />,
      { simple: false },
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-v2-context-branch").textContent,
      ).toContain("feat/secret-worktree-branch");
    });
    expect(
      screen.getByTestId("herdr-v2-context-permission").textContent,
    ).toContain("bypassPermissions");
    expect(screen.getByTestId("herdr-v2-context-effort").textContent).toContain(
      "high",
    );
  });
});

describe("Wave 2B: Strict 1:1 i18n Parity & Voice-Risk Marker Compliance", () => {
  it("keeps exact 1:1 key parity between herdr-core-ux.messages.ts and herdr-core-ux.zh-CN.json with zero dead keys", () => {
    const sourceKeys = Object.keys(herdrCoreUxMessages).sort();
    const zhKeys = Object.keys(zhCatalog.herdrCoreUx).sort();
    expect(zhKeys).toEqual(sourceKeys);
  });
});
