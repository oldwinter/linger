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
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InteractivePromptCard } from "@/features/herdr-core/alma-ux-lingerx/interactive-prompt-card";
import { parsePrompt } from "@/features/herdr-core/alma-ux-lingerx/prompt-parser";
import { TerminalConversation } from "@/features/herdr-core/terminal-conversation";
import { ModelsPage } from "@/features/local-models/local-models-page";
import { macView } from "@/features/local-models/local-models-test-support";
import { ResourcesSettingsPage } from "@/features/resource-manager/resources-settings-route";
import type { HerdrCoreClient } from "@/features/herdr-core/api";
import type {
  HerdrCoreConversation,
  HerdrCoreTerminal,
} from "@/features/herdr-core/types";
import {
  type CliActionConfirmationView,
  resolveCliActionPresentation,
} from "@/features/rooms/cards/cli-action-confirmation";
import { CliActionDecisionView } from "@/features/rooms/cards/decision-cli-action-view";
import { DecisionCard } from "@/features/rooms/cards/decision-card";
import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";
import { AdaptiveMessageBody } from "@/features/rooms/chat/adaptive-message-body";
import { ComposerContextGauge } from "@/features/rooms/chat/composer-context-gauge";
import { roomContextTelemetryQueryKey } from "@/features/rooms/room-queries";
import { buildDerivedSettingsPlaces } from "@/features/search/command-palette-lingerx/derived-settings-places";
import { buildSearchPlaces } from "@/features/search/global-search-model";
import { AboutSettingsPage } from "@/features/settings/about-settings-page";
import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { SettingsLayout } from "@/features/settings/settings-page";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComposerTools } from "./mode-controls";
import {
  CHOOSE_WORKING_FOLDER_EVENT,
  EverydayWorkingFolderHeaderPill,
  EverydayWorkingFolderInfoCard,
} from "./working-folder-entry";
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
  it.each(["system?tab=resources", "resources"])(
    "opens the resource destination for %s in Everyday without showing engineering tabs",
    async (path) => {
      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
            <MemoryRouter
              initialEntries={[`/t/tenant-northstar/settings/${path}`]}
            >
              <InterfaceContext value={makeModeValue({ simple: true })}>
                <Routes>
                  <Route
                    path="/t/:tenantId/settings"
                    element={<SettingsLayout />}
                  >
                    <Route path="system" element={<SystemMonitorPage />} />
                    <Route
                      path="resources"
                      element={<ResourcesSettingsPage />}
                    />
                  </Route>
                </Routes>
              </InterfaceContext>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      expect(
        await screen.findByTestId("resource-manager-web-fallback"),
      ).toBeVisible();
      expect(screen.queryByRole("tablist")).toBeNull();
      expect(screen.queryByTestId("everyday-privacy-storage-page")).toBeNull();
      expect(
        screen.getByRole("link", { name: "Privacy & Storage" }),
      ).toHaveAttribute("aria-current", "page");
    },
  );

  it.each([
    ["general", "everyday-settings-switch-engineering"],
    ["tools/knowledge-vaults", "everyday-settings-banner-switch-btn"],
    ["system?tab=network", "everyday-settings-banner-switch-btn"],
  ])(
    "moves keyboard focus to the active settings link after switching from %s",
    (path, control) => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = createQueryClient();
      const choose = vi.fn();
      const tree = (simple: boolean) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={[`/t/tenant-northstar/settings/${path}`]}
            >
              <InterfaceContext value={makeModeValue({ choose, simple })}>
                <Routes>
                  <Route
                    path="/t/:tenantId/settings"
                    element={<SettingsLayout />}
                  >
                    <Route path="*" element={<p>Section</p>} />
                  </Route>
                </Routes>
              </InterfaceContext>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { rerender } = render(tree(true));
      const trigger = screen.getByTestId(control);
      trigger.focus();
      fireEvent.click(trigger);
      expect(choose).toHaveBeenCalledWith("expert");
      rerender(tree(false));
      expect(screen.getByRole("link", { current: "page" })).toHaveFocus();
    },
  );

  it("suspends the hidden vision filter and restores it when returning to Engineering", async () => {
    const runtime = createTestTeamHubRuntime();
    const view = macView();
    const path =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
    runtime.server
      .on("GET", path, ({ params }) => ({
        ...view,
        computer: { ...view.computer, computer_id: params.computerId },
      }))
      .on("POST", path, ({ params }) =>
        Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        ),
      );
    const router = createMemoryRouter(
      [{ path: "/t/:tenantId/settings/models", element: <ModelsPage /> }],
      { initialEntries: ["/t/tenant-northstar/settings/models?tab=local"] },
    );
    const queryClient = createQueryClient();
    const tree = (simple: boolean) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={makeModeValue({ simple })}>
            <Suspense fallback={null}>
              <RouterProvider router={router} />
            </Suspense>
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { container, rerender } = render(tree(false));
    const models = await screen.findByRole("region", { name: "Models" });
    expect(within(models).getAllByRole("article").length).toBeGreaterThan(0);
    fireEvent.click(container.querySelector('[data-angle-tab="chat_vision"]')!);
    fireEvent.click(container.querySelector("[data-vision-only-filter]")!);
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull();
    rerender(tree(true));
    expect(container.querySelector("[data-vision-only-filter]")).toBeNull();
    expect(screen.getByRole("region", { name: "Models" })).toBeVisible();
    rerender(tree(false));
    expect(
      container.querySelector("[data-vision-only-filter]"),
    ).toHaveAttribute("aria-pressed", "true");
  });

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

  it("reaches Data & Migration from About & Updates and Everyday search without showing an Engineering banner", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createQueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/settings/about"]}>
            <InterfaceContext value={makeModeValue({ simple: true })}>
              <Routes>
                <Route
                  element={<SettingsLayout />}
                  path="/t/:tenantId/settings"
                >
                  <Route element={<AboutSettingsPage />} path="about" />
                  <Route element={<DataMigrationSettingsPage />} path="data" />
                </Route>
              </Routes>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const directoriesDisclosure = await screen.findByTestId(
      "about-everyday-directories-disclosure",
    );
    expect(directoriesDisclosure).not.toHaveAttribute("open");
    const disclosureSummary = directoriesDisclosure.querySelector("summary");
    expect(disclosureSummary).not.toBeNull();
    fireEvent.click(disclosureSummary!);
    expect(directoriesDisclosure).toHaveAttribute("open");

    const migrationLink = await screen.findByTestId(
      "about-data-migration-link",
    );
    expect(migrationLink).toBeVisible();
    fireEvent.click(migrationLink);

    expect(
      await screen.findByTestId("settings-data-migration-page"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("everyday-settings-engineering-banner"),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "About & Updates" }),
    ).toHaveAttribute("aria-current", "page");

    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });
    for (const query of ["data", "migration", "backup"]) {
      fireEvent.change(searchBox, { target: { value: query } });
      expect(
        screen.getByRole("link", { name: "Data & Migration" }),
      ).toBeVisible();
    }

    await setLanguage("zh-CN");
    for (const zhQuery of [
      "\u6570\u636e",
      "\u8fc1\u79fb",
      "\u5907\u4efd",
      "\u6362\u673a",
    ]) {
      fireEvent.change(searchBox, { target: { value: zhQuery } });
      await waitFor(() => {
        expect(
          screen.getByRole("link", {
            name: "\u6570\u636e\u4e0e\u8fc1\u79fb",
          }),
        ).toBeVisible();
      });
    }

    expect(
      screen.queryByTestId("everyday-settings-engineering-banner"),
    ).toBeNull();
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

    // Engineering Mode stays silent below 70% (68%) and shows the gauge at >=70% (72%).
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
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();

    occupancyPct = 72;
    await queryClient.invalidateQueries();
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
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-context-gauge-pct"),
      ).toHaveTextContent("72%");
    });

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
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    fireEvent.click(toggle);
    const detailsBody = screen.getByTestId("herdr-prompt-details-body");
    expect(detailsBody).toHaveAttribute("id", controlsId);
    expect(detailsBody).toHaveTextContent("rm -rf ./build-cache");
    expect(toggle).toHaveAttribute("data-voice-close", "");
  });

  it("wires aria-controls on CliActionDecisionView View details toggle to its collapsible details container", () => {
    const view: CliActionConfirmationView = {
      action_code: "privacy.mode.downgrade",
      action_digest: "sha256:demo",
      can_remember: false,
      command_preview: "linger privacy mode set balanced",
      domain: "privacy",
      risk_level: "high",
      target_summary: "Privacy mode",
    };
    const presentation = resolveCliActionPresentation(view);

    render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <CliActionDecisionView
          presentation={presentation}
          requesterName="Another Me"
          view={view}
        />
      </InterfaceContext>,
    );

    const toggle = screen.getByTestId("cli-action-command-toggle");
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const panel = document.getElementById(controlsId!);
    expect(panel).not.toBeNull();
    expect(panel).toHaveTextContent("linger privacy mode set balanced");
  });

  it("reveals screenText in Everyday Mode InteractivePromptCard for screenText-only prompts with and without a context panel", () => {
    const terminal: HerdrCoreTerminal = {
      address: "term-screen-only",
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

    // 1. Without a structured context panel (!hasContextPanel && Boolean(screenText))
    const noContextScreen = [
      "Choose how to proceed?",
      "❯ 1. Continue now",
      "  2. Cancel",
      "Esc to cancel",
    ].join("\n");
    const parsedNoContext = parsePrompt(noContextScreen);
    expect(parsedNoContext).not.toBeNull();
    expect(parsedNoContext?.context).toBeNull();

    const first = render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <InteractivePromptCard
          canWrite
          client={mockClient}
          screenText={noContextScreen}
          terminal={terminal}
        />
      </InterfaceContext>,
    );

    const noContextToggle = screen.getByTestId("herdr-prompt-details-toggle");
    expect(noContextToggle).toHaveAttribute("aria-expanded", "false");
    expect(noContextToggle).not.toHaveAttribute("data-voice-risk");
    expect(screen.queryByTestId("herdr-prompt-details-body")).toBeNull();
    const noContextPanelId = noContextToggle.getAttribute("aria-controls");
    expect(noContextPanelId).toBeTruthy();

    fireEvent.click(noContextToggle);
    const noContextBody = screen.getByTestId("herdr-prompt-details-body");
    expect(noContextBody).toHaveAttribute("id", noContextPanelId);
    expect(noContextBody).toHaveTextContent("Choose how to proceed?");
    expect(noContextBody).toHaveTextContent("1. Continue now");
    first.unmount();

    // 2. With a structured context panel (title + detail, no command/raw — e.g. agy_approval)
    const contextOnlyScreen = [
      "┃ Approve file update?",
      "┃ Wants to edit local settings",
      "┃ ctrl+k approve · alt+j manage",
      "────────────────────────────",
    ].join("\n");
    const parsedContextOnly = parsePrompt(contextOnlyScreen);
    expect(parsedContextOnly).not.toBeNull();
    expect(parsedContextOnly?.context).not.toBeNull();
    expect(parsedContextOnly?.context?.detail.length).toBeGreaterThan(0);
    expect(parsedContextOnly?.context?.command).toBeNull();
    expect(parsedContextOnly?.context?.raw).toBeUndefined();

    render(
      <InterfaceContext value={makeModeValue({ simple: true })}>
        <InteractivePromptCard
          canWrite
          client={mockClient}
          screenText={contextOnlyScreen}
          terminal={terminal}
        />
      </InterfaceContext>,
    );

    const contextToggle = screen.getByTestId("herdr-prompt-details-toggle");
    expect(contextToggle).toHaveAttribute("aria-expanded", "false");
    expect(contextToggle).not.toHaveAttribute("data-voice-risk");
    expect(screen.queryByTestId("herdr-prompt-details-body")).toBeNull();
    const contextPanelId = contextToggle.getAttribute("aria-controls");
    expect(contextPanelId).toBeTruthy();

    fireEvent.click(contextToggle);
    const contextBody = screen.getByTestId("herdr-prompt-details-body");
    expect(contextBody).toHaveAttribute("id", contextPanelId);
    expect(
      within(contextBody).getByTestId("herdr-prompt-raw-screen"),
    ).toHaveTextContent("ctrl+k approve · alt+j manage");
  });

  it("invokes pickAndSetAssistantOverride strictly once when both header pill and info card listen to CHOOSE_WORKING_FOLDER_EVENT", async () => {
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    let resolveFirstPick:
      | ((value: { readonly ok: boolean; readonly canceled?: boolean }) => void)
      | null = null;
    const pickAndSetAssistantOverride = vi.fn(
      () =>
        new Promise<{ readonly ok: boolean; readonly canceled?: boolean }>(
          (resolve) => {
            if (!resolveFirstPick) {
              resolveFirstPick = resolve;
            } else {
              resolve({ ok: true, canceled: true });
            }
          },
        ),
    );
    const getSummary = vi.fn(async () => ({
      effectiveDefaultRoot: "/Users/demo/LingerX/Assistants",
      assistants: [
        {
          agentId: "agent-mgmt-1",
          effectivePath: "/Users/demo/Documents/TripNotes",
          isCustomOverride: true,
        },
      ],
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      assistantWorkspaces: {
        getSummary,
        openFolder: vi.fn(async () => ({ ok: true })),
        pickAndSetAssistantOverride,
      },
    };

    try {
      const queryClient = createQueryClient();
      render(
        <QueryClientProvider client={queryClient}>
          <EverydayWorkingFolderHeaderPill
            agentManagementId="agent-mgmt-1"
            displayName="Another Me"
            tenantId="tenant-northstar"
          />
          <EverydayWorkingFolderInfoCard
            agentManagementId="agent-mgmt-1"
            displayName="Another Me"
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>,
      );

      await screen.findByTestId("everyday-working-folder-pill");
      await screen.findByTestId("everyday-working-folder-card");

      // Dispatch cancelable event while both components are mounted: must invoke strictly once.
      window.dispatchEvent(
        new CustomEvent(CHOOSE_WORKING_FOLDER_EVENT, { cancelable: true }),
      );
      expect(pickAndSetAssistantOverride).toHaveBeenCalledTimes(1);

      // A second dispatch while the first OS picker is still in-flight is also guarded.
      window.dispatchEvent(
        new CustomEvent(CHOOSE_WORKING_FOLDER_EVENT, { cancelable: true }),
      );
      expect(pickAndSetAssistantOverride).toHaveBeenCalledTimes(1);

      // After the first picker resolves, a subsequent user click opens the picker cleanly again.
      resolveFirstPick!({ ok: true, canceled: true });
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Change folder…" }),
        ).not.toBeDisabled();
      });

      window.dispatchEvent(
        new CustomEvent(CHOOSE_WORKING_FOLDER_EVENT, { cancelable: true }),
      );
      await waitFor(() => {
        expect(pickAndSetAssistantOverride).toHaveBeenCalledTimes(2);
      });
    } finally {
      if (prevDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
      }
    }
  });
});
