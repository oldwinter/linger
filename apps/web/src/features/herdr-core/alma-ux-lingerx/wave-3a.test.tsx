import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ContextType, type ReactNode, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import zhCatalog from "@/i18n/locales/lingerx/herdr-core-ux.zh-CN.json";

import { createHerdrCoreClient, type HerdrCoreClient } from "../api";
import {
  applyHerdrCoreEvent,
  normalizeHerdrCoreTerminal,
} from "../herdr-core-events";
import { HerdrCoreWorkbench } from "../herdr-core-workbench";
import { TerminalLightView } from "../terminal-light-view";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "../terminal-test-fixtures";
import type {
  HerdrCoreArchiveEntry,
  HerdrCoreArchiveListResponse,
  HerdrCoreArchiveReopenResponse,
  HerdrCoreBranchResponse,
  HerdrCoreConversationPageResponse,
  HerdrCoreMutesPinsResponse,
  HerdrCoreRewindPreviewResponse,
  HerdrCoreRewindResponse,
  HerdrCoreSearchResponse,
  HerdrCoreSleepSettings,
  HerdrCoreStatusResponse,
  HerdrCoreTerminalsResponse,
} from "../types";
import { ArchiveSessionsDrawer } from "./archive-sessions-drawer";
import { useCrossSessionSearch } from "./cross-session-search";
import { areTerminalPaneFieldsEqual } from "./conversation-stability";
import { herdrCoreUxMessages } from "./herdr-core-ux.messages";
import {
  BranchSessionDialog,
  RewindConfirmDialog,
} from "./rewind-branch-dialogs";
import { SleepSettingsPanel, SleepingPaneBadge } from "./sleep-settings-panel";
import {
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
  formatSafeUserError,
  hasArchiveFeature,
  hasRewindFeature,
  hasSearchFeature,
  hasSleepFeature,
  sortNodesPinnedFirst,
  splitHighlightedSnippet,
} from "./wave-3a-capabilities";

const ALL_B3_FEATURES = [
  "herdr_core_v1",
  "herdr_core_conversation_v2",
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
] as const;

function rejectableDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatus(
  features: readonly string[] = ALL_B3_FEATURES,
): HerdrCoreStatusResponse {
  return {
    available: true,
    version: "0.2.0",
    core_id: "core-w3a",
    core_name: "mac-mini",
    pid: 1234,
    uptime_ms: 42_000,
    live_count: 2,
    finished_count: 0,
    blocked_count: 0,
    working_count: 0,
    machines: [],
    features,
  };
}

function sampleArchiveEntry(
  overrides: Partial<HerdrCoreArchiveEntry> = {},
): HerdrCoreArchiveEntry {
  return {
    id: "arch-1",
    source: "archive",
    address: "t-old",
    name: "refactor-cache",
    title: "Refactor cache layer",
    preview: "Split warm and cold storage paths",
    agent: "claude",
    cwd: "/workspace/demo",
    archived_at: "2026-12-26T01:00:00Z",
    updated_at: "2026-12-26T01:10:00Z",
    read_only: false,
    ...overrides,
  };
}

function sampleV2Page(
  overrides: Partial<HerdrCoreConversationPageResponse> = {},
): HerdrCoreConversationPageResponse {
  return {
    supported: true,
    agent: "claude",
    session_id: "sess-w3a",
    start: 100,
    end: 400,
    has_more: false,
    items: [
      {
        id: "u1",
        kind: "user",
        time: "2026-12-26T01:00:00Z",
        text: "Refactor the cache layer",
      },
      {
        id: "a1",
        kind: "assistant",
        time: "2026-12-26T01:00:05Z",
        text: "Updated cache eviction policy cleanly.",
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wave 3A: Capability negotiation & dual-transport client wiring", () => {
  it("silently hides B3 UI entries and issues zero B3 requests on legacy Daemons", async () => {
    const listArchive = vi.fn();
    const listRewindPoints = vi.fn();
    const searchSessions = vi.fn();
    const getSleepSettings = vi.fn();
    const updateMutes = vi.fn();
    const updatePins = vi.fn();

    const term = sampleTerminal({ address: "t1", name: "legacy-agent" });
    const client = createMockClient({
      getStatus: vi.fn().mockResolvedValue(makeStatus(["herdr_core_v1"])),
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [term],
        machines: [],
      }),
      listArchive,
      listRewindPoints,
      searchSessions,
      getSleepSettings,
      updateMutes,
      updatePins,
    });

    expect(hasArchiveFeature(makeStatus(["herdr_core_v1"]))).toBe(false);
    expect(hasRewindFeature(makeStatus(["herdr_core_v1"]))).toBe(false);
    expect(hasSearchFeature(makeStatus(["herdr_core_v1"]))).toBe(false);
    expect(hasSleepFeature(makeStatus(["herdr_core_v1"]))).toBe(false);

    renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-legacy" />,
      { simple: true },
    );

    await screen.findByTestId("herdr-core-workbench");
    await screen.findAllByText("legacy-agent");

    expect(screen.queryByTestId("herdr-archive-drawer-trigger")).toBeNull();
    expect(screen.queryByTestId("herdr-sleep-settings-trigger")).toBeNull();
    expect(screen.queryByTestId("herdr-search-mode-switcher")).toBeNull();
    expect(screen.queryByTestId("herdr-header-pin-btn")).toBeNull();
    expect(screen.queryByTestId("herdr-header-mute-btn")).toBeNull();

    expect(listArchive).not.toHaveBeenCalled();
    expect(listRewindPoints).not.toHaveBeenCalled();
    expect(searchSessions).not.toHaveBeenCalled();
    expect(getSleepSettings).not.toHaveBeenCalled();
    expect(updateMutes).not.toHaveBeenCalled();
    expect(updatePins).not.toHaveBeenCalled();
  });

  it("wires all Wave 3A endpoints identically across TeamHub and Desktop direct bridge", async () => {
    const teamHubCalls: { method: string; path: string }[] = [];
    const teamHubApi = {
      GET: vi.fn(async (path: string) => {
        teamHubCalls.push({ method: "GET", path });
        if (path.endsWith("/sleep-settings")) {
          return {
            data: {
              auto_sleep_enabled: false,
              pty_emergency_archive_enabled: false,
              idle_timeout_seconds: 1800,
              rest_shell_timeout_seconds: 7200,
            },
          };
        }
        if (path.endsWith("/archive")) return { data: { entries: [] } };
        if (path.endsWith("/archive/conversation"))
          return { data: sampleV2Page() };
        if (path.endsWith("/rewind/points"))
          return { data: { address: "t1", points: [] } };
        if (path.endsWith("/rewind/preview")) {
          return {
            data: {
              checkpoint_id: "cp-1",
              message_id: "u1",
              affected_files: 1,
              lines_added: 3,
              lines_removed: 1,
              files: ["src/a.ts"],
            },
          };
        }
        if (path.endsWith("/search"))
          return { data: { query: "cache", hits: [] } };
        return { data: {} };
      }),
      POST: vi.fn(async (path: string) => {
        teamHubCalls.push({ method: "POST", path });
        return { data: {} };
      }),
      PUT: vi.fn(async (path: string) => {
        teamHubCalls.push({ method: "PUT", path });
        return {
          data: {
            auto_sleep_enabled: false,
            pty_emergency_archive_enabled: false,
            idle_timeout_seconds: 1800,
            rest_shell_timeout_seconds: 7200,
          },
        };
      }),
      DELETE: vi.fn(async (path: string) => {
        teamHubCalls.push({ method: "DELETE", path });
        return { data: { deleted: true, id: "arch-1" } };
      }),
    } as unknown as TeamHubApi;

    const relayClient = createHerdrCoreClient({
      computerId: "comp-1",
      teamHubApi,
    });

    await relayClient.getSleepSettings?.();
    await relayClient.updateSleepSettings?.({ auto_sleep_enabled: false });
    await relayClient.listArchive?.();
    await relayClient.createArchive?.({ address: "t1" });
    await relayClient.getArchiveConversation?.({ id: "arch-1", limit: 60 });
    await relayClient.reopenArchive?.({ id: "arch-1" });
    await relayClient.deleteArchive?.("arch-1");
    await relayClient.listRewindPoints?.({ address: "t1" });
    await relayClient.previewRewind?.({ address: "t1", message_id: "u1" });
    await relayClient.executeRewind?.({
      address: "t1",
      message_id: "u1",
      mode: "both",
    });
    await relayClient.branchSession?.({
      address: "t1",
      message_id: "u1",
      mode: "after",
    });
    await relayClient.searchSessions?.({ q: "cache" });
    await relayClient.updateMutes?.({ address: "t1", muted: true });
    await relayClient.updatePins?.({ address: "t1", pinned: true });

    expect(teamHubCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/computers/{computerId}/herdr-core/sleep-settings",
      "PUT /api/v1/computers/{computerId}/herdr-core/sleep-settings",
      "GET /api/v1/computers/{computerId}/herdr-core/archive",
      "POST /api/v1/computers/{computerId}/herdr-core/archive",
      "GET /api/v1/computers/{computerId}/herdr-core/archive/conversation",
      "POST /api/v1/computers/{computerId}/herdr-core/archive/reopen",
      "DELETE /api/v1/computers/{computerId}/herdr-core/archive/{id}",
      "GET /api/v1/computers/{computerId}/herdr-core/rewind/points",
      "GET /api/v1/computers/{computerId}/herdr-core/rewind/preview",
      "POST /api/v1/computers/{computerId}/herdr-core/rewind",
      "POST /api/v1/computers/{computerId}/herdr-core/branch",
      "GET /api/v1/computers/{computerId}/herdr-core/search",
      "PUT /api/v1/computers/{computerId}/herdr-core/mutes",
      "PUT /api/v1/computers/{computerId}/herdr-core/pins",
    ]);

    // Direct bridge verification
    const directUrls: string[] = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        directUrls.push(`${init?.method ?? "GET"} ${urlStr}`);
        return new Response(
          JSON.stringify({
            entries: [],
            hits: [],
            points: [],
            items: [],
            supported: true,
            start: 0,
            end: 0,
            has_more: false,
            auto_sleep_enabled: false,
            pty_emergency_archive_enabled: false,
            idle_timeout_seconds: 1800,
            rest_shell_timeout_seconds: 7200,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const directClient = createHerdrCoreClient({
      computerId: "comp-1",
      directBridge: {
        running: true,
        baseUrl: "http://127.0.0.1:41234/herdr-core",
        wsBaseUrl: "ws://127.0.0.1:41234/herdr-core",
        token: "tok-test",
        detection: {
          installed: true,
          running: true,
          binaryPath: "/usr/local/bin/hc",
          socketPath: "/tmp/hc.sock",
          session: "default",
          platform: "darwin",
          sharedCore: true,
          version: "0.2.0",
          installHint: "",
        },
      },
      fetchImpl: fetchMock,
    });

    await directClient.getSleepSettings?.();
    await directClient.listArchive?.();
    await directClient.getArchiveConversation?.({
      id: "arch-1",
      before: 100,
      limit: 60,
    });
    await directClient.deleteArchive?.("arch-1");
    await directClient.searchSessions?.({ q: "cache", limit: 20 });

    expect(directUrls).toEqual([
      "GET http://127.0.0.1:41234/herdr-core/sleep-settings",
      "GET http://127.0.0.1:41234/herdr-core/archive",
      "GET http://127.0.0.1:41234/herdr-core/archive/conversation?id=arch-1&before=100&limit=60",
      "DELETE http://127.0.0.1:41234/herdr-core/archive/arch-1",
      "GET http://127.0.0.1:41234/herdr-core/search?q=cache&limit=20",
    ]);
  });
});

describe("Wave 3A A3A.1: Archive & Past Sessions Drawer", () => {
  it("lists archived vs past sessions, previews via ConversationV2Timeline, paginates with scroll-anchor preservation & abort, reopens, and clarifies disk files remain untouched on delete", async () => {
    const savedEntry = sampleArchiveEntry({
      id: "arch-saved",
      source: "archive",
      title: "Saved Refactor",
      read_only: false,
    });
    const pastEntry = sampleArchiveEntry({
      id: "past-1",
      source: "past_session",
      title: "Earlier Codex Session",
      agent: "codex",
      read_only: true,
    });

    const getArchiveConversation = vi.fn(
      async (query: { id: string; before?: number }) => {
        if (query.before === 100) {
          return sampleV2Page({
            start: 0,
            end: 100,
            has_more: false,
            items: [
              {
                id: "u0",
                kind: "user",
                text: "Earlier architectural question",
              },
            ],
          });
        }
        return sampleV2Page({
          start: 100,
          end: 400,
          has_more: true,
        });
      },
    );

    const reopenedTerminal = sampleTerminal({
      address: "t-reopened",
      name: "Saved Refactor",
    });
    const reopenArchive = vi.fn(
      async (): Promise<HerdrCoreArchiveReopenResponse> => ({
        reopened_id: savedEntry.id,
        cwd: "/workspace/demo",
        terminal: reopenedTerminal,
      }),
    );
    const deleteArchive = vi.fn(async (id: string) => ({
      deleted: true,
      id,
    }));

    const client = createMockClient({
      listArchive: vi.fn(
        async (): Promise<HerdrCoreArchiveListResponse> => ({
          entries: [savedEntry, pastEntry],
        }),
      ),
      getArchiveConversation,
      reopenArchive,
      deleteArchive,
    });

    const onReopened = vi.fn();
    const onClose = vi.fn();
    const outerEscSpy = vi.fn();
    window.addEventListener("keydown", outerEscSpy);

    renderWithProviders(
      <ArchiveSessionsDrawer
        client={client}
        onClose={onClose}
        onReopened={onReopened}
        open
        simple
      />,
      { simple: true },
    );

    await screen.findByTestId("herdr-archive-entry-arch-saved");
    expect(screen.getByTestId("herdr-archive-entry-past-1")).toBeTruthy();
    await screen.findByText("Refactor the cache layer");

    // Past read-only entry must NOT expose a delete button; saved entry does.
    expect(screen.queryByTestId("herdr-archive-delete-past-1")).toBeNull();
    const deleteBtn = screen.getByTestId("herdr-archive-delete-arch-saved");
    expect(deleteBtn.getAttribute("data-voice-risk")).toBe("never");

    // Verify upward pagination preserves scroll anchor synchronously
    const scrollEl = screen.getByTestId("herdr-archive-preview-scroll");
    Object.defineProperty(scrollEl, "scrollHeight", {
      configurable: true,
      get: () => 200 + scrollEl.querySelectorAll("li").length * 125,
    });
    scrollEl.scrollTop = 20;

    const loadEarlierBtn = await screen.findByTestId(
      "herdr-archive-load-earlier",
    );
    // Read-only pagination trigger omits data-voice-risk="never"
    expect(loadEarlierBtn.getAttribute("data-voice-risk")).toBeNull();

    fireEvent.click(loadEarlierBtn);
    await screen.findByText("Earlier architectural question");
    expect(getArchiveConversation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "arch-saved", before: 100, limit: 60 }),
      expect.any(AbortSignal),
    );
    expect(scrollEl.scrollTop).toBe(145);

    // Delete confirmation explicitly clarifies disk files will NOT be deleted
    fireEvent.click(deleteBtn);
    const confirmBox = await screen.findByTestId(
      "herdr-archive-delete-confirm",
    );
    expect(confirmBox.textContent).toMatch(/NOT be deleted/i);
    expect(
      screen
        .getByTestId("herdr-archive-delete-confirm-btn")
        .getAttribute("data-voice-risk"),
    ).toBe("never");

    // Pressing Escape dismisses ONLY the inner delete confirmation first
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("herdr-archive-delete-confirm")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Reopen calls API with data-voice-risk="never" & triggers auto-switch
    const reopenBtn = screen.getByTestId("herdr-archive-reopen-btn");
    expect(reopenBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(reopenBtn);
    await waitFor(() =>
      expect(onReopened).toHaveBeenCalledWith(reopenedTerminal),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    // Confirming delete removes entry from list
    fireEvent.click(deleteBtn);
    fireEvent.click(
      await screen.findByTestId("herdr-archive-delete-confirm-btn"),
    );
    await waitFor(() =>
      expect(deleteArchive).toHaveBeenCalledWith(
        "arch-saved",
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("herdr-archive-entry-arch-saved")).toBeNull(),
    );

    window.removeEventListener("keydown", outerEscSpy);
  });

  it("prevents controller-ownership deadlock or premature unlock when rapidly switching archive entries", async () => {
    const firstReq = rejectableDeferred<HerdrCoreConversationPageResponse>();
    const secondReq = deferred<HerdrCoreConversationPageResponse>();
    const signals: AbortSignal[] = [];

    const client = createMockClient({
      listArchive: vi.fn(async () => ({
        entries: [
          sampleArchiveEntry({ id: "a-1", title: "Entry One" }),
          sampleArchiveEntry({ id: "a-2", title: "Entry Two" }),
        ],
      })),
      getArchiveConversation: vi.fn((query, signal) => {
        if (signal) signals.push(signal);
        return query.id === "a-1" ? firstReq.promise : secondReq.promise;
      }),
    });

    renderWithProviders(
      <ArchiveSessionsDrawer
        client={client}
        onClose={vi.fn()}
        onReopened={vi.fn()}
        open
        simple
      />,
      { simple: true },
    );

    const entry2Btn = await screen.findByTestId("herdr-archive-entry-a-2");
    await waitFor(() => expect(signals.length).toBe(1));

    // Switch to entry 2 while entry 1 is still pending -> aborts req 1
    fireEvent.click(entry2Btn);
    await waitFor(() => expect(signals.length).toBe(2));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    // Reject req 1 after switch -> must NOT clear loading state for req 2!
    await act(async () => {
      firstReq.reject(new DOMException("Aborted", "AbortError"));
      await Promise.resolve();
    });
    expect(screen.queryByText("Entry Two message")).toBeNull();

    // Resolve req 2 cleanly
    await act(async () => {
      secondReq.resolve(
        sampleV2Page({
          items: [{ id: "m2", kind: "user", text: "Entry Two message" }],
        }),
      );
    });
    await screen.findByText("Entry Two message");
  });
});

describe("Wave 3A A3A.2: Zero-Intrusion Shadow Rewind & Branch", () => {
  it("fetches preview with abort/epoch isolation, supports 3 modes, shows tabular-nums stats & plain undo notice, refills composer draft, and preserves state on failure", async () => {
    const preview1 = deferred<HerdrCoreRewindPreviewResponse>();
    const preview2 = deferred<HerdrCoreRewindPreviewResponse>();
    const previewSignals: AbortSignal[] = [];
    const executeRewind = vi
      .fn()
      .mockRejectedValueOnce(new Error("git shadow alternates failed"))
      .mockResolvedValueOnce({
        address: "t1",
        message_id: "u2",
        mode: "code",
        undo_checkpoint_id: "undo-99",
        affected_files: 3,
        lines_added: 12,
        lines_removed: 4,
        conversation_cut: false,
        code_restored: true,
        rewound_at: "2026-12-26T02:00:00Z",
      } satisfies HerdrCoreRewindResponse);

    const client = createMockClient({
      previewRewind: vi.fn((query, signal) => {
        if (signal) previewSignals.push(signal);
        return query.message_id === "u1" ? preview1.promise : preview2.promise;
      }),
      executeRewind,
    });

    const onRewound = vi.fn();
    const onClose = vi.fn();

    const { rerender } = renderWithProviders(
      <RewindConfirmDialog
        address="t1"
        client={client}
        messageId="u1"
        onClose={onClose}
        onRewound={onRewound}
        open
        promptText="First prompt"
        simple
      />,
      { simple: true },
    );

    await waitFor(() => expect(previewSignals.length).toBe(1));

    // Switch target message before preview 1 resolves -> aborts preview 1
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <InterfaceContext.Provider
          value={
            {
              simple: true,
              completed: vi.fn(),
            } as unknown as ContextType<typeof InterfaceContext>
          }
        >
          <RewindConfirmDialog
            address="t1"
            client={client}
            messageId="u2"
            onClose={onClose}
            onRewound={onRewound}
            open
            promptText="Second prompt to restore"
            simple
          />
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(previewSignals.length).toBe(2));
    expect(previewSignals[0]!.aborted).toBe(true);

    // Late resolution of stale preview 1 must be discarded
    await act(async () => {
      preview1.resolve({
        checkpoint_id: "cp-1",
        message_id: "u1",
        affected_files: 99,
        lines_added: 999,
        lines_removed: 888,
        files: ["stale.ts"],
      });
      preview2.resolve({
        checkpoint_id: "cp-2",
        message_id: "u2",
        affected_files: 3,
        lines_added: 12,
        lines_removed: 4,
        files: ["src/cache.ts", "src/index.ts", "src/types.ts"],
      });
    });

    const stats = await screen.findByTestId("herdr-rewind-diff-stats");
    expect(stats.textContent).toContain("+12");
    expect(stats.textContent).toContain("−4");
    expect(stats.className).toContain("tabular-nums");
    expect(screen.queryByText("stale.ts")).toBeNull();

    // Everyday mode zero-jargon verification
    const dialogText =
      screen.getByTestId("herdr-rewind-dialog").textContent ?? "";
    expect(dialogText).toMatch(/undo snapshot/i);
    expect(dialogText).not.toMatch(
      /\bgit\b|shadow repo|alternates|herdr-core/i,
    );

    // Select "Files only" (code) mode
    fireEvent.click(screen.getByTestId("herdr-rewind-mode-code"));
    expect(
      screen.getByTestId("herdr-rewind-mode-code").getAttribute("aria-pressed"),
    ).toBe("true");

    // First click fails: preserves dialog state & sanitizes raw backend error in Everyday mode!
    const confirmBtn = screen.getByTestId("herdr-rewind-confirm-btn");
    expect(confirmBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(confirmBtn);
    const errEl = await screen.findByTestId("herdr-rewind-execute-error");
    expect(errEl.textContent).not.toMatch(/git|shadow|alternates/i);
    expect(onClose).not.toHaveBeenCalled();

    // Second click succeeds and passes promptText for composer draft refill
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(onRewound).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "code",
          undo_checkpoint_id: "undo-99",
        }),
        "Second prompt to restore",
      ),
    );
    expect(executeRewind).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: "t1",
        message_id: "u2",
        mode: "code",
      }),
      expect.any(AbortSignal),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("wires Rewind & Branch actions inside TerminalLightView and refills composer draft + displays jump button", async () => {
    const branchResult: HerdrCoreBranchResponse = {
      branch_id: "br-1",
      source_address: "t1",
      new_address: "t-branched",
      message_id: "u1",
      mode: "before",
      seed_item_count: 1,
      created_at: "2026-12-26T02:05:00Z",
    };

    const client = createMockClient({
      getConversation: vi.fn().mockResolvedValue(sampleV2Page()),
      listRewindPoints: vi.fn().mockResolvedValue({
        address: "t1",
        points: [
          {
            id: "cp-u1",
            address: "t1",
            message_id: "u1",
            commit_oid: "aaa",
            tree_oid: "bbb",
            repo_root: "/workspace/demo",
            created_at: "2026-12-26T01:00:00Z",
            captured_file_count: 2,
          },
        ],
      }),
      previewRewind: vi.fn().mockResolvedValue({
        checkpoint_id: "cp-u1",
        message_id: "u1",
        affected_files: 2,
        lines_added: 5,
        lines_removed: 2,
        files: ["a.ts", "b.ts"],
      }),
      executeRewind: vi.fn().mockResolvedValue({
        address: "t1",
        message_id: "u1",
        mode: "both",
        undo_checkpoint_id: "undo-1",
        affected_files: 2,
        lines_added: 5,
        lines_removed: 2,
        conversation_cut: true,
        code_restored: true,
        rewound_at: "2026-12-26T02:01:00Z",
      }),
      branchSession: vi.fn().mockResolvedValue(branchResult),
    });

    const onDraftChange = vi.fn();
    const onJumpToTerminal = vi.fn();

    renderWithProviders(
      <TerminalLightView
        canWrite
        client={client}
        draft=""
        onDraftChange={onDraftChange}
        onJumpToTerminal={onJumpToTerminal}
        onRefreshList={vi.fn()}
        onToggleWrite={vi.fn()}
        status={makeStatus()}
        terminal={sampleTerminal({ address: "t1", cwd: "/workspace/demo" })}
      />,
      { simple: true },
    );

    // Wait for v2 timeline + rewind points to populate turn actions
    const rewindBtn = await screen.findByTestId("herdr-turn-rewind-u1");
    const branchBtn = screen.getByTestId("herdr-turn-branch-u1");

    // Rewind flow refills composer draft with rewound prompt
    fireEvent.click(rewindBtn);
    const confirmRewind = await screen.findByTestId("herdr-rewind-confirm-btn");
    fireEvent.click(confirmRewind);
    await waitFor(() =>
      expect(onDraftChange).toHaveBeenCalledWith("Refactor the cache layer"),
    );

    // Branch flow supports before/after and displays 1-click jump button
    fireEvent.click(branchBtn);
    const beforeOption = await screen.findByTestId("herdr-branch-mode-before");
    fireEvent.click(beforeOption);
    const confirmBranch = screen.getByTestId("herdr-branch-confirm-btn");
    expect(confirmBranch.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(confirmBranch);

    const jumpBtn = await screen.findByTestId("herdr-branch-jump-btn");
    fireEvent.click(jumpBtn);
    expect(onJumpToTerminal).toHaveBeenCalledWith("t-branched");
  });

  it("closes BranchSessionDialog cleanly on Escape without leaking to outer window", () => {
    const onClose = vi.fn();
    renderWithProviders(
      <BranchSessionDialog
        address="t1"
        client={createMockClient()}
        messageId="u1"
        onBranched={vi.fn()}
        onClose={onClose}
        open
        promptText="Explore alternative"
        simple
      />,
      { simple: true },
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 3A A3A.3: Cross-Session Full-Text Search & XSS Safety", () => {
  it("tokenizes snippets purely as React text with zero HTML injection for script/img XSS payloads", () => {
    const xssSnippet =
      'before <script>alert(1)</script> and <img src=x onerror="alert(2)"> cache hit';
    const segments = splitHighlightedSnippet(xssSnippet, "script alert cache");
    const reconstructed = segments.map((s) => s.text).join("");
    expect(reconstructed).toBe(xssSnippet);
    expect(
      segments.some((s) => s.match && s.text.toLowerCase() === "script"),
    ).toBe(true);
    expect(
      segments.some((s) => s.match && s.text.toLowerCase() === "cache"),
    ).toBe(true);
  });

  it("debounces 250ms, discards stale responses via AbortController/epoch, clears on computerId switch, navigates via keyboard, and renders XSS snippets safely", async () => {
    const req1 = deferred<HerdrCoreSearchResponse>();
    const req2 = deferred<HerdrCoreSearchResponse>();
    const signals: AbortSignal[] = [];

    const searchSessions = vi.fn(
      (query: { q: string }, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return query.q === "ca" ? req1.promise : req2.promise;
      },
    );

    const t1 = sampleTerminal({ address: "t1", name: "alpha" });
    const t2 = sampleTerminal({ address: "t2", name: "beta" });

    const makeClientFor = (computerId: string): HerdrCoreClient =>
      createMockClient({
        computerId,
        getStatus: vi.fn().mockResolvedValue(makeStatus()),
        listTerminals: vi.fn().mockResolvedValue({
          terminals: [t1, t2],
          machines: [],
        }),
        searchSessions,
        listArchive: vi.fn().mockResolvedValue({
          entries: [
            sampleArchiveEntry({ id: "arch-hit", title: "Archived Hit" }),
          ],
        }),
        getArchiveConversation: vi.fn().mockResolvedValue(sampleV2Page()),
      });

    const clientA = makeClientFor("comp-A");
    const clientB = makeClientFor("comp-B");

    const { rerender, container } = renderWithProviders(
      <HerdrCoreWorkbench client={clientA} computerId="comp-A" />,
      { simple: true },
    );

    await screen.findAllByText("alpha");
    const searchInput = screen.getByRole("searchbox");

    // Activate fake timers AFTER mount so React Query settles normally
    vi.useFakeTimers();

    fireEvent.change(searchInput, { target: { value: "ca" } });
    // Before 250ms debounce fires -> 0 requests
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(searchSessions).not.toHaveBeenCalled();

    // At 250ms -> first search fires
    await act(async () => {
      vi.advanceTimersByTime(110);
    });
    expect(searchSessions).toHaveBeenCalledTimes(1);
    expect(signals.length).toBe(1);

    // Typing more aborts req1 and schedules req2 after 250ms
    fireEvent.change(searchInput, { target: { value: "cache" } });
    expect(signals[0]!.aborted).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(260);
    });
    expect(searchSessions).toHaveBeenCalledTimes(2);

    vi.useRealTimers();

    // Resolve stale req1 and fresh req2 with XSS payload
    await act(async () => {
      req1.resolve({
        query: "ca",
        hits: [
          {
            session_key: "stale",
            address: "t1",
            title: "STALE RESULT",
            snippet: "stale ca snippet",
            score: 10,
          },
        ],
      });
      req2.resolve({
        query: "cache",
        hits: [
          {
            session_key: "live:t2",
            address: "t2",
            title: "Live Beta",
            snippet:
              '<script>alert("xss")</script> cache <img onerror="alert(1)">',
            score: 100,
          },
          {
            session_key: "archive:arch-hit",
            archive_id: "arch-hit",
            title: "Archived Hit",
            snippet: "archived cache summary",
            score: 80,
          },
        ],
      });
    });

    await screen.findByTestId("herdr-search-hit-0");
    expect(screen.queryByText("STALE RESULT")).toBeNull();

    // Verify 0 injected <script> or <img> elements from XSS snippet!
    const resultsRegion = screen.getByTestId(
      "herdr-cross-session-search-results",
    );
    expect(resultsRegion.querySelector("script")).toBeNull();
    expect(resultsRegion.querySelector("img")).toBeNull();
    expect(resultsRegion.textContent).toContain(
      '<script>alert("xss")</script>',
    );
    expect(resultsRegion.querySelector("mark")?.textContent).toBe("cache");

    // Keyboard navigation: ArrowDown selects archive hit (index 1), Enter opens Archive drawer
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await screen.findByTestId("herdr-archive-drawer");

    // Close drawer via Escape
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("herdr-archive-drawer")).toBeNull(),
    );

    // Switch computerId -> clears previous search results immediately
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <InterfaceContext.Provider
          value={
            {
              simple: true,
              completed: vi.fn(),
            } as unknown as ContextType<typeof InterfaceContext>
          }
        >
          <HerdrCoreWorkbench client={clientB} computerId="comp-B" />
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.queryByTestId("herdr-search-hit-0")).toBeNull(),
    );
    expect(container.querySelector("script")).toBeNull();
  });
});

describe("Wave 3A A3A.4: Mute, Pin, Sleeping Badges & Optional Sleep Settings", () => {
  it("tracks muted, pinned, sleeping, and permission_mode in areTerminalPaneFieldsEqual and SSE normalization/events", () => {
    const base = sampleTerminal({
      address: "t1",
      muted: false,
      pinned: false,
      sleeping: false,
      permission_mode: "ask",
    });

    expect(areTerminalPaneFieldsEqual(base, { ...base })).toBe(true);
    expect(areTerminalPaneFieldsEqual(base, { ...base, muted: true })).toBe(
      false,
    );
    expect(areTerminalPaneFieldsEqual(base, { ...base, pinned: true })).toBe(
      false,
    );
    expect(areTerminalPaneFieldsEqual(base, { ...base, sleeping: true })).toBe(
      false,
    );
    expect(
      areTerminalPaneFieldsEqual(base, { ...base, permission_mode: "auto" }),
    ).toBe(false);

    const normalized = normalizeHerdrCoreTerminal({
      ...base,
      muted: true,
      pinned: true,
      sleeping: true,
      permission_mode: "bypass",
    });
    expect(normalized?.muted).toBe(true);
    expect(normalized?.pinned).toBe(true);
    expect(normalized?.sleeping).toBe(true);
    expect(normalized?.permission_mode).toBe("bypass");

    const eventApplied = applyHerdrCoreEvent(
      { terminals: [base], machines: [] },
      {
        seq: 5,
        terminal: "t1",
        type: "sleep",
        data: {
          sleeping: true,
          muted: true,
          pinned: true,
          permission_mode: "auto",
        },
      },
      { includeFinished: false },
    );
    const updated = eventApplied.next?.terminals[0];
    expect(updated?.sleeping).toBe(true);
    expect(updated?.muted).toBe(true);
    expect(updated?.pinned).toBe(true);
    expect(updated?.permission_mode).toBe("auto");

    // Static SleepingPaneBadge has zero pulsing/breathing classes
    const { container } = render(<SleepingPaneBadge />);
    const badge = screen.getByTestId("herdr-sleeping-badge");
    expect(badge.textContent).toMatch(/Sleeping/i);
    expect(container.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );
  });

  it("sorts pinned panes cleanly above unpinned panes while preserving group order", () => {
    const a = { terminal: sampleTerminal({ address: "t1", pinned: false }) };
    const b = { terminal: sampleTerminal({ address: "t2", pinned: true }) };
    const c = { terminal: sampleTerminal({ address: "t3", pinned: false }) };
    const d = { terminal: sampleTerminal({ address: "t4", pinned: true }) };

    const sorted = sortNodesPinnedFirst([a, b, c, d]);
    expect(sorted.map((n) => n.terminal.address)).toEqual([
      "t2",
      "t4",
      "t1",
      "t3",
    ]);
  });

  it("performs optimistic Mute & Pin updates and rolls back cleanly on error", async () => {
    const muteDeferred = rejectableDeferred<HerdrCoreMutesPinsResponse>();
    const pinDeferred = deferred<HerdrCoreMutesPinsResponse>();

    const t1 = sampleTerminal({
      address: "t1",
      name: "first-pane",
      muted: false,
      pinned: false,
      sleeping: true,
    });
    const t2 = sampleTerminal({
      address: "t2",
      name: "second-pane",
      muted: false,
      pinned: false,
    });

    const client = createMockClient({
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [t1, t2],
        machines: [],
      }),
      updateMutes: vi.fn(() => muteDeferred.promise),
      updatePins: vi.fn(() => pinDeferred.promise),
    });

    renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-mp" />,
      { simple: true },
    );

    await screen.findAllByText("first-pane");
    expect(
      screen.getAllByTestId("herdr-sleeping-badge").length,
    ).toBeGreaterThan(0);

    // Pin t2 -> optimistically moves above t1
    const pinT2Btn = screen.getByTestId("herdr-sidebar-pin-t2");
    expect(pinT2Btn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(pinT2Btn);
    await waitFor(() =>
      expect(
        screen.getByTestId("herdr-sidebar-pin-t2").getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    // Confirm pin succeeds
    await act(async () => {
      pinDeferred.resolve({
        muted_panes: [],
        muted_workspaces: [],
        pinned_panes: ["t2"],
        updated_at: "2026-12-26T02:10:00Z",
      });
    });

    // Mute t1 -> optimistically pressed, then fails -> rolls back & shows sanitized Everyday error
    const muteT1Btn = screen.getByTestId("herdr-sidebar-mute-t1");
    expect(muteT1Btn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(muteT1Btn);
    await waitFor(() =>
      expect(
        screen
          .getByTestId("herdr-sidebar-mute-t1")
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    await act(async () => {
      muteDeferred.reject(new Error("herdr-core daemon RPC mutes_set failed"));
    });

    await waitFor(() =>
      expect(
        screen
          .getByTestId("herdr-sidebar-mute-t1")
          .getAttribute("aria-pressed"),
      ).toBe("false"),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/herdr-core|daemon|RPC/i);
  });

  it("defaults Sleep Settings strictly to off, shows explicit off-by-default notice, saves cleanly, and enforces Everyday zero-jargon copy", async () => {
    const initialSettings: HerdrCoreSleepSettings = {
      auto_sleep_enabled: false,
      pty_emergency_archive_enabled: false,
      idle_timeout_seconds: 1800,
      rest_shell_timeout_seconds: 7200,
    };
    const updateSleepSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error("PTY daemon socket refused"))
      .mockResolvedValueOnce({
        auto_sleep_enabled: true,
        pty_emergency_archive_enabled: false,
        idle_timeout_seconds: 2700,
        rest_shell_timeout_seconds: 7200,
      } satisfies HerdrCoreSleepSettings);

    const client = createMockClient({
      getSleepSettings: vi.fn().mockResolvedValue(initialSettings),
      updateSleepSettings,
    });

    renderWithProviders(
      <SleepSettingsPanel client={client} onClose={vi.fn()} open simple />,
      { simple: true },
    );

    const autoToggle = await screen.findByTestId("herdr-sleep-auto-toggle");
    const emergencyToggle = screen.getByTestId("herdr-sleep-emergency-toggle");
    expect(autoToggle.getAttribute("aria-checked")).toBe("false");
    expect(emergencyToggle.getAttribute("aria-checked")).toBe("false");

    const notice = screen.getByTestId("herdr-sleep-off-by-default-notice");
    expect(notice.textContent).toMatch(/Off by default/i);

    // Everyday mode copy must contain zero technical jargon
    const panelText =
      screen.getByTestId("herdr-sleep-settings-panel").textContent ?? "";
    expect(panelText).not.toMatch(
      /\bPTY\b|OSC 7577|herdr-core|daemon|worktree/i,
    );

    // Toggle auto-sleep on and set 45 minutes
    fireEvent.click(autoToggle);
    expect(autoToggle.getAttribute("aria-checked")).toBe("true");
    const minutesInput = screen.getByTestId("herdr-sleep-idle-minutes");
    expect(minutesInput.className).toContain("tabular-nums");
    fireEvent.change(minutesInput, { target: { value: "45" } });

    const saveBtn = screen.getByTestId("herdr-sleep-save-btn");
    expect(saveBtn.getAttribute("data-voice-risk")).toBe("never");

    // First save fails -> sanitized Everyday error
    fireEvent.click(saveBtn);
    const saveErr = await screen.findByTestId("herdr-sleep-save-error");
    expect(saveErr.textContent).not.toMatch(/PTY|daemon|socket/i);

    // Second save succeeds
    fireEvent.click(saveBtn);
    await screen.findByTestId("herdr-sleep-saved-notice");
    expect(updateSleepSettings).toHaveBeenLastCalledWith(
      {
        auto_sleep_enabled: true,
        pty_emergency_archive_enabled: false,
        idle_timeout_seconds: 2700,
      },
      expect.any(AbortSignal),
    );
  });

  it("sanitizes raw errors in Everyday mode while preserving details in Engineering mode", () => {
    const raw = new Error("herdr-core PTY endpoint failed");
    expect(formatSafeUserError(raw, true, "Friendly fallback")).toBe(
      "Friendly fallback",
    );
    expect(formatSafeUserError(raw, false, "Friendly fallback")).toBe(
      "herdr-core PTY endpoint failed",
    );
  });
});

describe("Wave 3A: Strict 1:1 i18n key & placeholder parity", () => {
  function extractPlaceholders(source: unknown): string[] {
    const strings =
      typeof source === "string"
        ? [source]
        : source && typeof source === "object"
          ? Object.values(source as Record<string, string>)
          : [];
    const found = new Set<string>();
    for (const s of strings) {
      for (const match of s.matchAll(/\{(\w+)\}/gu)) {
        found.add(match[1]!);
      }
    }
    return [...found].sort();
  }

  it("maintains strict 1:1 key and interpolation-placeholder parity between herdr-core-ux.messages.ts and herdr-core-ux.zh-CN.json", () => {
    const enKeys = Object.keys(herdrCoreUxMessages).sort();
    const zhEntries = (
      zhCatalog as { readonly herdrCoreUx: Readonly<Record<string, unknown>> }
    ).herdrCoreUx;
    const zhKeys = Object.keys(zhEntries).sort();

    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enMsg =
        herdrCoreUxMessages[key as keyof typeof herdrCoreUxMessages];
      const zhVal = zhEntries[key];
      expect(
        extractPlaceholders(zhVal),
        `Placeholder mismatch for ${key}`,
      ).toEqual(extractPlaceholders(enMsg.source));
    }
  });
});

describe("Wave 3A Gate Round 2 Regressions (P0, P1-1..P1-3, P2-1..P2-4)", () => {
  it("[P0] classifies manual archive search hits carrying BOTH archive_id and address as archive entries and routes click/Enter to Archive drawer", async () => {
    const manualArchiveEntry = sampleArchiveEntry({
      id: "arch-manual",
      address: "t-closed-9",
      title: "Manual Archived Cache Session",
    });
    const searchSessions = vi.fn(
      async (): Promise<HerdrCoreSearchResponse> => ({
        query: "cache",
        hits: [
          {
            session_key: "archive:arch-manual",
            archive_id: "arch-manual",
            address: "t-closed-9",
            title: "Manual Archived Cache Session",
            snippet: "cache eviction note from archived session",
            score: 95,
          },
        ],
      }),
    );

    const client = createMockClient({
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [sampleTerminal({ address: "t1", name: "alpha" })],
        machines: [],
      }),
      searchSessions,
      listArchive: vi.fn().mockResolvedValue({
        entries: [manualArchiveEntry],
      }),
      getArchiveConversation: vi.fn().mockResolvedValue(sampleV2Page()),
    });

    renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-p0-arch" />,
      { simple: true },
    );

    await screen.findAllByText("alpha");
    const searchInput = screen.getByRole("searchbox");
    fireEvent.change(searchInput, { target: { value: "cache" } });

    const hitRow = await screen.findByTestId("herdr-search-hit-0");
    // Must render Archive/Past badge (NOT Live) even though hit.address is set!
    expect(hitRow.textContent).not.toMatch(/\bLive\b/i);
    expect(hitRow.textContent).toMatch(/Archive|Past/i);

    // Click routes to Archive drawer focused on arch-manual (not closed terminal t-closed-9)
    fireEvent.click(hitRow);
    await screen.findByTestId("herdr-archive-drawer");
    await screen.findByTestId("herdr-archive-entry-arch-manual");

    // Close drawer, then verify Enter routes identically
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("herdr-archive-drawer")).toBeNull(),
    );
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await screen.findByTestId("herdr-archive-drawer");
  });

  it("[P0] clears search filters and selects/attaches a body-only live terminal hit in both Workbench and directOpen Workspace modes", async () => {
    const tAlpha = sampleTerminal({ address: "t1", name: "alpha" });
    const tBeta = sampleTerminal({ address: "t2", name: "beta" });

    const makeBodySearchClient = (computerId: string) =>
      createMockClient({
        computerId,
        getStatus: vi.fn().mockResolvedValue(makeStatus()),
        listTerminals: vi.fn().mockResolvedValue({
          terminals: [tAlpha, tBeta],
          machines: [],
        }),
        getConversation: vi.fn().mockResolvedValue(sampleV2Page()),
        searchSessions: vi.fn(
          async (): Promise<HerdrCoreSearchResponse> => ({
            query: "cache",
            hits: [
              {
                session_key: "live:t2",
                address: "t2",
                title: "beta",
                snippet: "updated cache layer in beta body",
                score: 100,
              },
            ],
          }),
        ),
      });

    // 1. Workbench mode
    const wbClient = makeBodySearchClient("comp-p0-wb");
    const wbView = renderWithProviders(
      <HerdrCoreWorkbench client={wbClient} computerId="comp-p0-wb" />,
      { simple: true },
    );
    await screen.findAllByText("alpha");
    const wbSearch = screen.getByRole<HTMLInputElement>("searchbox");
    fireEvent.change(wbSearch, { target: { value: "cache" } });

    const wbHit = await screen.findByTestId("herdr-search-hit-0");
    expect(wbHit.textContent).toMatch(/beta/i);
    fireEvent.click(wbHit);

    await waitFor(() => expect(wbSearch.value).toBe(""));
    await waitFor(() =>
      expect(wbClient.getConversation).toHaveBeenCalledWith(
        expect.objectContaining({ address: "t2" }),
        expect.any(AbortSignal),
      ),
    );
    wbView.unmount();

    // 2. directOpen Workspace mode
    const wsClient = makeBodySearchClient("comp-p0-ws");
    renderWithProviders(
      <HerdrCoreWorkbench
        client={wsClient}
        computerId="comp-p0-ws"
        directOpen
      />,
      { simple: true },
    );

    const toolbar = await screen.findByTestId("terminal-workspace-toolbar");
    const toggleListBtn = toolbar.querySelector("button")!;
    fireEvent.click(toggleListBtn);
    await screen.findByTestId("terminal-workspace-list-panel");

    const wsSearch = screen.getByRole<HTMLInputElement>("searchbox");
    fireEvent.change(wsSearch, { target: { value: "cache" } });

    const wsHit = await screen.findByTestId("herdr-search-hit-0");
    fireEvent.click(wsHit);

    await waitFor(() =>
      expect(
        screen.getByTestId("terminal-workspace-tabs").textContent,
      ).toContain("beta"),
    );
    expect(screen.queryByTestId("terminal-workspace-list-panel")).toBeNull();
  });

  it("[P1-1] restores focus to trigger element under conditional unmount across all 4 dialogs/drawers and preserves explicit focus moves", async () => {
    const client = createMockClient({
      listArchive: vi.fn().mockResolvedValue({ entries: [] }),
      previewRewind: vi.fn().mockResolvedValue({
        checkpoint_id: "cp-1",
        message_id: "u1",
        affected_files: 1,
        lines_added: 1,
        lines_removed: 0,
        files: ["a.ts"],
      }),
      getSleepSettings: vi.fn().mockResolvedValue({
        auto_sleep_enabled: false,
        pty_emergency_archive_enabled: false,
        idle_timeout_seconds: 1800,
        rest_shell_timeout_seconds: 3600,
      }),
    });

    type ModalKind = "archive" | "rewind" | "branch" | "sleep";

    function Harness({
      kind,
      moveFocusToComposerOnClose = false,
    }: {
      readonly kind: ModalKind;
      readonly moveFocusToComposerOnClose?: boolean;
    }) {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      const composerRef = useRef<HTMLInputElement>(null);

      const handleClose = () => {
        if (moveFocusToComposerOnClose) {
          composerRef.current?.focus();
        }
        setOpen(false);
      };

      return (
        <div>
          <button
            ref={triggerRef}
            data-testid={`trigger-${kind}`}
            onClick={() => setOpen(true)}
            type="button"
          >
            Open {kind}
          </button>
          <input
            ref={composerRef}
            aria-label="composer"
            data-testid={`composer-${kind}`}
            type="text"
          />
          {open && kind === "archive" ? (
            <ArchiveSessionsDrawer
              client={client}
              onClose={handleClose}
              onReopened={vi.fn()}
              open
              simple
              triggerEl={triggerRef.current}
            />
          ) : null}
          {open && kind === "rewind" ? (
            <RewindConfirmDialog
              address="t1"
              client={client}
              messageId="u1"
              onClose={handleClose}
              onRewound={vi.fn()}
              open
              promptText="hi"
              simple
              triggerEl={triggerRef.current}
            />
          ) : null}
          {open && kind === "branch" ? (
            <BranchSessionDialog
              address="t1"
              client={client}
              messageId="u1"
              onBranched={vi.fn()}
              onClose={handleClose}
              open
              promptText="hi"
              simple
              triggerEl={triggerRef.current}
            />
          ) : null}
          {open && kind === "sleep" ? (
            <SleepSettingsPanel
              client={client}
              onClose={handleClose}
              open
              simple
              triggerEl={triggerRef.current}
            />
          ) : null}
        </div>
      );
    }

    for (const kind of ["archive", "rewind", "branch", "sleep"] as const) {
      const view = renderWithProviders(<Harness kind={kind} />, {
        simple: true,
      });
      const trigger = screen.getByTestId(`trigger-${kind}`);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      fireEvent.click(trigger);
      // Dialog mounts and moves focus inside dialog
      await waitFor(() => expect(document.activeElement).not.toBe(trigger));

      // Closing conditionally unmounts dialog -> microtask restores focus to trigger
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      view.unmount();
    }

    // Explicit focus move (e.g. focusing composer after Rewind) must NOT be stolen back
    const explicitView = renderWithProviders(
      <Harness kind="rewind" moveFocusToComposerOnClose />,
      { simple: true },
    );
    const trigger = screen.getByTestId("trigger-rewind");
    const composer = screen.getByTestId("composer-rewind");
    trigger.focus();
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).not.toBe(trigger));

    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(composer);
    explicitView.unmount();
  });

  it("[P1-2] gates Rewind confirm during previewLoading and previewError for both/code while allowing conversation-only and Retry preview", async () => {
    const firstPreview = rejectableDeferred<HerdrCoreRewindPreviewResponse>();
    const previewRewind = vi
      .fn()
      .mockImplementationOnce(() => firstPreview.promise)
      .mockResolvedValueOnce({
        checkpoint_id: "cp-retry",
        message_id: "u1",
        affected_files: 2,
        lines_added: 7,
        lines_removed: 3,
        files: ["src/a.ts", "src/b.ts"],
      });

    const client = createMockClient({ previewRewind });

    renderWithProviders(
      <RewindConfirmDialog
        address="t1"
        client={client}
        messageId="u1"
        onClose={vi.fn()}
        onRewound={vi.fn()}
        open
        promptText="Retry test"
        simple
      />,
      { simple: true },
    );

    const confirmBtn = screen.getByTestId<HTMLButtonElement>(
      "herdr-rewind-confirm-btn",
    );
    // Disabled while preview is loading
    await waitFor(() => expect(confirmBtn.disabled).toBe(true));

    // Preview fails -> still disabled for "both" and "code"
    await act(async () => {
      firstPreview.reject(new Error("shadow repo unavailable"));
    });
    const retryBtn = await screen.findByTestId("herdr-rewind-preview-retry");
    // Read-only retry must omit data-voice-risk="never"
    expect(retryBtn.getAttribute("data-voice-risk")).toBeNull();
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("herdr-rewind-mode-code"));
    expect(confirmBtn.disabled).toBe(true);

    // Switching to conversation-only allows rewinding even without code preview
    fireEvent.click(screen.getByTestId("herdr-rewind-mode-conversation"));
    expect(confirmBtn.disabled).toBe(false);

    // Back to "both" -> disabled again until Retry succeeds
    fireEvent.click(screen.getByTestId("herdr-rewind-mode-both"));
    expect(confirmBtn.disabled).toBe(true);

    // Clicking Retry refetches preview and re-enables "both"
    fireEvent.click(retryBtn);
    const stats = await screen.findByTestId("herdr-rewind-diff-stats");
    expect(stats.textContent).toContain("+7");
    expect(stats.textContent).toContain("−3");
    expect(confirmBtn.disabled).toBe(false);
    expect(previewRewind).toHaveBeenCalledTimes(2);
  });

  it("[P1-2] disables Sleep Settings Save on GET error and reloads real host settings via read-only Retry", async () => {
    const getSleepSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error("daemon sleep RPC timeout"))
      .mockResolvedValueOnce({
        auto_sleep_enabled: true,
        pty_emergency_archive_enabled: false,
        idle_timeout_seconds: 900,
        rest_shell_timeout_seconds: 3600,
      } satisfies HerdrCoreSleepSettings);
    const updateSleepSettings = vi.fn();

    const client = createMockClient({
      getSleepSettings,
      updateSleepSettings,
    });

    renderWithProviders(
      <SleepSettingsPanel client={client} onClose={vi.fn()} open simple />,
      { simple: true },
    );

    const errBanner = await screen.findByTestId("herdr-sleep-load-error");
    expect(errBanner.textContent).not.toMatch(/daemon|RPC/i);

    const saveBtn = screen.getByTestId<HTMLButtonElement>(
      "herdr-sleep-save-btn",
    );
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(saveBtn);
    expect(updateSleepSettings).not.toHaveBeenCalled();

    const retryBtn = screen.getByTestId("herdr-sleep-load-retry");
    // Read-only retry must omit data-voice-risk="never"
    expect(retryBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(
        screen
          .getByTestId("herdr-sleep-auto-toggle")
          .getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(saveBtn.disabled).toBe(false);
    expect(getSleepSettings).toHaveBeenCalledTimes(2);
  });

  it("[P1-3] renders actionNotice and actionError banners in directOpen TerminalWorkspace mode", async () => {
    const t1 = sampleTerminal({ address: "t1", name: "direct-pane" });
    const createArchive = vi
      .fn()
      .mockRejectedValueOnce(new Error("herdr-core archive failed"))
      .mockResolvedValueOnce({
        entry: sampleArchiveEntry({ id: "arch-direct", address: "t1" }),
      });

    const client = createMockClient({
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [t1],
        machines: [],
      }),
      createArchive,
    });

    renderWithProviders(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-direct"
        directOpen
      />,
      { simple: true },
    );

    const toolbar = await screen.findByTestId("terminal-workspace-toolbar");
    fireEvent.click(toolbar.querySelector("button")!);
    const archiveBtn = await screen.findByTestId("herdr-sidebar-archive-t1");

    // 1. Archive failure -> actionError visible in directOpen mode
    fireEvent.click(archiveBtn);
    const errBanner = await screen.findByTestId("herdr-action-error");
    expect(errBanner.textContent).not.toMatch(/herdr-core/i);

    // 2. Archive success -> actionNotice visible in directOpen mode
    fireEvent.click(archiveBtn);
    await screen.findByTestId("herdr-action-notice");
  });

  it("[P1-3] performs surgical rollback on Mute and Pin failures without clobbering concurrent SSE updates", async () => {
    const muteDeferred = rejectableDeferred<HerdrCoreMutesPinsResponse>();
    const pinDeferred = rejectableDeferred<HerdrCoreMutesPinsResponse>();

    const t1 = sampleTerminal({
      address: "t1",
      name: "pane-one",
      muted: false,
      pinned: false,
    });
    const t2 = sampleTerminal({
      address: "t2",
      name: "pane-two",
      muted: false,
      pinned: false,
      sleeping: false,
    });

    const client = createMockClient({
      computerId: "comp-sse-rb",
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [t1, t2],
        machines: [],
      }),
      updateMutes: vi.fn(() => muteDeferred.promise),
      updatePins: vi.fn(() => pinDeferred.promise),
    });

    const { queryClient } = renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-sse-rb" />,
      { simple: true },
    );

    await screen.findAllByText("pane-one");
    const terminalsKey = [
      "herdr-core",
      "terminals",
      "comp-sse-rb",
      "teamhub_relay",
      false,
    ];

    // 1. Trigger Mute on t1 -> optimistic muted: true
    fireEvent.click(screen.getByTestId("herdr-sidebar-mute-t1"));
    await waitFor(() =>
      expect(
        screen
          .getByTestId("herdr-sidebar-mute-t1")
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    // Concurrent SSE update arrives while PUT /mutes is in-flight:
    // t2 transitions to sleeping: true, and a brand-new pane t3 is added!
    act(() => {
      queryClient.setQueryData<HerdrCoreTerminalsResponse>(
        terminalsKey,
        (curr) => ({
          machines: curr?.machines ?? [],
          terminals: [
            ...(curr?.terminals ?? []).map((item) =>
              item.address === "t2" ? { ...item, sleeping: true } : item,
            ),
            sampleTerminal({ address: "t3", name: "gamma-sse" }),
          ],
        }),
      );
    });
    await screen.findByText("gamma-sse");

    // Reject PUT /mutes -> rolls back ONLY t1.muted, keeping t2.sleeping & t3!
    await act(async () => {
      muteDeferred.reject(new Error("mute failed"));
    });
    await waitFor(() =>
      expect(
        screen
          .getByTestId("herdr-sidebar-mute-t1")
          .getAttribute("aria-pressed"),
      ).toBe("false"),
    );
    expect(screen.getByText("gamma-sse")).toBeTruthy();
    const afterMuteCache =
      queryClient.getQueryData<HerdrCoreTerminalsResponse>(terminalsKey);
    expect(
      afterMuteCache?.terminals.find((t) => t.address === "t2")?.sleeping,
    ).toBe(true);
    expect(
      afterMuteCache?.terminals.find((t) => t.address === "t3")?.name,
    ).toBe("gamma-sse");

    // 2. Trigger Pin on t1 -> optimistic pinned: true
    fireEvent.click(screen.getByTestId("herdr-sidebar-pin-t1"));
    await waitFor(() =>
      expect(
        screen.getByTestId("herdr-sidebar-pin-t1").getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    // Concurrent SSE update arrives while PUT /pins is in-flight:
    // t2 becomes muted: true, and t4 is added!
    act(() => {
      queryClient.setQueryData<HerdrCoreTerminalsResponse>(
        terminalsKey,
        (curr) => ({
          machines: curr?.machines ?? [],
          terminals: [
            ...(curr?.terminals ?? []).map((item) =>
              item.address === "t2" ? { ...item, muted: true } : item,
            ),
            sampleTerminal({ address: "t4", name: "delta-sse" }),
          ],
        }),
      );
    });
    await screen.findByText("delta-sse");

    // Reject PUT /pins -> rolls back ONLY t1.pinned, keeping t2.muted & t4!
    await act(async () => {
      pinDeferred.reject(new Error("pin failed"));
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("herdr-sidebar-pin-t1").getAttribute("aria-pressed"),
      ).toBe("false"),
    );
    const afterPinCache =
      queryClient.getQueryData<HerdrCoreTerminalsResponse>(terminalsKey);
    expect(
      afterPinCache?.terminals.find((t) => t.address === "t2")?.muted,
    ).toBe(true);
    expect(afterPinCache?.terminals.find((t) => t.address === "t4")?.name).toBe(
      "delta-sse",
    );
  });

  it("[P2-1] shows ArchiveSessionsDrawer loading placeholder for initialEntryId while listLoading and aborts reopen on computerId change", async () => {
    const listDef = deferred<HerdrCoreArchiveListResponse>();
    const reopenDef = rejectableDeferred<HerdrCoreArchiveReopenResponse>();
    const reopenSignals: AbortSignal[] = [];

    const clientA = createMockClient({
      computerId: "comp-p2-a",
      listArchive: vi.fn(() => listDef.promise),
      getArchiveConversation: vi.fn().mockResolvedValue(sampleV2Page()),
      reopenArchive: vi.fn((_body, signal) => {
        if (signal) reopenSignals.push(signal);
        return reopenDef.promise;
      }),
    });
    const clientB = createMockClient({
      computerId: "comp-p2-b",
      listArchive: vi.fn().mockResolvedValue({ entries: [] }),
    });

    const { rerender } = renderWithProviders(
      <ArchiveSessionsDrawer
        client={clientA}
        initialEntryId="arch-init"
        onClose={vi.fn()}
        onReopened={vi.fn()}
        open
        simple
      />,
      { simple: true },
    );

    // Calm loading spinner shown instead of empty-selection hint while initialEntryId is loading
    await screen.findByTestId("herdr-archive-preview-loading");

    await act(async () => {
      listDef.resolve({
        entries: [
          sampleArchiveEntry({ id: "arch-init", title: "Initial Entry" }),
        ],
      });
    });

    const reopenBtn = await screen.findByTestId("herdr-archive-reopen-btn");
    fireEvent.click(reopenBtn);
    await waitFor(() => expect(reopenSignals.length).toBe(1));
    expect(reopenSignals[0]!.aborted).toBe(false);

    // Switching computerId aborts in-flight reopen immediately
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <InterfaceContext.Provider
          value={
            {
              simple: true,
              completed: vi.fn(),
            } as unknown as ContextType<typeof InterfaceContext>
          }
        >
          <ArchiveSessionsDrawer
            client={clientB}
            onClose={vi.fn()}
            onReopened={vi.fn()}
            open
            simple
          />
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(reopenSignals[0]!.aborted).toBe(true));
  });

  it("[P2-2] attaches newly branched terminal via pendingAttachAddress in TerminalWorkspace once refreshed terminals include it", async () => {
    const t1 = sampleTerminal({
      address: "t1",
      name: "source-pane",
      cwd: "/workspace/demo",
    });
    const tBranched = sampleTerminal({
      address: "t-branch-new",
      name: "branched-pane",
      cwd: "/workspace/demo",
    });

    let includeBranched = false;
    const listTerminals = vi.fn(async () => ({
      terminals: includeBranched ? [t1, tBranched] : [t1],
      machines: [],
    }));
    const branchSession = vi.fn(
      async (): Promise<HerdrCoreBranchResponse> => ({
        branch_id: "br-race",
        source_address: "t1",
        new_address: "t-branch-new",
        message_id: "u1",
        mode: "after",
        seed_item_count: 2,
        created_at: "2026-12-26T02:20:00Z",
      }),
    );

    const client = createMockClient({
      computerId: "comp-p2-branch",
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      listTerminals,
      getConversation: vi.fn().mockResolvedValue(sampleV2Page()),
      listRewindPoints: vi.fn().mockResolvedValue({
        address: "t1",
        points: [
          {
            id: "cp-u1",
            address: "t1",
            message_id: "u1",
            commit_oid: "aaa",
            tree_oid: "bbb",
            repo_root: "/workspace/demo",
            created_at: "2026-12-26T01:00:00Z",
            captured_file_count: 1,
          },
        ],
      }),
      branchSession,
    });

    renderWithProviders(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-p2-branch"
        directOpen
        initialAddress="t1"
      />,
      { simple: true },
    );

    // Wait for t1 tab to attach, then switch pane to Conversation view
    await waitFor(() =>
      expect(
        screen.getByTestId("terminal-workspace-tabs").textContent,
      ).toContain("source-pane"),
    );
    const conversationToggle = await screen.findByRole("button", {
      name: /Conversation|Transcript/i,
    });
    fireEvent.click(conversationToggle);

    // Wait for t1's light view + branch action button
    const branchBtn = await screen.findByTestId("herdr-turn-branch-u1");
    fireEvent.click(branchBtn);
    const confirmBranch = await screen.findByTestId("herdr-branch-confirm-btn");
    fireEvent.click(confirmBranch);

    const jumpBtn = await screen.findByTestId("herdr-branch-jump-btn");
    // Backend listTerminals still didn't have t-branch-new until the jump triggers refresh()
    includeBranched = true;
    fireEvent.click(jumpBtn);

    // pendingAttachAddress attaches t-branch-new as soon as refreshed terminals arrive
    await waitFor(() =>
      expect(
        screen.getByTestId("terminal-workspace-tabs").textContent,
      ).toContain("branched-pane"),
    );
  });

  it("[P2-4] normalizes missing rest_shell_timeout_seconds fallback to 3600 matching B3 backend", async () => {
    const teamHubApi = {
      GET: vi.fn(async () => ({
        data: {
          auto_sleep_enabled: false,
          pty_emergency_archive_enabled: false,
          idle_timeout_seconds: 1800,
        },
      })),
    } as unknown as TeamHubApi;

    const relayClient = createHerdrCoreClient({
      computerId: "comp-p2-timeout",
      teamHubApi,
    });
    const settings = await relayClient.getSleepSettings?.();
    expect(settings?.rest_shell_timeout_seconds).toBe(3_600);
  });
});

it("drops old computer entries and confirmations before loading the next archive", async () => {
  const next = deferred<HerdrCoreArchiveListResponse>();
  const clientA = createMockClient({
    computerId: "first",
    listArchive: async () => ({
      entries: [sampleArchiveEntry({ id: "arc-a", title: "First" })],
    }),
    getArchiveConversation: async () => sampleV2Page(),
  });
  const clientB = createMockClient({
    computerId: "second",
    listArchive: () => next.promise,
    getArchiveConversation: vi.fn().mockResolvedValue(sampleV2Page()),
    deleteArchive: vi.fn(),
  });
  const drawer = (client: HerdrCoreClient) => (
    <ArchiveSessionsDrawer
      client={client}
      open
      simple
      onClose={vi.fn()}
      onReopened={vi.fn()}
    />
  );
  const { rerender } = render(drawer(clientA));
  fireEvent.click(await screen.findByTestId("herdr-archive-delete-arc-a"));
  expect(
    screen.getByTestId("herdr-archive-delete-confirm"),
  ).toBeInTheDocument();
  rerender(drawer(clientB));
  expect(screen.queryByTestId("herdr-archive-delete-confirm")).toBeNull();
  expect(screen.queryByTestId("herdr-archive-reopen-btn")).toBeNull();
  expect(clientB.getArchiveConversation).not.toHaveBeenCalled();
  await act(async () => next.resolve({ entries: [] }));
});

it("keeps a reload from invalidating the result of an in-flight reopen", async () => {
  const pending = deferred<HerdrCoreArchiveReopenResponse>();
  const onReopened = vi.fn();
  const client = createMockClient({
    listArchive: vi
      .fn()
      .mockResolvedValue({ entries: [sampleArchiveEntry({ id: "arc-a" })] }),
    getArchiveConversation: async () => sampleV2Page(),
    reopenArchive: () => pending.promise,
    deleteArchive: vi.fn(),
  });
  render(
    <ArchiveSessionsDrawer
      client={client}
      open
      simple
      onClose={vi.fn()}
      onReopened={onReopened}
    />,
  );
  fireEvent.click(await screen.findByTestId("herdr-archive-reopen-btn"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  expect(screen.getByTestId("herdr-archive-delete-arc-a")).toBeDisabled();
  const terminal = sampleTerminal({ address: "reopened" });
  await act(async () =>
    pending.resolve({ reopened_id: "arc-a", cwd: "/demo", terminal }),
  );
  expect(client.listArchive).toHaveBeenCalledTimes(1);
  expect(onReopened).toHaveBeenCalledWith(terminal);
});

it("rejects earlier archive items from another session", async () => {
  const client = createMockClient({
    listArchive: async () => ({
      entries: [sampleArchiveEntry({ id: "arc-a" })],
    }),
    getArchiveConversation: async ({ before }) =>
      before
        ? sampleV2Page({
            session_id: "foreign",
            start: 0,
            items: [
              { kind: "user", text: "Different transcript", id: "foreign" },
            ],
          })
        : sampleV2Page({ has_more: true }),
  });
  render(
    <ArchiveSessionsDrawer
      client={client}
      open
      simple
      onClose={vi.fn()}
      onReopened={vi.fn()}
    />,
  );
  const load = await screen.findByTestId("herdr-archive-load-earlier");
  await act(async () => {
    fireEvent.click(load);
  });
  expect(screen.queryByText("Different transcript")).toBeNull();
});

it("clears the previous hit while a new query is debouncing", async () => {
  const client = createMockClient({
    searchSessions: vi.fn().mockResolvedValue({
      query: "cache",
      hits: [
        {
          session_key: "pane:t1",
          address: "t1",
          title: "Cache",
          snippet: "cache",
          score: 1,
        },
      ],
    }),
  });
  const { result, rerender } = renderHook(
    (query: string) =>
      useCrossSessionSearch({ query, enabled: true, client, simple: true }),
    { initialProps: "cache" },
  );
  await waitFor(() => expect(result.current.hits).toHaveLength(1));
  rerender("orchard");
  expect(result.current.hits).toEqual([]);
});

it("does not substitute an unrelated entry for a removed archive search hit", async () => {
  const client = createMockClient({
    listArchive: async () => ({
      entries: [sampleArchiveEntry({ id: "other" })],
    }),
    getArchiveConversation: vi.fn().mockResolvedValue(sampleV2Page()),
  });
  render(
    <ArchiveSessionsDrawer
      initialEntryId="removed"
      client={client}
      open
      simple
      onClose={vi.fn()}
      onReopened={vi.fn()}
    />,
  );
  await screen.findByTestId("herdr-archive-entry-other");
  expect(screen.queryByTestId("herdr-archive-reopen-btn")).toBeNull();
  expect(client.getArchiveConversation).not.toHaveBeenCalled();
});
