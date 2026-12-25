// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InteractivePromptCard } from "@/features/herdr-core/alma-ux-lingerx/interactive-prompt-card";
import { TerminalConversation } from "@/features/herdr-core/terminal-conversation";
import type { HerdrCoreClient } from "@/features/herdr-core/api";
import type {
  HerdrCoreConversation,
  HerdrCoreTerminal,
} from "@/features/herdr-core/types";
import { DecisionCard } from "@/features/rooms/cards/decision-card";
import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";
import { AdaptiveMessageBody } from "@/features/rooms/chat/adaptive-message-body";
import { ComposerContextGauge } from "@/features/rooms/chat/composer-context-gauge";
import { roomContextTelemetryQueryKey } from "@/features/rooms/room-queries";
import { buildDerivedSettingsPlaces } from "@/features/search/command-palette-lingerx/derived-settings-places";
import { buildSearchPlaces } from "@/features/search/global-search-model";
import { SettingsLayout } from "@/features/settings/settings-page";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComposerTools } from "./mode-controls";
import { InterfaceContext, type useInterfaceMode } from "./workspace-context";

type WorkspaceContextValue = NonNullable<ReturnType<typeof useInterfaceMode>>;

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function makeModeValue(
  overrides: Partial<WorkspaceContextValue> = {},
): WorkspaceContextValue {
  return {
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    ComposerTools,
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: true,
    invitation: undefined,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    reason: undefined,
    request: undefined,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: false,
    ...overrides,
  };
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("Phase 1B: Everyday 3-group 8-item Settings & complete bilingual search", () => {
  it("renders exactly 3 groups / 8 Everyday items, removes return bar, and hits all 8 items in EN and ZH search", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();
    const choose = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/general"]}
          >
            <InterfaceContext value={makeModeValue({ choose, simple: true })}>
              <Routes>
                <Route
                  element={<SettingsLayout />}
                  path="/t/:tenantId/settings"
                >
                  <Route element={<p>General view</p>} path="general" />
                </Route>
              </Routes>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("simple-settings-return-bar")).toBeNull();
    expect(screen.queryByTestId("simple-settings-toggle-expert")).toBeNull();

    const nav = screen.getByTestId("everyday-settings-nav");
    const groups = nav.querySelectorAll("[data-settings-group]");
    expect(groups).toHaveLength(3);
    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(8);
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/t/tenant-northstar/settings/general",
      "/t/tenant-northstar/settings/shortcuts",
      "/t/tenant-northstar/settings/models",
      "/t/tenant-northstar/settings/voice",
      "/t/tenant-northstar/settings/my-rules",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/system",
      "/t/tenant-northstar/settings/about",
    ]);

    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });
    const englishQueries: Array<readonly [string, string]> = [
      ["voice", "Voice & Speech"],
      ["speech", "Voice & Speech"],
      ["rules", "My Rules"],
      ["privacy", "Privacy & Storage"],
      ["storage", "Privacy & Storage"],
      ["about", "About & Updates"],
      ["updates", "About & Updates"],
    ];
    for (const [query, expectedLabel] of englishQueries) {
      fireEvent.change(searchBox, { target: { value: query } });
      expect(screen.getByRole("link", { name: expectedLabel })).toBeVisible();
    }

    // Switch to Simplified Chinese and verify Chinese search queries hit every restored item.
    await setLanguage("zh-CN");
    const zhQueries: Array<readonly [string, string]> = [
      ["\u8bed\u97f3", "\u8bed\u97f3\u4e0e\u6717\u8bfb"],
      ["\u6717\u8bfb", "\u8bed\u97f3\u4e0e\u6717\u8bfb"],
      ["\u89c4\u5219", "\u6211\u7684\u89c4\u5219"],
      ["\u9690\u79c1", "\u9690\u79c1\u4e0e\u5b58\u50a8"],
      ["\u5b58\u50a8", "\u9690\u79c1\u4e0e\u5b58\u50a8"],
      ["\u5173\u4e8e", "\u5173\u4e8e\u4e0e\u66f4\u65b0"],
      ["\u66f4\u65b0", "\u5173\u4e8e\u4e0e\u66f4\u65b0"],
    ];
    for (const [query, expectedLabel] of zhQueries) {
      fireEvent.change(searchBox, { target: { value: query } });
      await waitFor(() => {
        expect(screen.getByRole("link", { name: expectedLabel })).toBeVisible();
      });
    }
  });

  it("indexes all 8 Everyday settings in Cmd+K derived places without leaking engineering sub-routes", () => {
    const existing = buildSearchPlaces("tenant-northstar");
    const derived = buildDerivedSettingsPlaces({
      existingPlaces: existing,
      isSimpleMode: true,
      tenantId: "tenant-northstar",
    });
    const combined = [...existing, ...derived];
    const paths = new Set(combined.map((p) => p.path));
    for (const seg of [
      "general",
      "shortcuts",
      "models",
      "voice",
      "my-rules",
      "channels",
      "system",
      "about",
    ]) {
      expect(paths.has(`/t/tenant-northstar/settings/${seg}`)).toBe(true);
    }
    expect(
      derived.some((p) => p.path.includes("/settings/system?tab=network")),
    ).toBe(false);
    expect(derived.some((p) => p.path.includes("/settings/mcp"))).toBe(false);
  });

  it("renders plain-language Privacy & Storage in Everyday Mode and keeps 5 engineering tabs in Engineering Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter
              initialEntries={["/t/tenant-northstar/settings/system"]}
            >
              <InterfaceContext value={makeModeValue({ simple: true })}>
                <Routes>
                  <Route
                    element={
                      <Suspense fallback={null}>
                        <SystemMonitorPage />
                      </Suspense>
                    }
                    path="/t/:tenantId/settings/system"
                  />
                </Routes>
              </InterfaceContext>
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("everyday-privacy-storage-page")).toBeVisible();
    expect(
      screen.getByTestId("everyday-privacy-airgap-switch"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("everyday-privacy-airlock-link")).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/privacy-router",
    );
    expect(screen.queryByRole("tab", { name: /Hardware/i })).toBeNull();
    unmount();

    // Engineering Mode keeps the full 5-tab telemetry cockpit intact.
    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter
              initialEntries={["/t/tenant-northstar/settings/system"]}
            >
              <InterfaceContext value={makeModeValue({ simple: false })}>
                <Routes>
                  <Route
                    element={
                      <Suspense fallback={null}>
                        <SystemMonitorPage />
                      </Suspense>
                    }
                    path="/t/:tenantId/settings/system"
                  />
                </Routes>
              </InterfaceContext>
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("everyday-privacy-storage-page")).toBeNull();
    expect(await screen.findByRole("tablist")).toBeVisible();
  });
});

describe("Phase 1B: Everyday conversation & interaction geek noise zero-out", () => {
  it("hides TurnChangesSummaryFooter in Everyday Mode and keeps it in Engineering Mode", () => {
    const conversation: HerdrCoreConversation = {
      agent: "codex",
      entries: [
        { id: "u1", kind: "user", text: "Fix the header layout" },
        {
          id: "d1",
          kind: "diff",
          name: "src/app.tsx",
          text: [
            "diff --git a/src/app.tsx b/src/app.tsx",
            "--- a/src/app.tsx",
            "+++ b/src/app.tsx",
            "@@ -1 +1 @@",
            "-const header = false;",
            "+const header = true;",
          ].join("\n"),
        },
        { id: "a1", kind: "assistant", text: "Updated the header layout." },
      ],
    };

    const { rerender } = render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <TerminalConversation conversation={conversation} />
      </InterfaceContext>,
    );
    expect(screen.queryByTestId("herdr-turn-summary")).toBeNull();

    rerender(
      <InterfaceContext value={makeModeValue({ simple: false })}>
        <TerminalConversation conversation={conversation} />
      </InterfaceContext>,
    );
    expect(screen.getByTestId("herdr-turn-summary")).toBeVisible();
  });

  it("defaults to natural full table reading in Everyday Mode without folding into concise-reply-card", () => {
    const tableMarkdown = [
      "Here is the weekly summary:",
      "",
      "| Day | Plan |",
      "| --- | --- |",
      "| Mon | Kyoto arrival |",
      "| Tue | Bamboo Grove |",
      "",
      "Everything is booked and ready.",
    ].join("\n");

    render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <AdaptiveMessageBody
          authorKind="agent"
          body={tableMarkdown}
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={vi.fn()}
        />
      </InterfaceContext>,
    );

    expect(screen.queryByTestId("concise-reply-card")).toBeNull();
    expect(screen.getByRole("table")).toBeVisible();
    expect(screen.getByText("Kyoto arrival")).toBeVisible();
  });

  it("keeps ComposerContextGauge silent below 75% in Everyday Mode and surfaces a plain-language hint at >=75%", async () => {
    const runtime = createTestTeamHubRuntime();
    let occupancyPct = 68;
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent",
          agent_display_name: "Another Me",
          availability: "exact",
          context_window: 100_000,
          model: "local/qwen3",
          runtime_type: "pi",
          last_usage: {
            input: 40_000,
            cache_read: 20_000,
            cache_write: 2_000,
            output: 6_000,
            context_used_tokens: Math.round(occupancyPct * 1_000),
            occupancy_pct: occupancyPct,
          },
        },
      ],
    }));

    const queryClient = createQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <InterfaceContext value={makeModeValue({ simple: true })}>
            <ComposerContextGauge
              agentActorId="actor-agent"
              client={runtime.client}
              roomId="room-1"
              tenantId="tenant-northstar"
            />
          </InterfaceContext>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        queryClient.getQueryData(
          roomContextTelemetryQueryKey("tenant-northstar", "room-1"),
        ),
      ).toBeDefined();
    });
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();

    // Engineering Mode shows the gauge at 68% (>=60%).
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <InterfaceContext value={makeModeValue({ simple: false })}>
            <ComposerContextGauge
              agentActorId="actor-agent"
              client={runtime.client}
              roomId="room-1"
              tenantId="tenant-northstar"
            />
          </InterfaceContext>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("composer-context-gauge-pct")).toHaveTextContent(
      "68%",
    );

    // Everyday Mode reveals the gauge with a plain-language hint at 78% (>=75%).
    occupancyPct = 78;
    await queryClient.invalidateQueries();
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <InterfaceContext value={makeModeValue({ simple: true })}>
            <ComposerContextGauge
              agentActorId="actor-agent"
              client={runtime.client}
              roomId="room-1"
              tenantId="tenant-northstar"
            />
          </InterfaceContext>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-context-gauge-pct"),
      ).toHaveTextContent("78%");
    });
    expect(
      screen.getByTestId("composer-context-gauge-trigger"),
    ).toHaveAttribute(
      "title",
      "This conversation is getting long. Tidying context keeps replies crisp.",
    );
  });

  it("hides idle ComposerNetwork pill in Everyday Mode but reveals it when Airplane Mode is active", () => {
    const runtime = createTestTeamHubRuntime();

    const { unmount } = render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <ComposerNetwork
              client={runtime.client}
              hideWhenIdle
              localInference
              room="room-1"
              tenantId="tenant-northstar"
            />
          </AirgapProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("composer-network-trigger")).toBeNull();
    unmount();

    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <AirgapProvider initialState={{ available: true, enabled: true }}>
            <ComposerNetwork
              client={runtime.client}
              hideWhenIdle
              localInference
              room="room-1"
              tenantId="tenant-northstar"
            />
          </AirgapProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("composer-network-trigger")).toBeVisible();
  });

  it("simplifies DecisionCard and InteractivePromptCard in Everyday Mode by collapsing raw CLI commands under View details", () => {
    const decisionCard: DecisionMessageCard = {
      card_type: "personal_notice",
      decision_id: "dec-1",
      decision_owner: { display_name: "Alex", id: "human-1", kind: "human" },
      intent: "decision_requested",
      kind: "runtime_permission",
      requester: { display_name: "Another Me", id: "agent-1", kind: "agent" },
      runtime_permission: {
        input: JSON.stringify({ command: "rm -rf ./tmp-cache" }),
        kind: "code",
        rationale: "Clears temporary files from your folder.",
        title: "Clean temporary files",
        tool: "bash",
      },
      status: "pending",
      title: "Clean temporary files",
      version: 1,
    };

    const { unmount } = render(
      <MemoryRouter>
        <InterfaceContext value={makeModeValue({ simple: true })}>
          <DecisionCard
            card={decisionCard}
            currentActorId="human-1"
            messageId="msg-1"
            onDecision={vi.fn()}
            roomId="room-1"
            tenantId="tenant-northstar"
          />
        </InterfaceContext>
      </MemoryRouter>,
    );
    expect(screen.getByText("View details")).toBeVisible();
    expect(screen.queryByText("bash")).toBeNull();
    unmount();

    const terminal: HerdrCoreTerminal = {
      address: "term-1",
      cols: 80,
      created_ms: 1000,
      cwd: "/tmp/demo",
      labels: {},
      name: "demo",
      rows: 24,
      state: "live",
      status: { kind: "blocked" },
      status_ms: 1001,
      turn: 1,
    };
    const mockClient = {
      readTerminal: vi.fn(),
      sendKeys: vi.fn(),
      sendPrompt: vi.fn(),
    } as unknown as HerdrCoreClient;
    const screenText = [
      "Bash command",
      "  rm -rf ./build-cache",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel",
    ].join("\n");

    render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <InteractivePromptCard
          canWrite
          client={mockClient}
          screenText={screenText}
          terminal={terminal}
        />
      </InterfaceContext>,
    );
    expect(screen.queryByText("rm -rf ./build-cache")).toBeNull();
    const toggle = screen.getByTestId("herdr-prompt-details-toggle");
    expect(toggle).toHaveTextContent("View details");
    expect(toggle).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(toggle);
    expect(screen.getByTestId("herdr-prompt-details-body")).toHaveTextContent(
      "rm -rf ./build-cache",
    );
    expect(toggle).toHaveAttribute("data-voice-close", "");
  });
});
